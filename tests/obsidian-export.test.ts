import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as LlmModule from '../src/server/llm';
import type { ExportPreview, ExportSuggestion, ExportTarget } from '../src/shared/obsidian-export';
import { editedExportNaming, emptyExportDraft, exportDraftReducer } from '../src/web/state/obsidianExport';

const fixture = vi.hoisted(() => ({ images: '' }));
vi.mock('../src/server/config', () => ({
  BIN: { claude: '/unused/test-claude', codex: null },
  EMAIL: null,
  PATHS: { db: ':memory:', prompts: fileURLToPath(new URL('../prompts', import.meta.url)), get images() { return fixture.images; }, vault: null },
}));
vi.mock('../src/server/llm', async (importOriginal) => ({ ...await importOriginal<typeof LlmModule>(), runLlm: vi.fn() }));

import { db, putArtifact } from '../src/server/db';
import { prepareNoteWrite } from '../src/server/export/vault-target';
import { HttpError } from '../src/server/http-error';
import { runLlm } from '../src/server/llm';
import { exportRoutes } from '../src/server/routes/export';
import { saveSettings } from '../src/server/settings';

const app = new Hono();
app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status : 500));
app.route('/api', exportRoutes);
const path = '/api/papers/atlas/export';
const post = (suffix: string, body?: unknown) => app.request(`${path}${suffix}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
async function inspect(filename: string): Promise<ExportTarget> {
  const response = await app.request(`${path}/target?filename=${encodeURIComponent(filename)}`);
  expect(response.status).toBe(200);
  return response.json();
}

let root: string;
let vault: string;
let papers: string;
const title = 'Graph paths and lattice models';
const date = '2026-06-01';
const analysis = '#### 요약\n\nThe quiet catalogue sorts paths. LOCAL ANALYSIS ONLY.';
const noteBody = 'PRIVATE VAULT NOTE BODY';
const highlightText = 'PRIVATE HIGHLIGHT COMMENT';
const pageText = 'PRIVATE ORIGINAL PAGE TEXT';
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1kAAAAASUVORK5CYII=', 'base64');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'paperlens-export-')));
  vault = join(root, 'vault');
  papers = join(vault, '04_References', 'Papers');
  fixture.images = join(root, 'images');
  mkdirSync(papers, { recursive: true });
  mkdirSync(fixture.images);
  const related = join(vault, '04_References', 'Notes');
  mkdirSync(related);
  writeFileSync(join(related, 'quiet catalogue.md'), noteBody);
  writeFileSync(join(fixture.images, 'clip.png'), image);
  db.exec('DELETE FROM papers; DELETE FROM settings');
  db.prepare('INSERT INTO papers(id,title,authors,year,abstract,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run('atlas', title, JSON.stringify([{ family: 'River' }]), 2026, null, date, date);
  db.prepare('INSERT INTO blocks(paper_id,idx,page,text,lines,page_w,page_h) VALUES(?,?,?,?,?,?,?)')
    .run('atlas', 0, 1, pageText, '[]', 100, 100);
  db.prepare('INSERT INTO highlights(id,paper_id,type,color,position,image_file,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('highlight123', 'atlas', 'area', '#fdd', '{"boundingRect":{"pageNumber":1}}', 'clip.png', highlightText, date, date);
  putArtifact('atlas', 'analysis', analysis, {}, null);
  saveSettings({ vaultPath: vault });
  vi.mocked(runLlm).mockReset();
});

afterEach(() => { rmSync(root, { recursive: true, force: true }); });

it('offers deterministic local preview and checks other names without calling AI or returning stored content', async () => {
  const response = await post('/preview');
  expect(response.status).toBe(200);
  const preview = await response.json() as ExportPreview;
  expect(preview).toMatchObject({
    filename: 'River2026-Graph-paths-lattice-models.md', tags: ['graph', 'paths', 'lattice', 'models'],
    relatedSuggestions: ['quiet catalogue'], target: { kind: 'new' }, hasAnalysis: true,
    model: { engine: 'claude', model: 'sonnet' },
  });
  expect(JSON.stringify(preview)).not.toMatch(/PRIVATE|LOCAL ANALYSIS ONLY/);
  expect(await inspect('A different name.md')).toEqual({ kind: 'new', filename: 'A different name.md' });
  expect(runLlm).not.toHaveBeenCalled();
});

it('does not let consent for A, a renamed token for A, or a legacy boolean authorize an overwrite of B', async () => {
  writeFileSync(join(papers, 'A.md'), 'original A');
  writeFileSync(join(papers, 'B.md'), 'original B');
  const a = await inspect('A.md');
  if (a.kind !== 'exists') throw new Error('Expected existing A.md');
  for (const body of [
    { filename: 'B.md', overwriteConsent: a },
    { filename: 'B.md', overwriteConsent: { filename: 'B.md', revision: a.revision } },
    { filename: 'B.md', overwrite: true },
  ]) expect((await post('', body)).status).toBe(409);
  expect(readFileSync(join(papers, 'B.md'), 'utf8')).toBe('original B');
  expect(readFileSync(join(papers, 'A.md'), 'utf8')).toBe('original A');
  expect((await post('', { filename: 'A.md', overwriteConsent: a, tags: ['manual'], relatedNotes: ['quiet catalogue'] })).status).toBe(200);
  const note = readFileSync(join(papers, 'A.md'), 'utf8');
  expect(note).toContain('tags: [paper, manual]');
  expect(note).toContain('LOCAL ANALYSIS ONLY.');
  expect(note).toContain('![[River2026-highligh.png|400]]');
  expect(note).toContain('- [[quiet catalogue]]');
  expect(readFileSync(join(vault, 'Attachments', 'paper-reader', 'River2026-highligh.png'))).toEqual(image);
});

it('rechecks a new or changed target and reports a distinct elsewhere-in-vault conflict', async () => {
  const filename = 'Edited.md';
  expect(await inspect(filename)).toEqual({ kind: 'new', filename });
  writeFileSync(join(papers, filename), 'first collision');
  expect((await post('', { filename })).status).toBe(409);
  const approval = await inspect(filename);
  if (approval.kind !== 'exists') throw new Error('Expected the collision at the edited name');
  writeFileSync(join(papers, filename), 'an external edit after approval');
  expect((await post('', { filename, overwriteConsent: approval })).status).toBe(409);
  expect(readFileSync(join(papers, filename), 'utf8')).toBe('an external edit after approval');

  mkdirSync(join(vault, 'Elsewhere'));
  const outside = join(vault, 'Elsewhere', 'Collision.MD');
  writeFileSync(outside, noteBody);
  const target = await inspect('collision.md');
  expect(target.kind).toBe('blocked');
  expect((await post('', { filename: 'collision.md' })).status).toBe(409);
  expect(readFileSync(outside, 'utf8')).toBe(noteBody);
  expect(existsSync(join(papers, 'collision.md'))).toBe(false);
  expect((await post('', { filename: '../escape.md' })).status).toBe(400);
});

it('opens new notes exclusively even if another writer creates the file after validation', () => {
  const filename = 'Race.md';
  const write = prepareNoteWrite(vault, filename);
  writeFileSync(join(papers, filename), 'newly created by another writer');
  expect(() => write('this must not replace the other write')).toThrow(HttpError);
  expect(readFileSync(join(papers, filename), 'utf8')).toBe('newly created by another writer');
});

it('leaves user edits saveable after a rejected recommendation, sends metadata only, and retries on a new action', async () => {
  const preview = await (await post('/preview')).json() as ExportPreview;
  let draft = exportDraftReducer(emptyExportDraft, { type: 'load', naming: preview });
  draft = exportDraftReducer(draft, { type: 'rename', value: 'Handwritten.md' });
  draft = exportDraftReducer(draft, { type: 'suggest', suggestion: { status: 'loading' } });
  vi.mocked(runLlm).mockRejectedValueOnce(new Error(noteBody));
  const pending = post('/suggest', { model: preview.model });
  draft = exportDraftReducer(draft, { type: 'retag', value: ' handwritten, review, ' });
  const rejected = await pending;
  expect(rejected.status).toBe(502);
  const error = (await rejected.json() as { error: string }).error;
  expect(error).not.toContain(noteBody);
  draft = exportDraftReducer(draft, { type: 'suggest', suggestion: { status: 'error', message: error } });
  expect((await post('', editedExportNaming(draft))).status).toBe(200);
  expect(readFileSync(join(papers, 'Handwritten.md'), 'utf8')).toContain('tags: [paper, handwritten, review]');
  expect(runLlm).toHaveBeenCalledTimes(1);
  const first = vi.mocked(runLlm).mock.calls[0][0];
  expect(first.prompt).toContain(title);
  expect(first.prompt).not.toMatch(/PRIVATE|LOCAL ANALYSIS ONLY/);

  const abstract = 'A public abstract about archived records.';
  db.prepare('UPDATE papers SET abstract=? WHERE id=?').run(abstract, 'atlas');
  vi.mocked(runLlm).mockResolvedValueOnce({ text: 'archive-index\narchive, index, public-records', by: preview.model });
  const retry = await post('/suggest', { model: preview.model });
  expect(retry.status).toBe(200);
  const recommendation = await retry.json() as ExportSuggestion;
  expect(recommendation).toMatchObject({ filename: 'River2026-archive-index.md', tags: ['archive', 'index', 'public-records'] });
  expect(vi.mocked(runLlm).mock.calls[1][0].prompt).toContain(abstract);
  expect(existsSync(join(papers, 'River2026-archive-index.md'))).toBe(false);
  draft = exportDraftReducer(draft, { type: 'suggest', suggestion: { status: 'ready', result: recommendation } });
  expect(editedExportNaming(draft)).toEqual({ filename: 'Handwritten.md', tags: ['handwritten', 'review'] });
  const applied = exportDraftReducer(draft, { type: 'apply' });
  expect(editedExportNaming(applied)).toEqual({ filename: 'River2026-archive-index.md', tags: ['archive', 'index', 'public-records'] });
});
