import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { PaperSearchMatch, SearchExcerpt } from '../src/shared/paper-search';

vi.mock('../src/server/config', () => ({
  PATHS: { db: ':memory:', pdfs: '/unused/pdfs', images: '/unused/images', tmp: '/unused/tmp', prompts: '/unused/prompts' },
  BIN: { claude: null, codex: null },
  EMAIL: null,
}));

import { db, getPaper, putArtifact, refreshFts } from '../src/server/db';
import { HttpError } from '../src/server/http-error';
import { papers } from '../src/server/routes/papers';
import { highlights } from '../src/server/routes/highlights';
import { applyPaper, applyRow, deleteRow, readPaperRows } from '../src/server/sync/rows';

const app = new Hono();
app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status : 500));
app.route('/api', papers);
app.route('/api', highlights);

const jsonRequest = (path: string, method: string, body: unknown) => app.request(`/api${path}`, {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const patch = (body: unknown) => jsonRequest('/papers/a', 'PATCH', body);
const search = async (query: string) => {
  const response = await app.request(`/api/papers?q=${encodeURIComponent(query)}`);
  expect(response.status).toBe(200);
  return response.json() as Promise<{ id: string; searchMatch: PaperSearchMatch }[]>;
};
const position = { boundingRect: { pageNumber: 3, x1: 1, y1: 1, x2: 20, y2: 10, width: 100, height: 100 }, rects: [] };
const matchedWords = (excerpt: SearchExcerpt) => excerpt.ranges.map(({ start, end }) => excerpt.snippet.slice(start, end));

beforeEach(() => {
  db.exec('DELETE FROM papers; DELETE FROM papers_fts');
  const insert = db.prepare('INSERT INTO papers(id,title,authors,created_at,updated_at) VALUES(?,?,?,?,?)');
  insert.run('a', 'Quantum transport', JSON.stringify([{ given: 'Ada', family: 'Lovelace' }]), '2026-01-01', '2026-01-01');
  insert.run('b', 'Other result', '[]', '2026-02-01', '2026-02-01');
  db.prepare("INSERT INTO blocks(paper_id,idx,page,text,lines,page_w,page_h) VALUES('a',0,1,'Calibrated resonator measurements','[]',100,100)").run();
  refreshFts('a');
  refreshFts('b');
});

describe('explicit paper organization', () => {
  it('defaults to unstarred/unread and never infers read status from opening a paper', async () => {
    const response = await app.request('/api/papers/a/reading-session', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ starred: false, readStatus: 'unread' });
    expect(getPaper('a')).toMatchObject({ starred: 0, read_status: 'unread', last_opened_at: expect.any(String) });
    expect(await (await app.request('/api/papers')).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'a', starred: false, readStatus: 'unread' })]));
  });

  it('reports a running analysis separately from an available saved result', async () => {
    const select = async () => (await (await app.request('/api/papers')).json()).find((paper: { id: string }) => paper.id === 'a').status;
    db.prepare("INSERT INTO jobs(id,paper_id,kind,status,created_at,updated_at) VALUES('analysis-a','a','analysis','running','x','x')").run();
    expect(await select()).toMatchObject({ analysis: false, analysisState: 'none', analysisRunning: true });
    putArtifact('a', 'analysis', 'Saved synthetic analysis', { callsDone: 3 }, null);
    expect(await select()).toMatchObject({ analysis: true, analysisState: 'complete', analysisRunning: true });
    db.prepare("UPDATE jobs SET status='done' WHERE id='analysis-a'").run();
    expect(await select()).toMatchObject({ analysis: true, analysisState: 'complete', analysisRunning: false });
  });

  it('updates both flags independently, supports every state, and preserves flags on metadata edits', async () => {
    expect(await (await patch({ starred: true, readStatus: 'reading' })).json()).toMatchObject({ starred: true, readStatus: 'reading' });
    expect(await (await patch({ title: 'Edited title' })).json()).toMatchObject({ title: 'Edited title', starred: true, readStatus: 'reading' });
    expect(await (await patch({ readStatus: 'read' })).json()).toMatchObject({ starred: true, readStatus: 'read' });
    await app.request('/api/papers/a/reading-session', { method: 'POST' });
    expect(getPaper('a')?.read_status).toBe('read');
    expect(await (await patch({ starred: false, readStatus: 'unread' })).json()).toMatchObject({ starred: false, readStatus: 'unread' });
  });

  it.each([
    { starred: 1 }, { starred: 0 }, { starred: 'true' }, { starred: null }, { starred: [] },
    { readStatus: 'Read' }, { readStatus: 'done' }, { readStatus: '' }, { readStatus: null }, { readStatus: 1 }, { readStatus: {} },
    { starred: true, readStatus: 'invalid', title: 'Must not save' }, null, [], 'read',
  ])('rejects invalid flag input atomically: %j', async (body) => {
    const before = getPaper('a');
    expect((await patch(body)).status).toBe(400);
    expect(getPaper('a')).toEqual(before);
  });

  it('rejects malformed JSON and unknown papers without changing data', async () => {
    expect((await app.request('/api/papers/a', { method: 'PATCH', body: '{' })).status).toBe(400);
    expect((await jsonRequest('/papers/missing', 'PATCH', { starred: true })).status).toBe(404);
    expect(getPaper('a')).toMatchObject({ starred: 0, read_status: 'unread' });
  });
});

