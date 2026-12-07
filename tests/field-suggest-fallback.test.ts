import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineId } from '../src/shared/models';
import type * as Config from '../src/server/config';

vi.mock('../src/server/config', async (importOriginal) => {
  const original = await importOriginal<typeof Config>();
  return { ...original, PATHS: { ...original.PATHS, db: ':memory:' } };
});
vi.mock('../src/server/llm/index', () => ({ runLlm: vi.fn(), enginesAvailable: vi.fn() }));

import { db, getPaper } from '../src/server/db';
import { HttpError } from '../src/server/http-error';
import { enginesAvailable, runLlm } from '../src/server/llm/index';
import { papers } from '../src/server/routes/papers';
import { getSettings, saveSettings } from '../src/server/settings';

const app = new Hono().route('/api', papers);
app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status : 500));

const fieldPath = '/api/papers/paper/field';
const request = (path: string, method: string, body?: string) => app.request(path, {
  method, headers: { 'Content-Type': 'application/json' }, body,
});
const suggest = (engine: EngineId) => request(`${fieldPath}/suggest`, 'POST', JSON.stringify({ engine }));
const answer = (engine: EngineId, field: string) => ({
  text: JSON.stringify({ field }), by: { engine, model: 'fixture-model', effort: 'low' },
});
const enginesCalled = () => vi.mocked(runLlm).mock.calls.map(([req]) => req.model?.engine);
const paper = () => getPaper('paper')!;

beforeEach(() => {
  db.prepare('DELETE FROM papers').run();
  db.prepare('DELETE FROM settings').run();
  db.prepare('INSERT INTO papers(id,title,abstract,created_at,updated_at) VALUES(?,?,?,?,?)').run(
    'paper', 'Gravitational waves', 'We observe a binary merger.', '2025-01-01', '2025-01-01',
  );
  saveSettings({
    engine: 'claude', vaultPath: null,
    claude: { quickModel: 'claude-quick', quickEffort: 'medium', heavyModel: 'claude-heavy' },
    codex: { quickModel: 'codex-quick', quickEffort: 'low', heavyModel: 'codex-heavy' },
  });
  db.prepare("INSERT INTO settings(key,value) VALUES('lastEngine','codex')").run();
  vi.mocked(runLlm).mockReset();
  vi.mocked(enginesAvailable).mockReset().mockReturnValue({ claude: true, codex: true });
});

afterAll(() => db.close());

