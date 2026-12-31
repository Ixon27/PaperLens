import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { isFieldId, type FieldId } from '../../shared/fields';
import { hasComparisonBodyText } from '../../shared/comparison';
import type { FieldSuggestion } from '../../shared/field-suggestion';
import { PATHS } from '../config';
import { db, getArtifact, getPaper, isTranslatable, madeByOf, now, parseAuthors, refreshFts, tx, type BlockRow, type PaperRow } from '../db';
import { latestJobs, snapshotOf, type JobRow } from '../jobs';
import * as openalex from '../services/openalex';
import { HttpError } from '../http-error';
import { orderSections } from '../tasks/analysis';
import { attachPdf, ensureCurrentLayout, importFromInput, importUpload, normalizeDoi, paperIdByDoi, retryPaperPdf } from '../tasks/import';
import { ensureTranslationSentences } from '../tasks/translation-alignment';
import { deletePaper } from '../tasks/delete-paper';
import { suggestField } from '../tasks/suggest-field';
import type { EngineId, MadeBy } from '../../shared/models';
import { searchPapers } from '../paper-search';
import { changePaperFolders, folderIdsByPaper, folderIdsForPaper, folderInput, requireFolder, survivingFolderId, undoImportedAdditions } from '../folders';
import { analysisSaveStatus } from '../analysis-persistence';

export const papers = new Hono();

function fieldInput(v: unknown): FieldId | null {
  if (v === undefined || v === null || v === '' || v === 'auto') return null;
  if (isFieldId(v)) return v;
  throw new HttpError(400, '알 수 없는 분야입니다');
}

const fieldSuggestions = new Map<string, { engine: EngineId; result: Promise<FieldSuggestion> }>();

export function paperStatus(paperId: string, jobs: readonly JobRow[]) {
  const blocks = db.prepare('SELECT is_ref, text, kind FROM blocks WHERE paper_id=?').all(paperId) as Pick<BlockRow, 'is_ref' | 'text' | 'kind'>[];
  const done = (db.prepare('SELECT COUNT(*) AS n FROM translations WHERE paper_id=?').get(paperId) as { n: number }).n;
  const kinds = new Set(
    (db.prepare('SELECT kind FROM artifacts WHERE paper_id=?').all(paperId) as { kind: string }[]).map((r) => r.kind),
  );
  return {
    analysis: kinds.has('analysis'),
    analysisState: analysisSaveStatus(paperId),
    analysisRunning: jobs.some((job) => job.kind === 'analysis' && (job.status === 'queued' || job.status === 'running')),
    mindmap: kinds.has('mindmap'),
    translation: { done, total: blocks.filter(isTranslatable).length },
    blockCount: blocks.length,
    comparisonText: blocks.some((block) => !block.is_ref && hasComparisonBodyText(block.text)),
  };
}

const jobDto = (j: JobRow | undefined | null) =>
  j ? { id: j.id, kind: j.kind, status: j.status, progress: j.progress, message: j.message, error: j.error } : null;

function paperDto(p: PaperRow, folderIds: string[] = folderIdsForPaper(p.id)) {
  const jobs = latestJobs(p.id);
  const running = jobs.find((j) => j.status === 'running' || j.status === 'queued');
  const importJob = jobs.find((j) => j.kind === 'import');
  return {
    id: p.id,
    title: p.title,
    authors: parseAuthors(p),
    year: p.year,
    journal: p.journal,
    volume: p.volume,
    issue: p.issue,
    pages: p.pages,
    doi: p.doi,
    arxivId: p.arxiv_id,
    openalexId: p.openalex_id,
    hasPdf: Boolean(p.pdf_file),
    pageCount: p.page_count,
    field: isFieldId(p.field) ? p.field : null,
    fieldSuggested: isFieldId(p.field_suggested) ? p.field_suggested : null,
    createdAt: p.created_at,
    lastOpenedAt: p.last_opened_at,
    lastReadPage: p.last_read_page,
    starred: p.starred === 1,
    readStatus: p.read_status,
    folderIds,
    status: paperStatus(p.id, jobs),
    // Running job first; otherwise the latest import job so its final message (e.g. "no OA PDF") stays visible.
    job: jobDto(running ?? (importJob && !p.pdf_file ? importJob : null)),
    importJob: jobDto(importJob),
  };
}