describe('partial paper metadata edits', () => {
  it('leaves unedited metadata and a suggested field alone, and saves an explicit field with the other edits', async () => {
    db.prepare("UPDATE papers SET field_suggested='physics', year=2024, journal='Retained Journal' WHERE id='a'").run();
    const titleOnly = await patch({ title: 'Retitled result' });
    expect(titleOnly.status).toBe(200);
    expect(await titleOnly.json()).toMatchObject({
      title: 'Retitled result', field: null, fieldSuggested: 'physics', year: 2024,
      journal: 'Retained Journal', authors: [{ given: 'Ada', family: 'Lovelace' }],
    });
    const explicit = await patch({ title: 'Reviewed result', field: 'physics', year: null });
    expect(explicit.status).toBe(200);
    expect(await explicit.json()).toMatchObject({ title: 'Reviewed result', field: 'physics', year: null, journal: 'Retained Journal' });
    expect((await search('Reviewed')).map((row) => row.id)).toEqual(['a']);
    expect(await search('Retitled')).toEqual([]);
  });

  it.each([{ year: '2021abc' }, { year: 2021.5 }, { year: 0 }, { year: 10000 }, { field: 'auto' }])
    ('rejects invalid metadata without saving other fields: %j', async (invalid) => {
      const before = getPaper('a');
      expect((await patch({ title: 'Must not save', field: 'physics', ...invalid })).status).toBe(400);
      expect(getPaper('a')).toEqual(before);
      expect(await search('Quantum')).toHaveLength(1);
    });

  it('does not change the title or confirm a field when the DOI conflicts', async () => {
    db.prepare("UPDATE papers SET doi='10.1234/already-used' WHERE id='b'").run();
    const before = getPaper('a');
    expect((await patch({ title: 'Must not save', field: 'physics', doi: 'https://doi.org/10.1234/ALREADY-USED' })).status).toBe(409);
    expect(getPaper('a')).toEqual(before);
  });

  it('does not mark unchanged metadata as updated', async () => {
    const before = getPaper('a');
    expect((await patch({})).status).toBe(200);
    expect((await patch({ title: ' Quantum transport ' })).status).toBe(200);
    expect(getPaper('a')).toEqual(before);
  });
});

