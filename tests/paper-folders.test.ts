import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Hono } from 'hono';
import type * as OpenAlex from '../src/server/services/openalex';
import type { WorkMeta } from '../src/server/services/crossref';

vi.mock('../src/server/config', async () => {
  // Vitest hoists this factory before static imports; filesystem setup must load inside it.
  const { mkdtempSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'paper-folders-'));
  const pdfs = join(root, 'pdfs');
  const tmp = join(root, 'tmp');
  mkdirSync(pdfs);
  mkdirSync(tmp);
  return { PATHS: { db: ':memory:', pdfs, tmp, images: join(root, 'images'), prompts: '/unused/prompts' }, BIN: { claude: null, codex: null }, EMAIL: null };
});
vi.mock('../src/server/jobs', () => ({ activeJob: vi.fn(() => null), startJob: vi.fn(() => 'job'), latestJobs: () => [], snapshotOf: vi.fn() }));
vi.mock('../src/server/pdf/extract', () => ({ extractBlocks: vi.fn() }));
vi.mock('../src/server/services/crossref', () => ({ getWork: vi.fn() }));
vi.mock('../src/server/services/openalex', async (original) => ({
  ...await original<typeof OpenAlex>(), getByDoi: vi.fn(), getById: vi.fn(),
}));

import { PATHS } from '../src/server/config';
import { db, getPaper, migratePaperFolders, refreshFts } from '../src/server/db';
import { folderIdsForPaper } from '../src/server/folders';
import { HttpError } from '../src/server/http-error';
import { startJob, type JobCtx } from '../src/server/jobs';
import { extractBlocks, type ExtractionResult } from '../src/server/pdf/extract';
import { folders } from '../src/server/routes/folders';
import { papers } from '../src/server/routes/papers';
import { getWork } from '../src/server/services/crossref';
import { getByDoi, getById } from '../src/server/services/openalex';
import { importFromInput, importUpload } from '../src/server/tasks/import';

