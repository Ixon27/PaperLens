import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import type * as Config from '../src/server/config';
import type { ModelSpec } from '../src/shared/models';
import { anchorOf } from '../src/shared/explain';
import { PATHS } from '../src/server/config';
import { db, putArtifact } from '../src/server/db';
import { HttpError } from '../src/server/http-error';
import { cancelJob, getJobRow, subscribeJob, type JobRow } from '../src/server/jobs';
import { runLlm, type LlmResult } from '../src/server/llm';
import { citations } from '../src/server/routes/citations';
import { papers } from '../src/server/routes/papers';
import { threads } from '../src/server/routes/threads';

const model = vi.hoisted(() => ({ engine: 'codex', model: 'fixture-model', effort: 'low' }) satisfies ModelSpec);
vi.mock('../src/server/config', async (load) => {
  const original = await load<typeof Config>();
  return { ...original, PATHS: { ...original.PATHS, db: ':memory:' } };
});
vi.mock('../src/server/llm', () => ({ resolveModel: () => model, runLlm: vi.fn() }));

const previousImages = PATHS.images;
const images = mkdtempSync(join(tmpdir(), 'paperlens-consent-'));
PATHS.images = images;

const app = new Hono().route('/api', papers).route('/api', citations).route('/api', threads);
app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status : 500));
const paper = '/api/papers/atlas';
const cite = `${paper}/citation?keys=12`;
const refs = `${paper}/references`;
const cards = `${paper}/explanations`;
const profile = 'Use examples from library catalogues.';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4OcAAAAASUVORK5CYII=';
const refsEntry = { key: '12', doi: '10.1234/index', title: 'The index', authors: null, year: null, journal: null };
const sample = [
  { page: 1, kind: 'heading', text: 'Measuring registers' },
  { page: 1, kind: 'body', text: 'The initial register sample tests the catalogue.' },
  { page: 2, kind: 'body', text: 'The calibration for Figure 1 uses the atlas baseline.' },
  { page: 2, kind: 'caption', text: 'Figure 1. Register calibration.' },
  { page: 2, kind: 'heading', text: 'An unrelated appendix' },
  { page: 2, kind: 'body', text: 'Unrelated donor inventory should stay outside the initial prompt.' },
  { page: 2, kind: 'body', text: 'Table 2 lists the original counts.' },
  { page: 2, kind: 'caption', text: 'Table 2. Counts by reading room.' },
].map((block) => ({ ...block, isRef: false }));

const read = async (path: string) => (await app.request(path)).json();
const post = (path: string, body?: unknown) => app.request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});
function finished(id: string) {
  const { promise, resolve, reject } = Promise.withResolvers<JobRow | null>();
  const subscribed = subscribeJob(id, ({ event }) => {
    if (event === 'done' || event === 'error') resolve(getJobRow(id));
  });
  if (!subscribed) reject(new Error(`No extraction job ${id}`));
  return promise;
}
const output = { text: '# Register calibration\n\n- Compare the sample.', by: model };

beforeEach(() => {
  db.prepare('DELETE FROM papers').run();
  db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run('app', JSON.stringify({ readerContext: profile }));
  const insertPaper = db.prepare('INSERT INTO papers(id,title,doi,page_count,created_at,updated_at) VALUES(?,?,?,2,?,?)');
  insertPaper.run('atlas', 'An archival atlas', null, '2026-12-01', '2026-12-01');
  insertPaper.run('index', 'The index', refsEntry.doi, '2026-12-01', '2026-12-01');
  const block = db.prepare('INSERT INTO blocks(paper_id,idx,page,text,lines,page_w,page_h,kind) VALUES(?,?,?,?,?,?,?,?)');
  sample.forEach((b, idx) => block.run('atlas', idx, b.page, b.text, '[]', 612, 792, b.kind));
  vi.mocked(runLlm).mockReset().mockResolvedValue(output);
});

afterAll(() => {
  db.close();
  PATHS.images = previousImages;
  rmSync(images, { recursive: true, force: true });
});

it('does not create a job on repeated citation reads and uses a stored list immediately', async () => {
  expect(await read(cite)).toEqual({ status: 'missing' });
  expect(await read(cite)).toEqual({ status: 'missing' });
  expect(await read(`${paper}/jobs`)).toEqual([]);
  expect(runLlm).not.toHaveBeenCalled();

  putArtifact('atlas', 'references', JSON.stringify([refsEntry]), {}, model);
  expect(await read(cite)).toEqual({ status: 'ok', entries: [{ ...refsEntry, inLibrary: 'index' }] });
  expect(await (await post(refs)).json()).toEqual({ jobId: null });
  expect(runLlm).not.toHaveBeenCalled();
});

