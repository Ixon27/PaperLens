import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { PaperSearchMatch, SearchExcerpt } from '../shared/paper-search';
import type { PaperRow } from './db';

type Annotation = { id: string; text: string | null; note: string | null; position: string | null };
interface SearchRow extends PaperRow {
  fts_title: string | null;
  fts_authors: string | null;
  fts_body: string | null;
  annotations: string | null;
}

type Range = SearchExcerpt['ranges'][number] & { terms: number[] };
type Evidence = { source: SearchExcerpt['source']; text: string; ranges: Range[]; covered: Set<number> };
const TOKEN = /[\p{L}\p{N}\p{Co}]/u;
const tokens = (value: string) => value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}\p{Co}]+/gu) ?? [];

function evidence(source: Evidence['source'], text: string, ranges: Range[]): Evidence {
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const covered = new Set<number>();
  for (const range of ranges) for (const term of range.terms) covered.add(term);
  return { source, text, ranges, covered };
}

function ftsEvidence(source: Evidence['source'], marked: string, startMark: string, endMark: string, required: string[][]) {
  const ranges: Range[] = [];
  let text = '';
  let read = 0;
  for (let start = marked.indexOf(startMark); start !== -1; start = marked.indexOf(startMark, read)) {
    const end = marked.indexOf(endMark, start + startMark.length);
    const span = marked.slice(start + startMark.length, end);
    text += marked.slice(read, start);
    const words = tokens(span);
    const terms: number[] = [];
    required.forEach((term, index) => {
      if (term.length && words.some((_, offset) => offset + term.length <= words.length &&
          term.every((word, i) => i === term.length - 1 ? words[offset + i].startsWith(word) : words[offset + i] === word))) terms.push(index);
    });
    ranges.push({ start: text.length, end: text.length + span.length, terms });
    text += span;
    read = end + endMark.length;
  }
  return evidence(source, text + marked.slice(read), ranges);
}

function annotationEvidence(source: 'note' | 'highlight', text: string, patterns: RegExp[]) {
  const ranges: Range[] = [];
  patterns.forEach((pattern, index) => {
    for (const hit of text.matchAll(pattern)) ranges.push({ start: hit.index, end: hit.index + hit[0].length, terms: [index] });
  });
  return evidence(source, text, ranges);
}

function excerpt({ source, text, ranges }: Evidence): SearchExcerpt {
  let snippet = '';
  let end = 0;
  const marked: SearchExcerpt['ranges'] = [];
  const covered = new Set<number>();
  for (let i = 0, windows = 0; i < ranges.length && windows < 3;) {
    const first = ranges[i++];
    if (first.start < end || first.terms.every((term) => covered.has(term))) continue;
    windows++;
    const start = Math.max(end, first.start - 50);
    if (start > end) snippet += snippet ? ' … ' : '…';
    end = Math.min(text.length, Math.max(first.end, start + 220));
    const offset = snippet.length - start;
    snippet += text.slice(start, end);
    const firstRange = marked.length;
    const mark = (range: Range) => {
      range.terms.forEach((term) => covered.add(term));
      const start = range.start + offset;
      const stop = Math.min(range.end, end) + offset;
      const previous = marked.length > firstRange ? marked.at(-1) : undefined;
      if (previous && previous.end >= start) previous.end = Math.max(previous.end, stop);
      else marked.push({ start, end: stop });
    };
    mark(first);
    while (i < ranges.length && ranges[i].start < end) mark(ranges[i++]);
  }
  if (end < text.length) snippet += '…';
  return { source, snippet, ranges: marked };
}

/** Verify an actual block, not a phrase made by joining several PDF blocks in the FTS index. */
function bodyLocation(database: DatabaseSync, paperId: string, body: Evidence, termCount: number) {
  if (body.covered.size !== termCount) return null;
  const { text, ranges } = body;
  const counts = new Map<number, number>();
  let left = 0;
  let lookup: StatementSync | undefined;
  for (let index = 0; index < ranges.length; index++) {
    const right = ranges[index];
    for (const term of right.terms) counts.set(term, (counts.get(term) ?? 0) + 1);
    while (left <= index && (counts.size === termCount || right.end - ranges[left].start > 600)) {
      const first = ranges[left++];
      for (const term of first.terms) {
        const count = counts.get(term)!;
        if (count === 1) counts.delete(term);
        else counts.set(term, count - 1);
      }
      if (right.end - first.start > 600 || !first.terms.length || !right.terms.length) continue;
      const quote = text.slice(first.start, right.end);
      lookup ??= database.prepare('SELECT idx, page, text FROM blocks WHERE paper_id=? AND page > 0 AND instr(text,?) > 0 ORDER BY idx');
      for (const block of lookup.iterate(paperId, quote) as Iterable<{ idx: number; page: number; text: string }>) {
        for (let start = block.text.indexOf(quote); start !== -1; start = block.text.indexOf(quote, start + 1)) {
          const end = start + quote.length;
          const before = Array.from(block.text.slice(Math.max(0, start - 2), start)).at(-1) ?? '';
          if (TOKEN.test(before) || /^[\p{L}\p{N}\p{Co}]/u.test(block.text.slice(end, end + 2))) continue;
          const passage = ranges.slice(left - 1, index + 1).map((range) => ({
            ...range, start: range.start - first.start + start, end: range.end - first.start + start,
          }));
          return {
            ...excerpt({ ...body, text: block.text, ranges: passage }),
            page: block.page, blockIdx: block.idx,
            ...(block.text.indexOf(quote) === start ? { quote } : {}),
          };
        }
      }
    }
  }
  return null;
}