describe('library paper and annotation search', () => {
  it.each([['Quantum', 'title'], ['Lovelace', 'authors']])('retains original %s matching with a plain-text snippet', async (query, source) => {
    const rows = await search(query);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'a', searchMatch: { source, highlightId: null, page: null } });
    expect(rows[0].searchMatch.snippet.toLowerCase()).toContain(query.toLowerCase());
    expect(rows[0].searchMatch.snippet).not.toMatch(/[\u0001\u0002]/);
    expect(matchedWords(rows[0].searchMatch)).toEqual([query]);
  });

  it.each([['resonat', 'resonator'], ['measurements resonator', 'resonator measurements']])('maps %s to the real PDF block and literal quote', async (query, quote) => {
    const rows = await search(query);
    expect(rows).toMatchObject([{ id: 'a', searchMatch: {
      source: 'body', snippet: 'Calibrated resonator measurements', highlightId: null, page: 1, blockIdx: 0, quote,
    } }]);
    expect(matchedWords(rows[0].searchMatch)).toEqual(query === 'resonat' ? ['resonator'] : ['resonator', 'measurements']);
  });

  it('does not invent locations for cross-page or no-longer-present FTS matches', async () => {
    db.prepare("INSERT INTO blocks(paper_id,idx,page,text,lines,page_w,page_h) VALUES('a',12,3,?,'[]',100,100)")
      .run(`Additional ${'context '.repeat(800)}temperature observations`);
    refreshFts('a');
    expect((await search('temperature'))[0].searchMatch).toMatchObject({ page: 3, blockIdx: 12, quote: 'temperature' });
    const crossPage = (await search('resonator temperature'))[0].searchMatch;
    expect(crossPage).toMatchObject({ source: 'body', page: null, location: 'unverified' });
    expect(matchedWords(crossPage)).toEqual(['resonator', 'temperature']);
    expect(crossPage).not.toHaveProperty('quote');
    expect(crossPage).not.toHaveProperty('blockIdx');
    db.prepare('DELETE FROM blocks WHERE paper_id=? AND idx=?').run('a', 12);
    expect((await search('temperature'))[0].searchMatch).toMatchObject({ source: 'body', page: null });
  });

  it('does not link adjacent extracted blocks even when on the same page', async () => {
    db.prepare("INSERT INTO blocks(paper_id,idx,page,text,lines,page_w,page_h) VALUES('a',12,1,'temperature observations','[]',100,100)").run();
    refreshFts('a');
    const [{ searchMatch: match }] = await search('measurements temperature');
    expect(match).toMatchObject({ source: 'body', page: null, location: 'unverified' });
    expect(matchedWords(match)).toEqual(['measurements', 'temperature']);
  });

  it('finds title, body and memo terms together without duplicating papers or linking partial locations', async () => {
    const memo = await jsonRequest('/papers/a/highlights', 'POST', {
      type: 'area', color: 'blue', position, note: 'Memo <img src=x onerror=evil()> 검증',
    });
    expect(memo.status).toBe(200);
    const rows = await search('quantum resonat 검증');
    expect(rows.map(({ id }) => id)).toEqual(['a']);
    const [{ searchMatch: match }] = rows;
    expect(match).toMatchObject({ source: 'title', page: null, highlightId: null, location: 'dispersed' });
    expect([match, ...(match.related ?? [])].map((part) => [part.source, matchedWords(part)])).toEqual([
      ['title', ['Quantum']], ['body', ['resonator']], ['note', ['검증']],
    ]);
    expect(match.related?.[1].snippet).toContain('<img src=x onerror=evil()>');
    expect(await search('quantum resonat nonexistent')).toEqual([]);
  });

  it('preserves import state in search results while another job is active', async () => {
    const job = db.prepare('INSERT INTO jobs(id,paper_id,kind,status,progress,message,error,created_at,updated_at) VALUES(?,?,?,?,0,?,?,?,?)');
    job.run('pending', 'a', 'import', 'queued', null, null, '2026-01-03', '2026-01-03');
    const get = async () => (await (await app.request('/api/papers?q=Quantum')).json())[0];
    expect(await get()).toMatchObject({ hasPdf: false, importJob: { status: 'queued' } });
    db.prepare("UPDATE jobs SET status='running', message='PDF 찾는 중' WHERE id='pending'").run();
    expect(await get()).toMatchObject({ hasPdf: false, importJob: { status: 'running', message: 'PDF 찾는 중' } });
    db.prepare("UPDATE jobs SET status='error', error='PDF 다운로드 실패' WHERE id='pending'").run();
    job.run('other-job', 'a', 'translation', 'running', null, null, '2026-01-04', '2026-01-04');
    expect(await get()).toMatchObject({ hasPdf: false, job: { kind: 'translation' }, importJob: { status: 'error', error: 'PDF 다운로드 실패' } });
    db.prepare("DELETE FROM jobs WHERE id='pending'").run();
    expect(await get()).toMatchObject({ hasPdf: false, importJob: null });
  });

  it('supplies comparison preflight text readiness rather than merely checking the block count', async () => {
    db.prepare('UPDATE papers SET pdf_file=? WHERE id=?').run('fixture.pdf', 'a');
    const readiness = async () => (await (await app.request('/api/papers')).json()).find((paper: { id: string }) => paper.id === 'a');
    expect(await readiness()).toMatchObject({ hasPdf: true, status: { comparisonText: true } });
    db.prepare('UPDATE blocks SET is_ref=1 WHERE paper_id=?').run('a');
    expect(await readiness()).toMatchObject({ hasPdf: true, status: { comparisonText: false, blockCount: 1 } });
    db.prepare('UPDATE blocks SET is_ref=0, text=? WHERE paper_id=?').run('1 2 3 4 5 6 7 8 9 0 a', 'a');
    expect(await readiness()).toMatchObject({ hasPdf: true, status: { comparisonText: false } });
  });

  it('immediately reflects note creation, editing, clearing and deletion without refreshing paper FTS', async () => {
    const created = await jsonRequest('/papers/a/highlights', 'POST', { type: 'text', color: 'yellow', position, text: 'Novel phonon boundary', note: '기억할 재현성' });
    expect(created.status).toBe(200);
    const { id } = await created.json() as { id: string };
    const noteResults = await search('재현성');
    expect(noteResults).toMatchObject([{ id: 'a', searchMatch: { source: 'note', snippet: '기억할 재현성', highlightId: id, page: 3 } }]);
    expect(matchedWords(noteResults[0].searchMatch)).toEqual(['재현성']);
    expect((await search('phonon'))[0]).toMatchObject({ searchMatch: { source: 'highlight', highlightId: id, page: 3 } });
    expect((await jsonRequest(`/highlights/${id}`, 'PATCH', { note: '수정한 calibrationmemo' })).status).toBe(200);
    expect(await search('재현성')).toEqual([]);
    expect((await search('calibrationmemo'))[0].searchMatch.snippet).toContain('calibrationmemo');
    await jsonRequest(`/highlights/${id}`, 'PATCH', { note: null });
    expect(await search('calibrationmemo')).toEqual([]);
    expect(await search('phonon')).toHaveLength(1);
    expect((await app.request(`/api/highlights/${id}`, { method: 'DELETE' })).status).toBe(200);
    expect(await search('phonon')).toEqual([]);
  });

  it('reflects sync-created, sync-replaced and sync-deleted highlights immediately', async () => {
    const remote = { type: 'text', color: 'yellow', position: JSON.stringify(position), text: 'remoteoriginal', note: 'firstremotenote' };
    expect(applyRow('a', 'highlight', 'remote', remote, new Map(), new Map())).toBe(true);
    expect((await search('firstremotenote'))[0]).toMatchObject({ id: 'a', searchMatch: { highlightId: 'remote', page: 3 } });
    applyRow('a', 'highlight', 'remote', { ...remote, text: 'replacementtext', note: 'secondremotenote' }, new Map(), new Map());
    expect(await search('firstremotenote')).toEqual([]);
    expect(await search('remoteoriginal')).toEqual([]);
    expect(await search('secondremotenote')).toHaveLength(1);
    deleteRow('a', 'highlight', 'remote');
    expect(await search('secondremotenote')).toEqual([]);
    expect(await search('replacementtext')).toEqual([]);
  });

  it('deduplicates paper and annotation matches and requires every annotation search term', async () => {
    await jsonRequest('/papers/a/highlights', 'POST', { type: 'text', color: 'yellow', position, text: 'Quantum', note: 'phonon firstnote' });
    await jsonRequest('/papers/a/highlights', 'POST', { type: 'area', color: 'blue', position, note: 'Quantum secondnote' });
    expect(await search('Quantum')).toHaveLength(1);
    expect((await search('Quantum phonon'))[0]).toMatchObject({ id: 'a', searchMatch: { source: 'note' } });
    expect(await search('phonon absent')).toEqual([]);
  });

  it('treats wildcard characters literally and does not search chats', async () => {
    await jsonRequest('/papers/a/highlights', 'POST', { type: 'text', color: 'yellow', position, note: '100% certain a_b' });
    await jsonRequest('/papers/b/highlights', 'POST', { type: 'text', color: 'yellow', position, note: '1000 certain acb' });
    expect((await search('100%')).map((row) => row.id)).toEqual(['a']);
    expect((await search('a_b')).map((row) => row.id)).toEqual(['a']);
    db.prepare("INSERT INTO threads(id,paper_id,title,created_at) VALUES('thread','b','chatuniquetext','x')").run();
    db.prepare("INSERT INTO messages(id,thread_id,role,content,created_at) VALUES('message','thread','user','chatuniquetext','x')").run();
    expect(await search('chatuniquetext')).toEqual([]);
  });
});

