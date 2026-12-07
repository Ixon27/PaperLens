import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import type { LlmResult } from '../src/server/llm';

vi.mock('../src/server/config', () => ({
  EMAIL: null,
  BIN: { claude: null, codex: null },
  PATHS: { db: ':memory:', vault: '', prompts: fileURLToPath(new URL('../prompts', import.meta.url)) },
}));
vi.mock('../src/server/llm', () => ({
  resolveModel: () => ({ engine: 'codex', model: 'test-quick', effort: 'low' }),
  runLlm: vi.fn(),
}));

import { db } from '../src/server/db';
import { HttpError } from '../src/server/http-error';
import { runLlm } from '../src/server/llm';
import { terms } from '../src/server/routes/terms';

const app = new Hono();
app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status : 500));
app.route('/api', terms);
const path = '/api/papers/optics/terms';
const lookup = (term: string) => app.request(`${path}/lookup?${new URLSearchParams({ term })}`);
const generate = (term: string, page: number, options: { signal?: AbortSignal; block?: number } = {}) => app.request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ term, page, block: options.block }), signal: options.signal,
});
const response = (definition: string): LlmResult => ({ text: JSON.stringify({ definition }), by: { engine: 'codex', model: 'test-quick', effort: 'low' } });

beforeEach(() => {
  db.exec('DELETE FROM papers');
  db.prepare('INSERT INTO papers(id,title,created_at,updated_at) VALUES(?,?,?,?)').run('optics', 'Optical path tracking', '2026-01-01', '2026-01-01');
  const block = db.prepare(`INSERT INTO blocks(paper_id,idx,page,text,lines,page_w,page_h) VALUES('optics',?,?,?,'[]',600,800)`);
  block.run(0, 1, 'First page: quartz probe overview.');
  block.run(1, 2, 'A blue chamber is used for calibration.');
  block.run(2, 3, 'A red chamber is used for measurement.');
  db.prepare(`INSERT INTO translations(paper_id,block_idx,ko) VALUES('optics',1,'광학 경로를 교정합니다.'), ('optics',2,'광학 경로를 측정합니다.')`).run();
  vi.mocked(runLlm).mockReset().mockResolvedValue(response('설명'));
});

it('returns a normalized saved hit and a read-only miss without running a model', async () => {
  db.prepare(`INSERT INTO terms(id,paper_id,term,term_key,ko,definition,in_paper,page,created_at)
    VALUES('saved','optics','Quartz probe','quartz probe','석영 프로브','저장된 설명','',3,'2026-01-01')`).run();

  const hit = await lookup('　ＱＵＡＲＴＺ\tprobe?');
  expect(hit.status).toBe(200);
  expect(await hit.json()).toMatchObject({ id: 'saved', term: 'Quartz probe', definition: '저장된 설명', page: 3 });
  const miss = await lookup('unknown probe');
  expect(miss.status).toBe(200);
  expect(await miss.json()).toBeNull();
  expect((await lookup('?!')).status).toBe(400);
  expect(vi.mocked(runLlm)).not.toHaveBeenCalled();
  const dictionary = await app.request(path);
  expect((await dictionary.json() as { id: string }[]).map(({ id }) => id)).toEqual(['saved']);
});

it('grounds typed Korean terms on the current page and selected terms in the exact original block', async () => {
  const typed = await generate('광학 경로', 3);
  expect(await typed.json()).toMatchObject({ term: '광학 경로', page: 3 });
  const firstRequest = vi.mocked(runLlm).mock.calls[0]![0];
  expect(firstRequest.system).toContain('Optical path tracking');
  expect(firstRequest.system).toContain('First page: quartz probe overview.');
  expect(firstRequest.prompt).toContain('A red chamber is used for measurement.');
  expect(firstRequest.prompt).not.toContain('A blue chamber is used for calibration.');

  const selected = await generate('위상 지연', 2, { block: 1 });
  expect(await selected.json()).toMatchObject({ term: '위상 지연', page: 2 });
  expect(vi.mocked(runLlm).mock.calls[1]![0].prompt).toContain('A blue chamber is used for calibration.');
  const cached = await generate('  광학  경로!', 2, { block: 1 });
  expect(await cached.json()).toMatchObject({ term: '광학 경로', page: 3 });
  expect(vi.mocked(runLlm)).toHaveBeenCalledTimes(2);
});

it('does not cache a cancelled generation or let its late reply overwrite an explicit retry', async () => {
  const firstEntered = Promise.withResolvers<AbortSignal>();
  const firstReply = Promise.withResolvers<LlmResult>();
  const retryEntered = Promise.withResolvers<void>();
  const retryReply = Promise.withResolvers<LlmResult>();
  vi.mocked(runLlm)
    .mockImplementationOnce(({ signal }) => {
      firstEntered.resolve(signal!);
      return firstReply.promise;
    })
    .mockImplementationOnce(() => {
      retryEntered.resolve();
      return retryReply.promise;
    });

  const controller = new AbortController();
  const first = generate('quartz probe', 1, { signal: controller.signal });
  const requestSignal = await firstEntered.promise;
  controller.abort();
  expect(requestSignal.aborted).toBe(true);
  const retry = generate('Quartz probe', 2);
  await retryEntered.promise;
  firstReply.resolve(response('취소한 설명'));
  expect((await first).status).toBe(499);
  expect(await (await lookup('quartz probe')).json()).toBeNull();
  retryReply.resolve(response('다시 만든 설명'));
  expect(await (await retry).json()).toMatchObject({ definition: '다시 만든 설명', page: 2 });
  expect(await (await lookup('quartz probe')).json()).toMatchObject({ definition: '다시 만든 설명', page: 2 });
});