papers.get('/papers', (c) => {
  const q = c.req.query('q')?.trim();
  const folders = folderIdsByPaper();
  if (q) return c.json(searchPapers(db, q).map(({ paper, match }) => ({ ...paperDto(paper, folders.get(paper.id) ?? []), searchMatch: match })));
  const rows = db.prepare('SELECT * FROM papers ORDER BY last_opened_at DESC NULLS LAST, created_at DESC, id').all() as unknown as PaperRow[];
  return c.json(rows.map((paper) => paperDto(paper, folders.get(paper.id) ?? [])));
});

papers.post('/papers/import', async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => { throw new HttpError(400, '올바른 JSON 가져오기 요청을 보내세요'); });
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.input !== 'string' || !body.input.trim()) {
    throw new HttpError(400, 'DOI, arXiv 또는 OpenAlex 링크가 아닙니다');
  }
  return c.json(await importFromInput(body.input, fieldInput(body.field), folderInput(body.folderId)));
});

papers.post('/papers/import/undo-additions', async (c) => {
  const body = await c.req.json<{ tokens?: unknown }>().catch(() => { throw new HttpError(400, '올바른 JSON 실행 취소 요청을 보내세요'); });
  const tokens = body?.tokens;
  if (!Array.isArray(tokens) || !tokens.length || tokens.some((token) => typeof token !== 'string' || !token.trim()) ||
      new Set(tokens).size !== tokens.length) {
    throw new HttpError(400, '실행 취소할 폴더 추가를 지정하세요');
  }
  return c.json({ restored: undoImportedAdditions(tokens) });
});

papers.post('/papers/:id/pdf/fetch', (c) => c.json(retryPaperPdf(c.req.param('id'))));

papers.post('/papers/upload', async (c) => {
  const body = await c.req.parseBody({ all: true });
  const raw = body['file'];
  const files = (Array.isArray(raw) ? raw : [raw]).filter((f): f is File => f instanceof File);
  if (!files.length) throw new HttpError(400, 'PDF 파일이 없습니다');
  const field = fieldInput(body['field']);
  const folderId = folderInput(body['folderId'] === '' ? null : body['folderId']);
  const results = [];
  for (const f of files) {
    try {
      results.push(await importUpload(f.name, Buffer.from(await f.arrayBuffer()), field, survivingFolderId(folderId)));
    } catch (e) {
      const retryable = e instanceof HttpError ? e.status >= 500
        : !(e instanceof Error && ['InvalidPDFException', 'PasswordException', 'FormatError'].includes(e.name));
      results.push({ name: f.name, error: e instanceof Error ? e.message : String(e), retryable });
    }
  }
  return c.json(results);
});

function requirePaper(id: string): PaperRow {
  const p = getPaper(id);
  if (!p) throw new HttpError(404, '논문을 찾을 수 없습니다');
  return p;
}