describe('explicit field suggestion', () => {
  it('uses the selected quick profile and not the previously successful engine', async () => {
    vi.mocked(runLlm).mockResolvedValueOnce(answer('claude', 'astro'));
    const res = await suggest(getSettings().engine);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'suggested', suggested: 'astro', engine: 'claude' });
    expect(enginesCalled()).toEqual(['claude']);
    const [call] = vi.mocked(runLlm).mock.calls[0];
    expect(call).toMatchObject({ profile: 'quick', model: { engine: 'claude', model: 'claude-quick', effort: 'medium' } });
    expect(call.prompt).toContain('Gravitational waves');
    expect(call.prompt).toContain('We observe a binary merger.');
    expect(paper().field_suggested).toBe('astro');
  });

  it('uses first-page text instead of later pages when the abstract is absent', async () => {
    db.prepare("UPDATE papers SET abstract=NULL WHERE id='paper'").run();
    const block = db.prepare("INSERT INTO blocks(paper_id,idx,page,text,lines,page_w,page_h,kind) VALUES('paper',?,?,?,'[]',612,792,'body')");
    block.run(0, 1, 'Beginning of the article');
    block.run(1, 2, 'This second page is not needed');
    vi.mocked(runLlm).mockResolvedValueOnce(answer('claude', 'physics'));
    expect((await suggest('claude')).status).toBe(200);
    const [call] = vi.mocked(runLlm).mock.calls[0];
    expect(call.prompt).toContain('Beginning of the article');
    expect(call.prompt).not.toContain('This second page is not needed');
  });

  it('pins a request to the displayed service even if global settings already changed', async () => {
    const displayed = getSettings().engine;
    saveSettings({ engine: 'codex' });
    vi.mocked(runLlm).mockResolvedValueOnce(answer(displayed, 'physics'));
    expect((await suggest(displayed)).status).toBe(200);
    expect(enginesCalled()).toEqual(['claude']);
    expect(getSettings().engine).toBe('codex');
  });

  it.each([
    ['usage', "You've hit your weekly limit"],
    ['usage', 'unexpected status 429 Too Many Requests'],
    ['auth', 'Not logged in · Please run /login'],
  ])('offers an alternate after a %s failure but sends only on a separate named request', async (reason, message) => {
    vi.mocked(runLlm).mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce(answer('codex', 'physics'));
    const primary = await suggest('claude');
    expect(primary.status).toBe(200);
    expect(await primary.json()).toEqual({ status: 'unavailable', reason, alternate: 'codex' });
    expect(enginesCalled()).toEqual(['claude']);
    expect(paper().field_suggested).toBeNull();

    const alternate = await suggest('codex');
    expect(alternate.status).toBe(200);
    expect(await alternate.json()).toEqual({ status: 'suggested', suggested: 'physics', engine: 'codex' });
    expect(enginesCalled()).toEqual(['claude', 'codex']);
    expect(vi.mocked(runLlm).mock.calls[1][0]).toMatchObject({
      profile: 'quick', model: { engine: 'codex', model: 'codex-quick', effort: 'low' },
    });
    expect(getSettings().engine).toBe('claude');
  });

  it('does not send the prompt if the requested service is missing', async () => {
    vi.mocked(enginesAvailable).mockReturnValue({ claude: false, codex: true });
    const res = await suggest('claude');
    expect(await res.json()).toEqual({ status: 'unavailable', reason: 'missing', alternate: 'codex' });
    expect(runLlm).not.toHaveBeenCalled();
  });

  it('does not offer a service that is also missing', async () => {
    vi.mocked(enginesAvailable).mockReturnValue({ claude: false, codex: false });
    const res = await suggest('claude');
    expect(await res.json()).toEqual({ status: 'unavailable', reason: 'missing', alternate: null });
    expect(runLlm).not.toHaveBeenCalled();
  });

  it('leaves an ordinary failure on the named service without offering another', async () => {
    vi.mocked(runLlm).mockRejectedValueOnce(new Error('시간 초과'));
    const res = await suggest('claude');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: '시간 초과' });
    expect(enginesCalled()).toEqual(['claude']);
    expect(paper().field_suggested).toBeNull();
  });

  it('does not send again or save a field if the named service returns an unknown field', async () => {
    vi.mocked(runLlm).mockResolvedValueOnce(answer('claude', 'sports'));
    const res = await suggest('claude');
    expect(await res.json()).toEqual({ status: 'unrecognized' });
    expect(enginesCalled()).toEqual(['claude']);
    expect(paper().field_suggested).toBeNull();
  });

  it('returns a saved suggestion and confirms a manual override without calling an engine', async () => {
    db.prepare("UPDATE papers SET field_suggested='astro' WHERE id='paper'").run();
    const res = await suggest('codex');
    expect(await res.json()).toEqual({ status: 'suggested', suggested: 'astro', engine: null });
    const confirmed = await request(fieldPath, 'PUT', JSON.stringify({ field: 'physics' }));
    expect(confirmed.status).toBe(200);
    expect(paper()).toMatchObject({ field: 'physics', field_suggested: 'astro' });
    expect(runLlm).not.toHaveBeenCalled();
  });

  it.each([undefined, '{', 'null', '{}', '{"engine":123}', '{"engine":"other"}'])('rejects an invalid request (%s) without calling an engine', async (body) => {
    const res = await request(`${fieldPath}/suggest`, 'POST', body);
    expect(res.status).toBe(400);
    expect(runLlm).not.toHaveBeenCalled();
  });
});