const app = new Hono();
app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status : 500));
app.route('/api', folders);
app.route('/api', papers);
const request = (path: string, method: string, body: unknown) => app.request(`/api${path}`, {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const create = async (name: string) => {
  const response = await request('/folders', 'POST', { name });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ id: string; name: string; createdAt: string; updatedAt: string }>;
};
const change = (paperIds: string[], add: string[], remove: string[] = []) => request('/papers/folder', 'PUT', { paperIds, add, remove });
const undo = (tokens: string[]) => request('/papers/import/undo-additions', 'POST', { tokens });
const extraction = { pageCount: 1, title: 'Uploaded title', blocks: [] };
const ctx: JobCtx = { jobId: 'job', signal: new AbortController().signal, progress: vi.fn(), message: vi.fn(), delta: vi.fn(), setText: vi.fn(), emit: vi.fn() };
const metadata: WorkMeta = { title: 'New metadata paper', authors: [], year: null, journal: null, volume: null, issue: null, pages: null, abstract: null };

beforeEach(() => {
  db.exec('DROP TRIGGER IF EXISTS fail_membership; DELETE FROM papers; DELETE FROM folders; DELETE FROM papers_fts');
  vi.clearAllMocks();
  vi.mocked(extractBlocks).mockReset().mockResolvedValue(extraction);
  vi.mocked(getWork).mockReset().mockResolvedValue(null);
  vi.mocked(getByDoi).mockReset().mockResolvedValue(null);
  vi.mocked(getById).mockReset().mockResolvedValue(null);
  const insert = db.prepare('INSERT INTO papers(id,title,doi,created_at,updated_at) VALUES(?,?,?,?,?)');
  insert.run('a', 'Existing paper', '10.1234/existing', '2020-01-01', '2020-01-01');
  insert.run('b', 'Other paper', null, '2020-01-01', '2020-01-01');
});
afterAll(() => rmSync(dirname(PATHS.tmp), { recursive: true, force: true }));

describe('persistent flat folder routes', () => {
  it('trims names, lists full DTOs, preserves folder identity on rename and rejects case-insensitive duplicates', async () => {
    const folder = await create('  Älpha 연구  ');
    expect(folder).toEqual({ id: expect.any(String), name: 'Älpha 연구', createdAt: expect.any(String), updatedAt: expect.any(String) });
    expect((await request('/folders', 'POST', { name: 'älPHA 연구' })).status).toBe(400);
    const other = await create('Other');
    expect((await request(`/folders/${other.id}`, 'PUT', { name: ' ÄLPHA 연구 ' })).status).toBe(400);
    const renamed = await request(`/folders/${folder.id}`, 'PUT', { name: ' Renamed ' });
    expect(await renamed.json()).toMatchObject({ id: folder.id, name: 'Renamed', createdAt: folder.createdAt });
    expect(await (await app.request('/api/folders')).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: folder.id, name: 'Renamed' })]));
    expect(db.prepare('SELECT name_key FROM folders WHERE id=?').get(folder.id)?.name_key).toBe('renamed');
  });

  it.each([{}, { name: '' }, { name: ' \n ' }, { name: 'x'.repeat(81) }, { name: null }, { name: 1 }, [], null])('rejects invalid names: %j', async (body) => {
    const folder = await create('Original');
    expect((await request('/folders', 'POST', body)).status).toBe(400);
    expect((await request(`/folders/${folder.id}`, 'PUT', body)).status).toBe(400);
    expect(db.prepare('SELECT name FROM folders WHERE id=?').get(folder.id)?.name).toBe('Original');
  });

  it('accepts 80 Unicode characters and returns Korean errors for malformed requests and missing folders', async () => {
    await create('😀'.repeat(80));
    expect((await app.request('/api/folders', { method: 'POST', body: '{' })).status).toBe(400);
    for (const method of ['PUT', 'DELETE']) {
      const response = await request('/folders/missing', method, { name: 'Valid' });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: '폴더를 찾을 수 없습니다' });
    }
  });

  it('returns one paper with sorted memberships everywhere and ignores redundant changes', async () => {
    const a = await create('A');
    const b = await create('B');
    const folderIds = [a.id, b.id].sort();
    refreshFts('a');
    await change(['a'], [a.id]);
    expect(await (await change(['a'], [b.id])).json()).toMatchObject([{ id: 'a', folderIds }]);
    db.exec("UPDATE papers SET updated_at='unchanged' WHERE id='a'");
    expect(await (await change(['a'], [b.id])).json()).toMatchObject([{ id: 'a', folderIds }]);
    expect(getPaper('a')?.updated_at).toBe('unchanged');
    expect(await (await app.request('/api/papers')).json()).toMatchObject([{ id: 'a', folderIds }, { id: 'b', folderIds: [] }]);
    expect(await (await app.request('/api/papers?q=Existing')).json()).toMatchObject([{ id: 'a', folderIds }]);
    for (const response of [
      await app.request('/api/papers/a'), await request('/papers/a/reading-session', 'POST', {}),
      await request('/papers/a/field', 'PUT', { field: 'life' }), await request('/papers/a', 'PATCH', { starred: true }),
    ]) expect(await response.json()).toMatchObject({ id: 'a', folderIds });
  });

  it('applies only the requested differences to mixed membership in input order', async () => {
    const a = await create('A');
    const b = await create('B');
    const c = await create('C');
    await change(['a'], [a.id, c.id]);
    await change(['b'], [b.id]);
    db.exec("UPDATE papers SET updated_at='old'");
    const batch = await change(['b', 'a'], [b.id], [a.id]);
    expect(await batch.json()).toMatchObject([{ id: 'b', folderIds: [b.id] }, { id: 'a', folderIds: [b.id, c.id].sort() }]);
    expect(getPaper('b')?.updated_at).toBe('old');
    expect(getPaper('a')?.updated_at).not.toBe('old');
    expect(await (await change(['b'], [], [b.id])).json()).toMatchObject([{ id: 'b', folderIds: [] }]);
  });

  it('validates all destinations and papers, then rolls back removal, insertion and timestamps on the second failure', async () => {
    const { id } = await create('Project');
    const other = await create('Other');
    await change(['a', 'b'], [other.id]);
    db.exec("UPDATE papers SET updated_at='old'");
    expect((await change(['a', 'missing'], [id])).status).toBe(404);
    expect((await change(['a'], [id, 'missing'], [other.id])).status).toBe(404);
    expect((await change(['a'], [id], ['missing'])).status).toBe(404);
    db.exec("CREATE TRIGGER fail_membership BEFORE INSERT ON paper_folders WHEN NEW.paper_id='b' BEGIN SELECT RAISE(ABORT,'injected failure'); END");
    expect((await change(['a', 'b'], [id], [other.id])).status).toBe(500);
    for (const paperId of ['a', 'b']) {
      expect(folderIdsForPaper(paperId)).toEqual([other.id]);
      expect(getPaper(paperId)?.updated_at).toBe('old');
    }
  });

  it.each([{}, { paperIds: ['a'], folderId: null }, { paperIds: ['a'], add: ['x'] }, { paperIds: ['a'], remove: ['x'] },
    { paperIds: [], add: ['x'], remove: [] }, { paperIds: ['a'], add: [], remove: [] },
    { paperIds: ['a', 'a'], add: ['x'], remove: [] }, { paperIds: [1], add: ['x'], remove: [] },
    { paperIds: [' '], add: ['x'], remove: [] }, { paperIds: ['a'], add: ['x'], remove: ['x'] },
    { paperIds: ['a'], add: ['x', 'x'], remove: [] }, { paperIds: ['a'], add: [], remove: ['x', 'x'] },
    { paperIds: ['a'], add: [1], remove: [] }, { paperIds: ['a'], add: [], remove: [null] },
    { paperIds: ['a'], add: [' '], remove: [] }, { paperIds: ['a'], add: [], remove: [''] }, [], null])('rejects invalid batch requests: %j', async (body) => {
    const response = await request('/papers/folder', 'PUT', body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: '논문과 추가·제거할 폴더를 확인하세요' });
    expect(folderIdsForPaper('a')).toEqual([]);
  });

  it.each(['remove', 'delete'])('preserves other memberships, PDF and saved work on %s', async (action) => {
    const folder = await create('Project');
    const other = await create('Other');
    await change(['a'], [folder.id, other.id]);
    db.exec(`UPDATE papers SET pdf_file='a.pdf', starred=1, read_status='reading', field='physics', updated_at='old' WHERE id='a';
      INSERT INTO artifacts(paper_id,kind,content,updated_at) VALUES('a','analysis','Saved work','2020')`);
    const result = action === 'delete' ? await app.request(`/api/folders/${folder.id}`, { method: 'DELETE' }) : await change(['a'], [], [folder.id]);
    expect(result.status).toBe(200);
    expect(folderIdsForPaper('a')).toEqual([other.id]);
    expect(getPaper('a')).toMatchObject({ pdf_file: 'a.pdf', title: 'Existing paper', starred: 1, read_status: 'reading', field: 'physics' });
    expect(getPaper('a')?.updated_at).not.toBe('old');
    expect(getPaper('b')?.updated_at).toBe('2020-01-01');
    expect(db.prepare("SELECT content FROM artifacts WHERE paper_id='a'").get()?.content).toBe('Saved work');
  });
});