function validIds(value: unknown, seen = new Set<string>()): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const id of value) {
    if (typeof id !== 'string' || !id || /\s/.test(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

papers.put('/papers/folder', async (c) => {
  const { paperIds, add, remove } = await c.req.json<Record<string, unknown>>().catch(() => null) ?? {};
  const folderIds = new Set<string>();
  if (!validIds(paperIds) || !paperIds.length || !validIds(add, folderIds) || !validIds(remove, folderIds) || !folderIds.size) {
    throw new HttpError(400, '논문과 추가·제거할 폴더를 확인하세요');
  }
  const updated = tx(() => {
    const papers = paperIds.map(requirePaper);
    for (const id of folderIds) requireFolder(id);
    const timestamp = now();
    for (const id of paperIds) changePaperFolders(id, add, remove, timestamp);
    return papers.map((paper) => paperDto(paper));
  });
  return c.json(updated);
});

papers.put('/papers/:id/reading-position', async (c) => {
  const body = await c.req.json<{ page?: unknown }>().catch(() => { throw new HttpError(400, '올바른 쪽 번호를 보내세요'); });
  const page = body?.page;
  const paper = requirePaper(c.req.param('id'));
  if (!paper.pdf_file || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 ||
      (paper.page_count !== null && page > paper.page_count)) {
    throw new HttpError(400, 'PDF에 있는 쪽 번호를 지정하세요');
  }
  if (page !== paper.last_read_page) {
    db.prepare('UPDATE papers SET last_read_page=? WHERE id=?').run(page, paper.id);
  }
  return c.json({ page });
});

papers.get('/papers/:id', (c) => {
  const p = requirePaper(c.req.param('id'));
  return c.json({ ...paperDto(p), abstract: p.abstract });
});

papers.post('/papers/:id/reading-session', (c) => {
  const p = requirePaper(c.req.param('id'));
  p.last_opened_at = now();
  db.prepare('UPDATE papers SET last_opened_at=? WHERE id=?').run(p.last_opened_at, p.id);
  return c.json({ ...paperDto(p), abstract: p.abstract });
});

papers.put('/papers/:id/field', async (c) => {
  const paper = requirePaper(c.req.param('id'));
  const { field } = await c.req.json<{ field?: unknown }>();
  if (!isFieldId(field)) throw new HttpError(400, '분야를 고르세요');
  db.prepare('UPDATE papers SET field=?, updated_at=? WHERE id=?').run(field, now(), paper.id);
  const updated = getPaper(paper.id)!;
  return c.json({ ...paperDto(updated), abstract: updated.abstract });
});

papers.post('/papers/:id/field/suggest', async (c) => {
  const body = await c.req.json<{ engine?: unknown }>().catch(() => null);
  const engine = body?.engine;
  if (engine !== 'claude' && engine !== 'codex') throw new HttpError(400, '분야 추천에 사용할 AI 서비스를 지정하세요');
  const paper = requirePaper(c.req.param('id'));
  if (isFieldId(paper.field_suggested)) {
    return c.json({ status: 'suggested', suggested: paper.field_suggested, engine: null } satisfies FieldSuggestion);
  }
  let pending = fieldSuggestions.get(paper.id);
  if (pending && pending.engine !== engine) throw new HttpError(409, '이미 이 논문의 분야를 추천하는 중입니다. 요청이 끝난 뒤 다시 시도하세요');
  if (!pending) {
    pending = { engine, result: suggestField(paper, engine).finally(() => fieldSuggestions.delete(paper.id)) };
    fieldSuggestions.set(paper.id, pending);
  }
  try {
    return c.json(await pending.result);
  } catch (e) {
    throw new HttpError(502, e instanceof Error ? e.message : String(e));
  }
});

papers.patch('/papers/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json<{
    title?: string;
    authors?: { family: string; given?: string }[];
    year?: number | null;
    field?: unknown;
    journal?: string | null;
    volume?: string | null;
    issue?: string | null;
    pages?: string | null;
    doi?: string | null;
    starred?: unknown;
    readStatus?: unknown;
  }>().catch(() => { throw new HttpError(400, '올바른 JSON 변경 내용을 보내세요'); });
  let current = requirePaper(id);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '논문 변경 내용은 객체여야 합니다');
  if (body.starred !== undefined && typeof body.starred !== 'boolean') throw new HttpError(400, 'starred는 true 또는 false여야 합니다');
  if (body.readStatus !== undefined && body.readStatus !== 'unread' && body.readStatus !== 'reading' && body.readStatus !== 'read') {
    throw new HttpError(400, 'readStatus는 unread, reading 또는 read여야 합니다');
  }
  if (body.field !== undefined && !isFieldId(body.field)) throw new HttpError(400, '분야를 고르세요');
  if (body.year !== undefined && body.year !== null && (!Number.isInteger(body.year) || body.year < 1 || body.year > 9999)) {
    throw new HttpError(400, '연도는 1~9999의 정수 또는 빈 값이어야 합니다');
  }
  if (body.title !== undefined && (typeof body.title !== 'string' || !body.title.trim())) {
    throw new HttpError(400, '제목을 입력하세요');
  }
  const textFields = ['journal', 'volume', 'issue', 'pages', 'doi'] as const;
  for (const key of textFields) {
    if (body[key] !== undefined && body[key] !== null && typeof body[key] !== 'string') {
      throw new HttpError(400, `${key}는 문자열 또는 빈 값이어야 합니다`);
    }
  }
  if (body.authors !== undefined && (!Array.isArray(body.authors) || body.authors.some((a) =>
    !a || typeof a.family !== 'string' || (a.given !== undefined && typeof a.given !== 'string')))) {
    throw new HttpError(400, '올바른 저자 목록을 보내세요');
  }
  const doi = body.doi === undefined ? undefined
    : normalizeDoi(body.doi?.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '') ?? '') || null;
  let related: openalex.WorkSummary | undefined;
  if (doi && doi !== current.doi) {
    const checkDoi = () => {
      const other = paperIdByDoi(doi);
      if (other && other !== id) throw new HttpError(409, '다른 논문이 이미 이 DOI를 씁니다');
    };
    checkDoi();
    if (!current.openalex_id) {
      const work = await openalex.getByDoi(doi).catch(() => null);
      // Recheck after the lookup so concurrent edits are not overwritten.
      current = requirePaper(id);
      checkDoi();
      if (work) related = openalex.toSummary(work);
    }
  }
  const columns: string[] = [];
  const values: (string | number | null)[] = [];
  const add = (column: keyof PaperRow, value: string | number | null | undefined) => {
    if (value === undefined || value === current[column]) return;
    columns.push(`${column}=?`);
    values.push(value);
  };
  add('title', body.title?.trim());
  if (body.authors !== undefined) {
    add('authors', JSON.stringify(body.authors.filter((a) => a.family.trim())
      .map((a) => ({ family: a.family.trim(), given: a.given?.trim() || undefined }))));
  }
  const refreshSearch = columns.length > 0;
  add('year', body.year);
  add('field', isFieldId(body.field) ? body.field : undefined);
  add('starred', body.starred === undefined ? undefined : body.starred ? 1 : 0);
  add('read_status', body.readStatus);
  for (const key of ['journal', 'volume', 'issue', 'pages'] as const) {
    const value = body[key];
    add(key, typeof value === 'string' && !value.trim() ? null : value);
  }
  add('doi', doi);
  if (related && doi !== current.doi && !current.openalex_id) {
    add('openalex_id', related.openalexId);
    add('pmid', related.pmid);
    add('pmcid', related.pmcid);
  }
  if (!columns.length) return c.json({ ...paperDto(current), abstract: current.abstract });

  tx(() => {
    db.prepare(`UPDATE papers SET ${columns.join(', ')}, updated_at=? WHERE id=?`).run(...values, now(), id);
    if (refreshSearch) refreshFts(id);
  });
  const updated = requirePaper(id);
  return c.json({ ...paperDto(updated), abstract: updated.abstract });
});

