import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ root: '' }));
vi.mock('../src/server/config', () => ({
  PATHS: {
    db: join(storage.root, 'library.db'), pdfs: join(storage.root, 'pdfs'), images: join(storage.root, 'images'),
    tmp: storage.root, prompts: join(storage.root, 'prompts'),
  },
  BIN: { claude: null, codex: null },
  EMAIL: null,
}));

async function openLoopback() {
  // Each listener loads a new database module against the same on-disk app data.
  vi.resetModules();
  const { db } = await import('../src/server/db');
  const { papers } = await import('../src/server/routes/papers');
  const { HttpError } = await import('../src/server/http-error');
  const app = new Hono();
  app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status : 500));
  app.route('/api', papers);
  const ready = Promise.withResolvers<number>();
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, ({ port }) => ready.resolve(port));
  server.once('error', ready.reject);
  return { db, server, origin: `http://127.0.0.1:${await ready.promise}` };
}

async function closeServer(server: ServerType) {
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
}

it('migrates a 0.6.1 paper and restores the acknowledged position after restart on another port', async () => {
  storage.root = mkdtempSync(join(tmpdir(), 'paperlens-reading-'));
  const seed = new DatabaseSync(join(storage.root, 'library.db'));
  seed.exec(`CREATE TABLE papers(id TEXT PRIMARY KEY, title TEXT NOT NULL, authors TEXT NOT NULL DEFAULT '[]',
    year INTEGER, journal TEXT, volume TEXT, issue TEXT, pages TEXT, doi TEXT UNIQUE, arxiv_id TEXT,
    openalex_id TEXT, pmid TEXT, pmcid TEXT, abstract TEXT, pdf_file TEXT, page_count INTEGER,
    field TEXT, field_suggested TEXT, layout_version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_opened_at TEXT, starred INTEGER NOT NULL DEFAULT 0,
    read_status TEXT NOT NULL DEFAULT 'unread', folder_id TEXT);
    INSERT INTO papers(id,title,pdf_file,page_count,created_at,updated_at,starred,read_status)
    VALUES ('existing','Existing paper','reading-position.pdf',4,'old','old',1,'reading'),
           ('other','Other paper','other.pdf',3,'old','old',0,'unread');`);
  seed.close();

  const handles: { db: DatabaseSync | null; server: ServerType }[] = [];
  const writePage = (origin: string, page: unknown) => fetch(`${origin}/api/papers/existing/reading-position`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page }),
  });
  try {
    mkdirSync(join(storage.root, 'pdfs'));
    copyFileSync(new URL('./fixtures/reading-position.pdf', import.meta.url), join(storage.root, 'pdfs', 'reading-position.pdf'));
    const first = await openLoopback();
    handles.push(first);
    const legacy = await fetch(`${first.origin}/api/papers/existing`);
    expect(await legacy.json()).toMatchObject({ lastReadPage: 1, readStatus: 'reading', starred: true });
    for (const invalid of [0, 1.5, 9, '3']) {
      expect((await writePage(first.origin, invalid)).status).toBe(400);
    }
    expect(await (await writePage(first.origin, 3)).json()).toEqual({ page: 3 });
    expect(first.db.prepare("SELECT updated_at AS modified FROM papers WHERE id='existing'").get()).toMatchObject({ modified: 'old' });
    first.db.close();
    handles[0].db = null;

    // Leave the first socket bound until the second is assigned a port, but do not reuse its database connection.
    const second = await openLoopback();
    handles.push(second);
    expect(second.origin).not.toBe(first.origin);
    const library = await fetch(`${second.origin}/api/papers`);
    expect(await library.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'existing', lastReadPage: 3, readStatus: 'reading', starred: true }),
      expect.objectContaining({ id: 'other', lastReadPage: 1 }),
    ]));
    expect(await (await fetch(`${second.origin}/api/papers/existing`)).json()).toMatchObject({ lastReadPage: 3 });

    expect(await (await writePage(second.origin, 1)).json()).toEqual({ page: 1 });
    expect(await (await fetch(`${second.origin}/api/papers/existing`)).json()).toMatchObject({ lastReadPage: 1 });
    expect((await writePage(second.origin, 3)).status).toBe(200);
    expect((await fetch(`${second.origin}/api/papers/existing`, { method: 'DELETE' })).status).toBe(200);
    expect((await writePage(second.origin, 2)).status).toBe(404);
    second.db.exec(`INSERT INTO papers(id,title,pdf_file,page_count,created_at,updated_at) VALUES ('existing','Re-import','new.pdf',4,'new','new')`);
    expect(await (await fetch(`${second.origin}/api/papers/existing`)).json()).toMatchObject({ lastReadPage: 1 });
  } finally {
    await Promise.all(handles.map(({ server }) => closeServer(server)));
    for (const { db } of handles) db?.close();
    rmSync(storage.root, { recursive: true, force: true });
  }
});