describe('folder import contract', () => {
  it('adds only a missing link destination and keeps the original field and folders on omission, null and repeated imports', async () => {
    const folder = await create('Project');
    const other = await create('Other');
    await change(['a'], [folder.id]);
    db.exec("UPDATE papers SET field='medicine' WHERE id='a'");
    for (const folderId of [undefined, null, folder.id]) {
      const response = await request('/papers/import', 'POST', { input: '10.1234/existing', folderId, field: 'life' });
      expect(await response.json()).toEqual({ paperId: 'a', folderIds: [folder.id], duplicate: true });
    }
    const result = await importFromInput('10.1234/existing', 'life', other.id);
    expect(result).toEqual({ paperId: 'a', duplicate: true, folderIds: [folder.id, other.id].sort(),
      addition: { title: 'Existing paper', folder: { id: other.id, name: other.name }, undoToken: expect.any(String) } });
    expect((await importFromInput('10.1234/existing', null, other.id)).addition).toBeUndefined();
    expect((await request('/papers/import', 'POST', { input: '10.1234/existing', folderId: 'missing' })).status).toBe(404);
    expect(getPaper('a')?.field).toBe('medicine');
    const tokens = [result.addition!.undoToken];
    expect(await (await undo(tokens)).json()).toEqual({ restored: ['a'] });
    expect(folderIdsForPaper('a')).toEqual([folder.id]);
    expect(await (await undo(tokens)).json()).toEqual({ restored: [] });
  });

  it('rolls back a new paper when its membership cannot be stored', async () => {
    const folder = await create('Project');
    vi.mocked(getWork).mockResolvedValue(metadata);
    db.exec("CREATE TRIGGER fail_membership BEFORE INSERT ON paper_folders BEGIN SELECT RAISE(ABORT,'injected failure'); END");
    await expect(importFromInput('10.1234/new', null, folder.id)).rejects.toThrow('injected failure');
    expect(db.prepare("SELECT id FROM papers WHERE doi='10.1234/new'").get()).toBeUndefined();
    expect(db.prepare('SELECT paper_id FROM papers_fts').all()).toEqual([]);
    expect(startJob).not.toHaveBeenCalled();
  });

  it('keeps recent list and search order stable during PDF previews and only moves a paper when entering the reader', async () => {
    const folder = await create('Archive');
    await change(['a', 'b'], [folder.id]);
    db.prepare("UPDATE papers SET last_opened_at='2026-01-01' WHERE id='b'").run();
    db.prepare("UPDATE papers SET pdf_file='a.pdf', page_count=4 WHERE id='a'").run();
    copyFileSync(new URL('./fixtures/reading-position.pdf', import.meta.url), join(PATHS.pdfs, 'a.pdf'));
    refreshFts('a');
    refreshFts('b');
    const before = getPaper('a')!;
    const recent = async (search = '') => (await (await app.request(`/api/papers${search}`)).json())
      .map(({ id }: { id: string }) => id);
    expect(await recent()).toEqual(['b', 'a']);
    expect(await recent('?q=paper')).toEqual(['b', 'a']);

    expect((await app.request('/api/papers/a/pdf')).status).toBe(200);
    expect(await (await request('/papers/a/reading-position', 'PUT', { page: 3 })).json()).toEqual({ page: 3 });
    expect(await (await app.request('/api/papers/a')).json()).toMatchObject({ lastOpenedAt: null, lastReadPage: 3 });
    expect(await recent()).toEqual(['b', 'a']);
    expect(await recent('?q=paper')).toEqual(['b', 'a']);

    const opened = await app.request('/api/papers/a/reading-session', { method: 'POST' });
    expect(opened.status).toBe(200);
    const { lastOpenedAt } = await opened.json();
    expect(typeof lastOpenedAt).toBe('string');
    expect(await (await app.request('/api/papers/a')).json()).toMatchObject({ id: 'a', folderIds: [folder.id], lastReadPage: 3, lastOpenedAt });
    expect(await recent()).toEqual(['a', 'b']);
    expect(await recent('?q=paper')).toEqual(['a', 'b']);
    expect(getPaper('a')).toMatchObject({ read_status: before.read_status, updated_at: before.updated_at });
    expect((await app.request('/api/papers/missing/reading-session', { method: 'POST' })).status).toBe(404);
  });

  it('undoes only still-current additions in a mixed PDF batch and preserves newer metadata and other memberships', async () => {
    const from = await create('Source');
    const to = await create('Destination');
    const later = await create('Later');
    await change(['a', 'b'], [from.id]);
    db.prepare("UPDATE papers SET doi='10.1234/other' WHERE id='b'").run();
    vi.mocked(extractBlocks).mockResolvedValueOnce({
      ...extraction, blocks: [{ idx: 0, page: 1, text: 'doi:10.1234/existing', lines: [], pageW: 100, pageH: 100, isRef: false, kind: 'body', spans: [] }],
    }).mockResolvedValueOnce({
      ...extraction, blocks: [{ idx: 0, page: 1, text: 'doi:10.1234/other', lines: [], pageW: 100, pageH: 100, isRef: false, kind: 'body', spans: [] }],
    });
    const form = new FormData();
    form.append('folderId', to.id);
    form.append('file', new File(['%PDF mocked'], 'first.pdf'));
    form.append('file', new File(['not a PDF'], 'invalid.pdf'));
    form.append('file', new File(['%PDF mocked'], 'second.pdf'));
    const uploaded = await app.request('/api/papers/upload', { method: 'POST', body: form });
    const results = await uploaded.json();
    expect(results).toEqual([
      expect.objectContaining({ paperId: 'a', folderIds: [from.id, to.id].sort(), addition: { title: 'Existing paper', folder: { id: to.id, name: to.name }, undoToken: expect.any(String) } }),
      { name: 'invalid.pdf', error: expect.stringContaining('PDF'), retryable: false },
      expect.objectContaining({ paperId: 'b', folderIds: [from.id, to.id].sort() }),
    ]);
    const tokens = [results[0].addition.undoToken, results[2].addition.undoToken];
    await change(['a'], [], [to.id]);
    await change(['a'], [to.id]);
    await change(['b'], [later.id]);
    expect(await (await undo(['unrelated'])).json()).toEqual({ restored: [] });
    await request('/papers/b', 'PATCH', { starred: true });
    expect(await (await undo(tokens)).json()).toEqual({ restored: ['b'] });
    expect(folderIdsForPaper('a')).toEqual([from.id, to.id].sort());
    expect(folderIdsForPaper('b')).toEqual([from.id, later.id].sort());
    expect(getPaper('b')?.starred).toBe(1);
    expect(await (await undo(tokens)).json()).toEqual({ restored: [] });
  });

  it('expires only the deleted folder receipt even when the id is recreated', async () => {
    const first = await create('First');
    const second = await create('Second');
    const a = await importFromInput('10.1234/existing', null, first.id);
    const b = await importFromInput('10.1234/existing', null, second.id);
    await app.request(`/api/folders/${first.id}`, { method: 'DELETE' });
    db.prepare("INSERT INTO folders VALUES(?, 'First', 'first', 'old', 'old')").run(first.id);
    await change(['a'], [first.id]);
    expect(await (await undo([a.addition!.undoToken])).json()).toEqual({ restored: [] });
    expect(await (await undo([b.addition!.undoToken])).json()).toEqual({ restored: ['a'] });
    expect(folderIdsForPaper('a')).toEqual([first.id]);
  });

  it('assigns metadata imports and safely unfiles when their destination is deleted during lookup', async () => {
    const folder = await create('Project');
    vi.mocked(getWork).mockResolvedValue(metadata);
    const first = await importFromInput('10.1234/new', null, folder.id);
    expect(first.folderIds).toEqual([folder.id]);
    expect(folderIdsForPaper(first.paperId)).toEqual([folder.id]);
    const lookup = Promise.withResolvers<WorkMeta>();
    vi.mocked(getWork).mockReturnValueOnce(lookup.promise);
    const pending = importFromInput('10.1234/race', null, folder.id);
    await app.request(`/api/folders/${folder.id}`, { method: 'DELETE' });
    lookup.resolve({ ...metadata, title: 'Race paper' });
    const result = await pending;
    expect(result.folderIds).toEqual([]);
    expect(folderIdsForPaper(result.paperId)).toEqual([]);
  });

  it('preserves memberships on omitted, empty and repeated multipart destinations', async () => {
    const folder = await create('Project');
    vi.mocked(extractBlocks).mockResolvedValue({ ...extraction, blocks: [{ idx: 0, page: 1, text: 'doi:10.1234/existing', lines: [], pageW: 100, pageH: 100, isRef: false, kind: 'body', spans: [] }] });
    const upload = async (folderId?: string) => {
      const form = new FormData();
      form.append('file', new File(['%PDF mocked'], 'paper.pdf', { type: 'application/pdf' }));
      if (folderId !== undefined) form.append('folderId', folderId);
      return app.request('/api/papers/upload', { method: 'POST', body: form });
    };
    const [first] = await (await upload(folder.id)).json();
    expect(first.addition.folder.id).toBe(folder.id);
    for (const id of [undefined, '', folder.id]) {
      const [result] = await (await upload(id)).json();
      expect(result.folderIds).toEqual([folder.id]);
      expect(result.addition).toBeUndefined();
    }
    expect((await upload('missing')).status).toBe(404);
    expect(folderIdsForPaper('a')).toEqual([folder.id]);
  });

  it('requires another file for an unreadable PDF but permits retry after transient errors', async () => {
    vi.mocked(extractBlocks).mockRejectedValueOnce(Object.assign(new Error('Invalid PDF structure'), { name: 'InvalidPDFException' }))
      .mockRejectedValueOnce(new Error('Temporary read failure'));
    const form = new FormData();
    form.append('file', new File(['%PDF broken'], 'broken.pdf'));
    form.append('file', new File(['%PDF temporary'], 'temporary.pdf'));
    const response = await app.request('/api/papers/upload', { method: 'POST', body: form });
    expect(await response.json()).toEqual([
      { name: 'broken.pdf', error: 'Invalid PDF structure', retryable: false },
      { name: 'temporary.pdf', error: 'Temporary read failure', retryable: true },
    ]);
  });

  it('does not restore stale assignments when PDF enrichment finishes after moving or deleting a folder', async () => {
    const folder = await create('Project');
    const other = await create('Other');
    const result = await importUpload('paper.pdf', Buffer.from('%PDF mocked'), null, folder.id);
    expect(result.folderIds).toEqual([folder.id]);
    const runner = vi.mocked(startJob).mock.calls.at(-1)![2];
    await change([result.paperId], [other.id], [folder.id]);
    await app.request(`/api/folders/${folder.id}`, { method: 'DELETE' });
    await runner(ctx);
    expect(folderIdsForPaper(result.paperId)).toEqual([other.id]);
    expect(getPaper(result.paperId)?.pdf_file).toBe(`${result.paperId}.pdf`);
    const second = await importUpload('second.pdf', Buffer.from('%PDF mocked'), null, other.id);
    const secondRunner = vi.mocked(startJob).mock.calls.at(-1)![2];
    await app.request(`/api/folders/${other.id}`, { method: 'DELETE' });
    await secondRunner(ctx);
    expect(folderIdsForPaper(second.paperId)).toEqual([]);
    expect(getPaper(second.paperId)?.pdf_file).toBe(`${second.paperId}.pdf`);
  });

  it('handles folder deletion during asynchronous PDF extraction without a dangling reference', async () => {
    const folder = await create('Project');
    const extracting = Promise.withResolvers<typeof extraction>();
    vi.mocked(extractBlocks).mockReturnValueOnce(extracting.promise);
    const pending = importUpload('race.pdf', Buffer.from('%PDF mocked'), null, folder.id);
    await app.request(`/api/folders/${folder.id}`, { method: 'DELETE' });
    extracting.resolve(extraction);
    const result = await pending;
    expect(result.folderIds).toEqual([]);
    expect(folderIdsForPaper(result.paperId)).toEqual([]);
  });

  it('keeps the original membership and field if a duplicate PDF loses its destination during extraction', async () => {
    const original = await create('Original');
    const target = await create('Target');
    await change(['a'], [original.id]);
    db.exec("UPDATE papers SET field='physics' WHERE id='a'");
    const extracting = Promise.withResolvers<ExtractionResult>();
    vi.mocked(extractBlocks).mockReturnValueOnce(extracting.promise);
    const pending = importUpload('race.pdf', Buffer.from('%PDF mocked'), 'life', target.id);
    await app.request(`/api/folders/${target.id}`, { method: 'DELETE' });
    extracting.resolve({ ...extraction, blocks: [{ idx: 0, page: 1, text: 'doi:10.1234/existing', lines: [], pageW: 100, pageH: 100, isRef: false, kind: 'body', spans: [] }] });
    expect(await pending).toEqual({ name: 'race.pdf', paperId: 'a', duplicate: true, folderIds: [original.id] });
    expect(getPaper('a')?.field).toBe('physics');
  });
});