it('attaches to an existing extraction, stops on cancel, and only tries again on explicit POST', async () => {
  vi.mocked(runLlm).mockImplementationOnce(({ signal }) => {
    const { promise, reject } = Promise.withResolvers<LlmResult>();
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    return promise;
  });
  const { jobId } = await (await post(refs)).json() as { jobId: string };
  expect(await read(cite)).toEqual({ status: 'pending', jobId });
  expect(await (await post(refs)).json()).toEqual({ jobId });
  expect(runLlm).toHaveBeenCalledTimes(1);
  const cancelled = finished(jobId);
  expect(cancelJob(jobId)).toBe(true);
  expect(await cancelled).toMatchObject({ status: 'error', error: '취소됨' });
  expect(await read(cite)).toEqual({ status: 'missing' });
  expect(runLlm).toHaveBeenCalledTimes(1);

  vi.mocked(runLlm).mockResolvedValueOnce({ text: JSON.stringify([refsEntry]), by: model });
  const retry = await (await post(refs)).json() as { jobId: string };
  expect(retry.jobId).not.toBe(jobId);
  expect(await finished(retry.jobId)).toMatchObject({ status: 'done' });
  expect(await read(cite)).toMatchObject({ status: 'ok', entries: [{ key: '12' }] });
  expect(runLlm).toHaveBeenCalledTimes(2);
});

it('leaves extraction retryable instead of storing an empty list when AI sends an invalid response', async () => {
  vi.mocked(runLlm).mockResolvedValueOnce({ text: '{"not":"a reference list"}', by: model });
  const { jobId } = await (await post(refs)).json() as { jobId: string };
  expect(await finished(jobId)).toMatchObject({ status: 'error', error: 'AI의 참고문헌 응답을 읽지 못했습니다' });
  expect(await read(cite)).toEqual({ status: 'missing' });
  expect(await read(refs)).toMatchObject({ entries: null });
  expect(runLlm).toHaveBeenCalledTimes(1);
});

async function newCard(at: number) {
  const response = await post(cards, { anchor: anchorOf(sample, at) });
  expect(response.status).toBe(200);
  return await response.json() as { id: string; answered: boolean };
}

it('sends only the section and disclosed reader profile on first generation, but keeps normal follow-up context', async () => {
  expect(await read(cards)).toEqual([]);
  const card = await newCard(0);
  const thread = `/api/threads/${card.id}`;
  expect(await read(`${thread}/messages`)).toEqual([]);
  expect(runLlm).not.toHaveBeenCalled();

  expect(await (await post(`${thread}/ask`, { action: 'card' })).text()).toContain('event: done');
  const [sent] = vi.mocked(runLlm).mock.calls[0];
  expect(sent.system).toContain(profile);
  expect(sent.prompt).toContain('Measuring registers');
  expect(sent.prompt).toContain('[p.2]\nThe calibration for Figure 1 uses the atlas baseline.');
  expect(`${sent.system}\n${sent.prompt}`).not.toMatch(/donor inventory|Figure 1\. Register calibration/);
  expect(sent.imagePath).toBeUndefined();

  expect(await read(cards)).toEqual([expect.objectContaining({ id: card.id, answered: true })]);
  expect(await read(`${thread}/messages`)).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'assistant', content: output.text })]));
  expect(runLlm).toHaveBeenCalledTimes(1);

  await (await post(`${thread}/ask`, { action: 'ask', question: 'What else is included?' })).text();
  expect(vi.mocked(runLlm).mock.lastCall?.[0].system).toContain('Unrelated donor inventory');
});

it.each([
  { at: 3, caption: 'Figure 1. Register calibration.', mention: 'The calibration for Figure 1 uses the atlas baseline.', image: true },
  { at: 7, caption: 'Table 2. Counts by reading room.', mention: 'Table 2 lists the original counts.', image: false },
])('sends the named caption, mentions and only the approved page image ($caption)', async ({ at, caption, mention, image }) => {
  const { id } = await newCard(at);
  const response = await post(`/api/threads/${id}/ask`, { action: 'card', imageDataUrl: image ? `data:image/png;base64,${png}` : undefined });
  expect(await response.text()).toContain('event: done');
  const [sent] = vi.mocked(runLlm).mock.calls[0];
  expect(sent.prompt).toContain(caption);
  expect(sent.prompt).toContain(mention);
  expect(`${sent.system}\n${sent.prompt}`).not.toMatch(/donor inventory|initial register sample/);
  if (image) expect(readFileSync(sent.imagePath!).toString('base64')).toBe(png);
  else expect(sent.imagePath).toBeUndefined();
});

it('rejects a concurrent initial request for the same card without sending it to the provider', async () => {
  const { id } = await newCard(0);
  const gate = Promise.withResolvers<typeof output>();
  vi.mocked(runLlm).mockReturnValueOnce(gate.promise);
  const path = `/api/threads/${id}/ask`;
  const original = await post(path, { action: 'card' });
  try {
    expect((await post(path, { action: 'card' })).status).toBe(409);
    expect(runLlm).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve(output);
    await original.text();
  }
});