describe('organization sync round trips', () => {
  it.each(['unread', 'reading', 'read'])('round-trips a starred paper with %s state and applies explicit clearing', (readStatus) => {
    db.prepare('UPDATE papers SET starred=1, read_status=?, last_opened_at=? WHERE id=?').run(readStatus, '2026-03-01', 'a');
    const data = readPaperRows('a', new Map()).get('paper')!.get('_')!;
    expect(data).toMatchObject({ starred: 1, read_status: readStatus });
    applyPaper('copy', data);
    expect(getPaper('copy')).toMatchObject({ starred: 1, read_status: readStatus, last_opened_at: null });
    expect(readPaperRows('copy', new Map()).get('paper')!.get('_')).toEqual(data);
    applyPaper('copy', { ...data, starred: 0, read_status: 'unread' });
    expect(getPaper('copy')).toMatchObject({ starred: 0, read_status: 'unread' });
  });

  it('defaults legacy incoming papers and preserves local flags if an old bundle omits them', () => {
    const data = readPaperRows('a', new Map()).get('paper')!.get('_')!;
    delete data.starred;
    delete data.read_status;
    applyPaper('legacy', data);
    expect(getPaper('legacy')).toMatchObject({ starred: 0, read_status: 'unread' });
    db.prepare("UPDATE papers SET starred=1, read_status='read' WHERE id='a'").run();
    applyPaper('a', data);
    expect(getPaper('a')).toMatchObject({ starred: 1, read_status: 'read' });
    applyPaper('a', { ...data, starred: 'false', read_status: 'invalid' });
    expect(getPaper('a')).toMatchObject({ starred: 1, read_status: 'read' });
  });
});