it('migrates indexed legacy assignments once, preserving identities, dates and cascading only relationships', () => {
  const legacy = new DatabaseSync(':memory:');
  try {
    legacy.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE folders(id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, created_at TEXT, updated_at TEXT);
      INSERT INTO folders VALUES('A','Project','project','created','updated');
      CREATE TABLE papers(id TEXT PRIMARY KEY,title TEXT,created_at TEXT,updated_at TEXT,folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL);
      CREATE INDEX papers_folder ON papers(folder_id);
      INSERT INTO papers VALUES('p','Original','one','two','A'),('q','Unfiled','old','old',NULL)`);
    migratePaperFolders(legacy);
    migratePaperFolders(legacy);
    expect(legacy.prepare('SELECT * FROM papers ORDER BY id').all()).toEqual([
      { id: 'p', title: 'Original', created_at: 'one', updated_at: 'two' },
      { id: 'q', title: 'Unfiled', created_at: 'old', updated_at: 'old' },
    ]);
    expect(legacy.prepare('SELECT * FROM folders').get()).toMatchObject({ id: 'A', created_at: 'created', updated_at: 'updated' });
    expect(legacy.prepare('SELECT * FROM paper_folders').all()).toEqual([{ paper_id: 'p', folder_id: 'A' }]);
    expect(legacy.prepare('PRAGMA index_list(paper_folders)').all().map((row) => row.name)).toContain('paper_folders_folder');
    legacy.exec('DELETE FROM paper_folders');
    migratePaperFolders(legacy);
    expect(legacy.prepare('SELECT * FROM paper_folders').all()).toEqual([]);
    expect(() => legacy.exec("INSERT INTO paper_folders VALUES('p','missing')")).toThrow();
    expect(() => legacy.exec("INSERT INTO paper_folders VALUES('missing','A')")).toThrow();
    legacy.exec("INSERT INTO paper_folders VALUES('p','A'),('q','A'); DELETE FROM papers WHERE id='p'");
    expect(legacy.prepare('SELECT * FROM paper_folders').all()).toEqual([{ paper_id: 'q', folder_id: 'A' }]);
    legacy.exec("DELETE FROM folders WHERE id='A'");
    expect(legacy.prepare('SELECT * FROM paper_folders').all()).toEqual([]);
    expect(legacy.prepare('SELECT id FROM papers').get()?.id).toBe('q');
  } finally {
    legacy.close();
  }
});

it('supports databases without a folder column and rolls back an unmigratable legacy reference', () => {
  const legacy = new DatabaseSync(':memory:');
  try {
    legacy.exec("PRAGMA foreign_keys=ON; CREATE TABLE papers(id TEXT PRIMARY KEY,folder_id TEXT); INSERT INTO papers VALUES('p','missing')");
    expect(() => migratePaperFolders(legacy)).toThrow();
    expect(legacy.prepare('SELECT folder_id FROM papers').get()?.folder_id).toBe('missing');
    expect(legacy.prepare("SELECT name FROM sqlite_master WHERE name='paper_folders'").get()).toBeUndefined();
    legacy.exec('ALTER TABLE papers DROP COLUMN folder_id');
    migratePaperFolders(legacy);
    expect(legacy.prepare('SELECT * FROM papers').get()).toEqual({ id: 'p' });
    expect(legacy.prepare('SELECT * FROM paper_folders').all()).toEqual([]);
  } finally {
    legacy.close();
  }
});
