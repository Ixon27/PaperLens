import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalysisStatusDto } from '../src/shared/analysis';
import type { ModelSpec } from '../src/shared/models';
import { analysisSaveStatus } from '../src/server/analysis-persistence';
import { db, getArtifact, putArtifact } from '../src/server/db';
import { HttpError } from '../src/server/http-error';
import { cancelJob, getJobRow, subscribeJob, type JobRow } from '../src/server/jobs';
import { resolveModel, runLlm, type LlmResult } from '../src/server/llm';
import type * as Prompts from '../src/server/prompts';
import { analysis } from '../src/server/routes/analysis';
import { getSettings, type Settings } from '../src/server/settings';

vi.mock('../src/server/config', () => ({ PATHS: { db: ':memory:' } }));
vi.mock('../src/server/llm', () => ({ resolveModel: vi.fn(), runLlm: vi.fn() }));
vi.mock('../src/server/settings', () => ({ getSettings: vi.fn() }));
vi.mock('../src/server/prompts', async (importOriginal) => ({
  ...await importOriginal<typeof Prompts>(),
  loadPrompt: (name: string) => name === 'fields' ? {
    'general:GUIDE': 'Use the supplied sample.', 'general:METHODS': 'Index the archive.',
  } : {
    COMMON: 'Archive: {title}. Reading note: {context}',
    'CALL 1': 'fixture-part-1', 'CALL 2': 'fixture-part-2', 'CALL 3': 'fixture-part-3',
  },
}));

const app = new Hono().route('/api', analysis);
app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status : 500));
const path = '/api/papers/atlas/analysis';
const requested: ModelSpec = { engine: 'codex', model: 'archive-model', effort: 'high' };
const newChoice: ModelSpec = { engine: 'claude', model: 'other-model', effort: 'low' };
const archivePlan = 'original archival reading plan';
const putOld = (callsDone: number) => {
  putArtifact('atlas', 'analysis', '#### 요약\nPreviously saved catalog notes.', { field: 'general', callsDone }, requested);
  return getArtifact('atlas', 'analysis');
};

const read = async () => (await app.request(path)).json() as Promise<AnalysisStatusDto>;
const post = (expectedJobId: string | null, restart = false) => app.request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedJobId, restart }),
});
async function begin(expectedJobId: string | null = null, restart = false) {
  const response = await post(expectedJobId, restart);
  expect(response.status).toBe(200);
  return (await response.json() as { jobId: string }).jobId;
}

function waitForJob(id: string, until: (job: JobRow) => boolean): Promise<JobRow> {
  const current = getJobRow(id)!;
  if (until(current)) return Promise.resolve(current);
  const { promise, resolve } = Promise.withResolvers<JobRow>();
  const subscription = subscribeJob(id, () => {
    const next = getJobRow(id)!;
    if (until(next)) {
      subscription?.unsubscribe();
      resolve(next);
    }
  });
  return promise;
}
const finish = (id: string) => waitForJob(id, (j) => j.status === 'done' || j.status === 'error');

function part(prompt: string) {
  const id = Number(/fixture-part-(\d)/.exec(prompt)?.[1]);
  if (id !== 1 && id !== 2 && id !== 3) throw new Error('Unknown sample request');
  return id;
}
function output(id: 1 | 2 | 3, by = requested): LlmResult {
  return { text: `#### ${['요약', 'Methods', 'Results'][id - 1]}\nCatalog annotation ${id}.`, by };
}