papers.delete('/papers/:id', (c) => {
  deletePaper(requirePaper(c.req.param('id')));
  return c.json({ ok: true });
});

papers.get('/papers/:id/pdf', (c) => {
  const p = requirePaper(c.req.param('id'));
  const file = p.pdf_file ? join(PATHS.pdfs, p.pdf_file) : null;
  if (!file || !existsSync(file)) throw new HttpError(404, 'PDF가 없습니다');
  return c.body(readFileSync(file), 200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-cache' });
});

papers.post('/papers/:id/pdf', async (c) => {
  const p = requirePaper(c.req.param('id'));
  const body = await c.req.parseBody();
  const f = body['file'];
  if (!(f instanceof File)) throw new HttpError(400, 'PDF 파일이 없습니다');
  return c.json({ jobId: attachPdf(p.id, Buffer.from(await f.arrayBuffer())) });
});

papers.get('/papers/:id/blocks', async (c) => {
  const p = requirePaper(c.req.param('id'));
  // Upgrade reading metadata without discarding existing translations.
  await ensureCurrentLayout(p.id);
  ensureTranslationSentences(p.id);
  const rows = db
    .prepare(
      `SELECT b.*, t.ko, t.sentences AS ko_sentences, t.made_by AS ko_by FROM blocks b
       LEFT JOIN translations t ON t.paper_id=b.paper_id AND t.block_idx=b.idx
       WHERE b.paper_id=? ORDER BY b.idx`,
    )
    .all(p.id) as unknown as (BlockRow & { ko: string | null; ko_sentences: string | null; ko_by: string | null })[];
  return c.json(
    rows.map((b) => ({
      idx: b.idx,
      page: b.page,
      text: b.text,
      lines: JSON.parse(b.lines) as number[][],
      pageW: b.page_w,
      pageH: b.page_h,
      isRef: Boolean(b.is_ref),
      kind: b.kind,
      translatable: isTranslatable(b),
      spans: JSON.parse(b.spans) as number[][],
      ko: b.ko,
      koSentences: b.ko_sentences
        ? (JSON.parse(b.ko_sentences) as [number, number, string][]).map(([start, end, ko]) => ({ start, end, ko }))
        : null,
      by: b.ko_by ? (JSON.parse(b.ko_by) as MadeBy) : null,
    })),
  );
});

papers.get('/papers/:id/jobs', (c) => {
  const p = requirePaper(c.req.param('id'));
  return c.json(latestJobs(p.id).map((j) => snapshotOf(j)));
});

papers.get('/papers/:id/artifacts/:kind', (c) => {
  const p = requirePaper(c.req.param('id'));
  const kind = c.req.param('kind');
  const a = getArtifact(p.id, kind);
  if (!a) throw new HttpError(404, '아직 없습니다');
  // Analyses made before a section rename read under the current names.
  const content = kind === 'analysis' ? orderSections([a.content]) : a.content;
  return c.json({ content, meta: JSON.parse(a.meta) as unknown, by: madeByOf(a), updatedAt: a.updated_at });
});

export { requirePaper };
