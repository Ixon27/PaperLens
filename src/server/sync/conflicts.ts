import type { SyncConflictContent, SyncConflictPage, SyncConflictSummary } from '../../shared/sync-conflicts';
import { db } from '../db';
import { HttpError } from '../http-error';

const PAGE_SIZE = 10;
const CHUNK_SIZE = 32_768;

type SummaryRow = Omit<SyncConflictSummary, 'hasContent'> & { hasContent: number };

export function conflictPage(before: number | null): SyncConflictPage {
  const rows = db.prepare(`
    SELECT c.id, NULLIF(substr(c.paper_id, 1, 160), '') AS paperId,
      substr(coalesce(p.title, CASE WHEN c.paper_id <> '' THEN (
        SELECT CASE WHEN json_valid(prior.data) THEN coalesce(
          json_extract(prior.data, '$.title'), json_extract(prior.data, '$.paper._.title')
        ) END
        FROM sync_conflicts prior WHERE prior.paper_id = c.paper_id AND prior.entity = 'paper'
        ORDER BY prior.id DESC LIMIT 1
      ) END), 1, 300) AS paperTitle,
      substr(c.entity, 1, 80) AS entity, substr(c.key, 1, 160) AS key,
      substr(CASE WHEN c.entity IN ('folder', 'thread', 'term', 'message', 'highlight', 'folder_assignment') AND json_valid(c.data) THEN
        CASE c.entity
          WHEN 'folder' THEN json_extract(c.data, '$.name')
          WHEN 'thread' THEN json_extract(c.data, '$.title')
          WHEN 'term' THEN json_extract(c.data, '$.term')
          WHEN 'message' THEN (SELECT title FROM threads WHERE id = json_extract(c.data, '$.thread_id'))
          WHEN 'highlight' THEN coalesce(nullif(json_extract(c.data, '$.text'), ''), json_extract(c.data, '$.note'))
          WHEN 'folder_assignment' THEN CASE WHEN json_type(c.data, '$.folder_ids') = 'array' THEN (
            SELECT group_concat(f.name, '; ' ORDER BY member.key)
            FROM json_each(c.data, '$.folder_ids') member JOIN folders f ON f.id = member.value
          ) ELSE (SELECT name FROM folders WHERE id = json_extract(c.data, '$.folder_id')) END
        END
      END, 1, 100) AS itemName,
      c.at, c.data IS NOT NULL AS hasContent
    FROM sync_conflicts c LEFT JOIN papers p ON p.id = c.paper_id
    WHERE c.id <= ? ORDER BY c.id DESC LIMIT ?
  `).all(before === null ? Number.MAX_SAFE_INTEGER : before - 1, PAGE_SIZE + 1) as unknown as SummaryRow[];
  const hasMore = rows.length > PAGE_SIZE;
  if (hasMore) rows.pop();
  return {
    items: rows.map(({ hasContent, ...row }) => ({ ...row, hasContent: hasContent === 1 })),
    nextBefore: hasMore ? rows.at(-1)!.id : null,
  };
}

export function conflictContent(id: number, offset: number): SyncConflictContent {
  // The lookahead is a separate code point so a chunk never splits a surrogate pair in JS.
  const row = db.prepare(`SELECT substr(data, ?, ?) AS text, substr(data, ?, 1) <> '' AS hasMore
    FROM sync_conflicts WHERE id = ?`).get(offset + 1, CHUNK_SIZE, offset + CHUNK_SIZE + 1, id);
  if (!row) throw new HttpError(404, '이 기기에 보관된 기록을 찾을 수 없습니다');
  return { text: row.text as string | null, nextOffset: row.hasMore === 1 ? offset + CHUNK_SIZE : null };
}