beforeEach(() => {
  db.prepare('DELETE FROM papers').run();
  db.prepare('INSERT INTO papers(id,title,field,pdf_file,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run('atlas', 'Atlas of Reading Rooms', 'general', 'atlas.pdf', '2026-12-01', '2026-12-01');
  db.prepare('INSERT INTO blocks(paper_id,idx,page,text,lines,page_w,page_h) VALUES(?,?,?,?,?,?,?)')
    .run('atlas', 0, 1, 'An index card points to the reading room register.', '[]', 600, 800);
  vi.mocked(resolveModel).mockReset().mockReturnValue(requested);
  vi.mocked(getSettings).mockReset().mockReturnValue({ readerContext: archivePlan } as Settings);
  vi.mocked(runLlm).mockReset().mockImplementation(async ({ prompt }) => output(part(prompt)));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('saved analysis and durable drafts', () => {
  it('loads an empty analysis without starting AI and rejects a stale start after publishing', async () => {
    expect(await read()).toEqual({ saved: null, draft: null, job: null });
    expect(vi.mocked(runLlm)).not.toHaveBeenCalled();
    const id = await begin();
    expect((await finish(id)).status).toBe('done');
    expect((await read()).saved?.content).toContain('Catalog annotation 3.');
    expect((await post(null)).status).toBe(409);
    expect(vi.mocked(runLlm)).toHaveBeenCalledTimes(3);
  });

  it('keeps the prior complete artifact intact until every missing part of a re-analysis succeeds', async () => {
    const old = putOld(3);
    vi.mocked(runLlm).mockImplementation(async ({ prompt }) => {
      const id = part(prompt);
      if (id === 1) throw new Error('The first request failed.');
      return output(id, id === 3 ? newChoice : requested);
    });
    const first = await begin();
    expect((await finish(first)).error).toBe('The first request failed.');
    expect(getArtifact('atlas', 'analysis')).toEqual(old);
    expect(analysisSaveStatus('atlas')).toBe('complete');
    const draft = (await read()).draft;
    expect(draft).toMatchObject({ callsDone: 2, partModels: { 2: requested, 3: newChoice } });
    expect(draft?.content).not.toContain('Catalog annotation 1.');

    vi.mocked(resolveModel).mockReturnValue(newChoice);
    vi.mocked(getSettings).mockReturnValue({ readerContext: 'revised reading plan' } as Settings);
    db.prepare("UPDATE papers SET field='cs' WHERE id='atlas'").run();
    vi.mocked(runLlm).mockClear().mockImplementation(async ({ prompt }) => output(part(prompt)));
    const retry = await begin(first);
    expect((await finish(retry)).status).toBe('done');
    const calls = vi.mocked(runLlm).mock.calls.map(([{ prompt, model }]) => ({ id: part(prompt), prompt, model }));
    expect(calls).toEqual([{ id: 1, prompt: expect.stringContaining(archivePlan), model: requested }]);
    const final = await read();
    expect(final.draft).toBeNull();
    expect(final.saved?.meta).toEqual({ field: 'general', callsDone: 3, partModels: { 1: requested, 2: requested, 3: newChoice }, by: null });
    expect(final.saved?.content).toBe('#### 요약\nCatalog annotation 1.\n\n#### Methods\nCatalog annotation 2.\n\n#### Results\nCatalog annotation 3.');
  });

  it('coalesces an active start without discarding its draft and ignores results that arrive after cancellation', async () => {
    const old = putOld(3);
    const delayed = Promise.withResolvers<LlmResult>();
    vi.mocked(runLlm).mockImplementation(({ prompt }) => part(prompt) === 3 ? Promise.resolve(output(3)) : delayed.promise);
    const id = await begin();
    await waitForJob(id, (job) => job.progress >= 1 / 3);
    expect(await begin(null, true)).toBe(id);
    expect((await read()).job).toMatchObject({ id, status: 'running' });
    expect(cancelJob(id)).toBe(true);
    delayed.resolve(output(1));
    expect((await finish(id)).error).toBe('취소됨');
    expect(getArtifact('atlas', 'analysis')).toEqual(old);
    expect((await read()).draft).toMatchObject({ callsDone: 1, partModels: { 3: requested } });

    vi.mocked(runLlm).mockClear().mockImplementation(async ({ prompt }) => output(part(prompt)));
    expect((await finish(await begin(id))).status).toBe('done');
    expect(vi.mocked(runLlm).mock.calls.map(([{ prompt }]) => part(prompt))).toEqual([1, 2]);
  });

  it('does not infer reusable part identities from a legacy partial or count a malformed response as complete', async () => {
    const old = putOld(1);
    expect(analysisSaveStatus('atlas')).toBe('partial');
    expect((await read()).draft).toBeNull();
    vi.mocked(runLlm).mockImplementation(async ({ prompt }) => {
      const id = part(prompt);
      return id === 2 ? { text: '```md\n#### Fenced pseudo-heading\n```', by: requested } : output(id);
    });
    const id = await begin();
    expect((await finish(id)).status).toBe('error');
    expect(vi.mocked(runLlm).mock.calls.map(([{ prompt }]) => part(prompt))).toEqual([1, 2, 3, 2]);
    expect(getArtifact('atlas', 'analysis')).toEqual(old);
    expect((await read()).draft).toMatchObject({ callsDone: 2, partModels: { 1: requested, 3: requested } });
  });

  it('retries only publishing if all three parts reached disk before a save failure', async () => {
    const old = putOld(3);
    db.exec(`CREATE TRIGGER fail_analysis_publish BEFORE UPDATE ON artifacts
      WHEN NEW.kind='analysis' BEGIN SELECT RAISE(ABORT, 'Example disk error'); END`);
    let id: string;
    try {
      id = await begin();
      expect((await finish(id)).error).toContain('Example disk error');
      expect(getArtifact('atlas', 'analysis')).toEqual(old);
      expect((await read()).draft?.callsDone).toBe(3);
    } finally {
      db.exec('DROP TRIGGER fail_analysis_publish');
    }
    vi.mocked(runLlm).mockClear();
    expect((await finish(await begin(id))).status).toBe('done');
    expect(vi.mocked(runLlm)).not.toHaveBeenCalled();
    const final = await read();
    expect(final.draft).toBeNull();
    expect(final.saved?.content).toContain('Catalog annotation 3.');
  });

  it('keeps partial progress without a saved artifact and rejects reuse against a changed paper', async () => {
    vi.mocked(runLlm).mockImplementation(async ({ prompt }) => {
      const id = part(prompt);
      if (id !== 2) throw new Error('Request stopped.');
      return output(id);
    });
    const first = await begin();
    await finish(first);
    expect(analysisSaveStatus('atlas')).toBe('partial');
    expect((await read()).saved).toBeNull();
    db.prepare("UPDATE blocks SET text='The replacement register has different page numbers.' WHERE paper_id=?").run('atlas');
    vi.mocked(runLlm).mockClear().mockImplementation(async ({ prompt }) => output(part(prompt)));
    expect((await post(first)).status).toBe(409);
    expect(vi.mocked(runLlm)).not.toHaveBeenCalled();
    expect((await read()).draft?.content).toContain('Catalog annotation 2.');
    expect((await finish(await begin(first, true))).status).toBe('done');
    expect(vi.mocked(runLlm).mock.calls.map(([{ prompt }]) => part(prompt))).toEqual([1, 2, 3]);
    expect(analysisSaveStatus('atlas')).toBe('complete');
  });
});
