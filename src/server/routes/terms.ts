import { resolveField } from '../../shared/fields';
import { Hono } from 'hono';
import { nanoid } from 'nanoid';
import { db, now, type PaperRow } from '../db';
import { fieldGuide } from '../fields';
import { HttpError } from '../http-error';
import { parseJsonLoose } from '../json';
import { resolveModel, runLlm } from '../llm';
import { abstractOrPageOne } from '../pdf/context';
import { fill, loadPrompt } from '../prompts';
import { startKeywords } from '../tasks/keywords';
import { cleanTerm, termDto, termKey, type TermDto, type TermRow } from '../terms';
import { requirePaper } from './papers';

export const terms = new Hono();

const JSON_ONLY = '\n\n(설명 없이 JSON 객체 하나만 출력하라.)';
const CONTEXT_CHARS = 1500;
const CLIENT_CLOSED_REQUEST = 499;

const byKey = (paperId: string, key: string) =>
  db.prepare('SELECT * FROM terms WHERE paper_id=? AND term_key=?').get(paperId, key) as TermRow | undefined;

/** Prefer the exact selected block; typed terms can also match a saved Korean translation. */
function surroundingOf(paperId: string, term: string, page: number | null, block: number | null): string {
  if (block !== null && page !== null) {
    const selected = db.prepare('SELECT text FROM blocks WHERE paper_id=? AND idx=? AND page=? AND kind<>?')
      .get(paperId, block, page, 'aside') as { text: string } | undefined;
    if (selected) return selected.text.slice(0, CONTEXT_CHARS);
  }
  const needle = term.toLowerCase();
  const matches = (text: string) => text.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase().includes(needle);
  const reading = db.prepare(`
    SELECT b.text, t.ko FROM blocks b LEFT JOIN translations t ON t.paper_id=b.paper_id AND t.block_idx=b.idx
    WHERE b.paper_id=? AND b.kind<>'aside' ORDER BY CASE WHEN b.page=? THEN 0 ELSE 1 END, b.idx
  `).iterate(paperId, page) as unknown as Iterable<{ text: string; ko: string | null }>;
  for (const { text, ko } of reading) {
    if (matches(text) || (ko && matches(ko))) return text.slice(0, CONTEXT_CHARS);
  }
  return '';
}

function readTerm(value: unknown) {
  const term = typeof value === 'string' ? cleanTerm(value) : '';
  const key = termKey(term);
  if (!key || term.length > 80) throw new HttpError(400, '용어는 80자 이내로 선택하세요');
  return { term, key };
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

async function explain(paper: PaperRow, term: string, key: string, page: number | null, block: number | null, signal: AbortSignal): Promise<TermDto> {
  const P = loadPrompt('terms');
  const system = fill(P.SYSTEM, {
    title: paper.title,
    abstract: abstractOrPageOne(paper),
    field_guide: fieldGuide(resolveField(paper.field, paper.field_suggested)),
  });
  const prompt = fill(P.PROMPT, { term, surrounding: surroundingOf(paper.id, term, page, block) });
  const requested = resolveModel('quick');
  let by = requested;
  let parsed: { ko: string; definition: string; inPaper: string } | null = null;
  for (const p of [prompt, prompt + JSON_ONLY]) {
    let text: string;
    try {
      const result = await runLlm({ system, prompt: p, profile: 'quick', model: requested, signal });
      signal.throwIfAborted();
      text = result.text;
      by = result.by;
    } catch (e) {
      throw new HttpError(502, e instanceof Error ? e.message : '용어 설명을 만들지 못했습니다');
    }
    try {
      const o = parseJsonLoose<Record<string, unknown>>(text);
      if (str(o.definition)) {
        parsed = { ko: str(o.ko), definition: str(o.definition), inPaper: str(o.inPaper) };
        break;
      }
    } catch {
      // retry once with the JSON-only suffix
    }
  }
  if (!parsed) throw new HttpError(502, '용어 설명을 만들지 못했습니다');
  db.prepare(
    `INSERT INTO terms(id,paper_id,term,term_key,ko,definition,in_paper,page,made_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(paper_id,term_key) DO NOTHING`,
  ).run(nanoid(12), paper.id, term, key, parsed.ko || term, parsed.definition, parsed.inPaper, page, JSON.stringify(by), now());
  return termDto(byKey(paper.id, key)!);
}

/** Identical generations share one CLI call; it stops when the last requester leaves. */
const inFlight = new Map<string, { controller: AbortController; pending: Promise<TermDto>; readers: number }>();

terms.get('/papers/:id/terms', (c) => {
  const p = requirePaper(c.req.param('id'));
  const rows = db
    .prepare("SELECT * FROM terms WHERE paper_id=? ORDER BY CASE source WHEN 'auto' THEN 0 ELSE 1 END, created_at, rowid")
    .all(p.id) as unknown as TermRow[];
  return c.json(rows.map(termDto));
});

/** Local dictionary check; a miss is a normal result, not a request to generate. */
terms.get('/papers/:id/terms/lookup', (c) => {
  const paper = requirePaper(c.req.param('id'));
  const { key } = readTerm(c.req.query('term'));
  const saved = byKey(paper.id, key);
  c.header('Cache-Control', 'no-store');
  return c.json(saved ? termDto(saved) : null);
});

/** (Re)generate the paper's core terms for the 키워드 사전; returns the job id. */
terms.post('/papers/:id/keywords', (c) => c.json({ jobId: startKeywords(requirePaper(c.req.param('id')).id) }));

terms.post('/papers/:id/terms', async (c) => {
  const paper = requirePaper(c.req.param('id'));
  const body = await c.req.json<{ term?: unknown; page?: unknown; block?: unknown }>().catch(() => null);
  const { term, key } = readTerm(body?.term);
  const page = typeof body?.page === 'number' && Number.isSafeInteger(body.page) && body.page > 0 ? body.page : null;
  const block = typeof body?.block === 'number' && Number.isSafeInteger(body.block) && body.block >= 0 ? body.block : null;
  const saved = byKey(paper.id, key);
  if (saved) return c.json(termDto(saved));

  const signal = c.req.raw.signal;
  if (signal.aborted) return new Response(null, { status: CLIENT_CLOSED_REQUEST });
  const flight = `${paper.id}:${key}`;
  let generation = inFlight.get(flight);
  if (!generation) {
    const controller = new AbortController();
    const pending = explain(paper, term, key, page, block, controller.signal).finally(() => {
      if (inFlight.get(flight)?.controller === controller) inFlight.delete(flight);
    });
    generation = { controller, pending, readers: 0 };
    inFlight.set(flight, generation);
  }
  const active = generation;
  active.readers++;
  const release = () => {
    if (--active.readers === 0 && inFlight.get(flight) === active) {
      inFlight.delete(flight);
      active.controller.abort();
    }
  };
  signal.addEventListener('abort', release, { once: true });
  try {
    const entry = await active.pending;
    if (!signal.aborted) return c.json(entry);
  } catch (e) {
    if (!signal.aborted) throw e;
  } finally {
    if (!signal.aborted) {
      signal.removeEventListener('abort', release);
      release();
    }
  }
  return new Response(null, { status: CLIENT_CLOSED_REQUEST });
});

terms.delete('/terms/:tid', (c) => {
  const r = db.prepare('DELETE FROM terms WHERE id=?').run(c.req.param('tid'));
  if (!r.changes) throw new HttpError(404, '용어를 찾을 수 없습니다');
  return c.json({ ok: true });
});