function pageOf(position: string | null): number | null {
  if (!position) return null;
  try {
    const value = JSON.parse(position) as { boundingRect?: { pageNumber?: unknown } } | null;
    const page = value?.boundingRect?.pageNumber;
    return typeof page === 'number' && Number.isInteger(page) && page > 0 ? page : null;
  } catch {
    return null;
  }
}

/** Match all terms at paper level. Only emit a location when one real target proves the query. */
export function searchPapers(database: DatabaseSync, query: string): { paper: PaperRow; match: PaperSearchMatch }[] {
  const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))];
  if (!terms.length) return [];
  const required = terms.map(tokens);
  const phrases = terms.map((term) => `"${term.replace(/"/g, '""')}"*`);
  const annotationWhere = terms.map(() => "(COALESCE(text, '') || ' ' || COALESCE(note, '')) LIKE ? ESCAPE '\\'").join(' OR ');
  const likePatterns = terms.map((term) => `%${term.replace(/[\\%_]/g, '\\$&')}%`);
  const literalPatterns = terms.map((term) => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`), 'g'));
  // PDF or note text can itself contain control characters: use per-query markers which cannot
  // be confused with the text, and send only plain text and offsets to the client.
  const marker = randomUUID();
  const start = `${marker}+`;
  const end = `${marker}-`;
  const rows = database.prepare(`
    WITH annotation_matches AS MATERIALIZED (
      SELECT paper_id, json_group_array(json_object('id', id, 'text', text, 'note', note, 'position', position)
        ORDER BY updated_at DESC, id) AS annotations
      FROM highlights WHERE ${annotationWhere}
      GROUP BY paper_id
    ), candidate_ids AS (
      SELECT paper_id FROM papers_fts WHERE papers_fts MATCH ?
      UNION SELECT paper_id FROM annotation_matches
    ), original_matches AS MATERIALIZED (
      SELECT paper_id,
        highlight(papers_fts, 1, ?, ?) AS fts_title,
        highlight(papers_fts, 2, ?, ?) AS fts_authors,
        highlight(papers_fts, 3, ?, ?) AS fts_body
      FROM papers_fts WHERE papers_fts MATCH ? AND paper_id IN (SELECT paper_id FROM candidate_ids)
    )
    SELECT p.*, f.fts_title, f.fts_authors, f.fts_body, h.annotations
    FROM papers p
    LEFT JOIN original_matches f ON f.paper_id=p.id
    LEFT JOIN annotation_matches h ON h.paper_id=p.id
    WHERE f.paper_id IS NOT NULL OR h.paper_id IS NOT NULL
    ORDER BY p.last_opened_at DESC NULLS LAST, p.created_at DESC, p.id
  `).iterate(...likePatterns, phrases.join(' AND '), start, end, start, end, start, end, phrases.join(' OR ')) as Iterable<SearchRow>;

  const results: { paper: PaperRow; match: PaperSearchMatch }[] = [];
  for (const { fts_title, fts_authors, fts_body, annotations: storedAnnotations, ...paper } of rows) {
    const annotations: Annotation[] = storedAnnotations ? JSON.parse(storedAnnotations) : [];
    const annotationHits: Evidence[] = [];
    let located: PaperSearchMatch | undefined;
    for (const annotation of annotations) {
      const hits = [
        annotationEvidence('note', annotation.note ?? '', literalPatterns),
        annotationEvidence('highlight', annotation.text ?? '', literalPatterns),
      ].filter((item) => item.covered.size);
      if (!hits.length) continue;
      if (new Set(hits.flatMap((hit) => [...hit.covered])).size === terms.length) {
        const [first, ...related] = hits.map(excerpt);
        const page = pageOf(annotation.position);
        located = page ? { ...first, related, highlightId: annotation.id, page }
          : { ...first, related, highlightId: null, page: null, location: 'unverified' };
        break;
      }
      annotationHits.push(...hits);
    }
    if (located) {
      results.push({ paper, match: located });
      continue;
    }
    const original = [
      ftsEvidence('title', fts_title ?? '', start, end, required),
      ftsEvidence('authors', fts_authors ?? '', start, end, required),
      ftsEvidence('body', fts_body ?? '', start, end, required),
    ];
    const [title, authors, body] = original;
    const metadata = [title, authors].find((hit) => hit.covered.size === terms.length);
    const block = metadata ? null : bodyLocation(database, paper.id, body, terms.length);
    const primary = metadata ? { ...excerpt(metadata), page: null } : block;
    if (primary) {
      results.push({ paper, match: { ...primary, highlightId: null } });
      continue;
    }
    const covered = new Set<number>();
    const excerpts: SearchExcerpt[] = [];
    for (const item of [...original, ...annotationHits]) {
      if (![...item.covered].some((term) => !covered.has(term))) continue;
      item.covered.forEach((term) => covered.add(term));
      excerpts.push(excerpt(item));
    }
    if (covered.size !== terms.length) continue;
    const [first, ...related] = excerpts;
    results.push({ paper, match: { ...first, related, location: related.length ? 'dispersed' : 'unverified', highlightId: null, page: null } });
  }
  return results;
}
