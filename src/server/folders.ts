import { nanoid } from 'nanoid';
import { db, now, tx } from './db';
import { HttpError } from './http-error';

export interface FolderRow {
  id: string;
  name: string;
  name_key: string;
  created_at: string;
  updated_at: string;
}

export function normalizeFolderName(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, '폴더 이름을 입력하세요');
  const name = value.trim();
  if (!name || Array.from(name).length > 80) throw new HttpError(400, '폴더 이름은 공백을 제외하고 1~80자여야 합니다');
  return name;
}

export const folderNameKey = (name: string) => name.trim().toLowerCase();

export function requireFolder(id: string): FolderRow {
  const folder = db.prepare('SELECT * FROM folders WHERE id=?').get(id) as FolderRow | undefined;
  if (!folder) throw new HttpError(404, '폴더를 찾을 수 없습니다');
  return folder;
}

const memberships = db.prepare('SELECT folder_id FROM paper_folders WHERE paper_id=? ORDER BY folder_id');
const addMembership = db.prepare('INSERT INTO paper_folders(paper_id, folder_id) VALUES(?,?) ON CONFLICT DO NOTHING');
const removeMembership = db.prepare('DELETE FROM paper_folders WHERE paper_id=? AND folder_id=?');
const touchPaper = db.prepare('UPDATE papers SET updated_at=? WHERE id=?');

export function folderIdsForPaper(paperId: string): string[] {
  return memberships.all(paperId).map((row) => row.folder_id as string);
}

export function folderIdsByPaper(): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const row of db.prepare('SELECT paper_id, folder_id FROM paper_folders ORDER BY paper_id, folder_id').iterate()) {
    const { paper_id, folder_id } = row as { paper_id: string; folder_id: string };
    const ids = result.get(paper_id);
    if (ids) ids.push(folder_id);
    else result.set(paper_id, [folder_id]);
  }
  return result;
}

/** Apply only the requested pairs inside the caller's transaction. */
export function changePaperFolders(paperId: string, add: readonly string[], remove: readonly string[], timestamp: string): void {
  let changed = false;
  for (const id of remove) if (removeMembership.run(paperId, id).changes) changed = true;
  for (const id of add) if (addMembership.run(paperId, id).changes) changed = true;
  if (changed) touchPaper.run(timestamp, paperId);
}

/** Touch members before the cascading delete removes the relationship. */
export function deleteFolder(id: string): void {
  db.prepare('UPDATE papers SET updated_at=? WHERE id IN (SELECT paper_id FROM paper_folders WHERE folder_id=?)').run(now(), id);
  db.prepare('DELETE FROM folders WHERE id=?').run(id);
}

/** Neither omission nor null removes an existing membership. */
export function folderInput(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, '폴더 ID가 올바르지 않습니다');
  requireFolder(value);
  return value;
}

/** A folder may disappear while import metadata or PDF extraction is awaiting I/O. */
export function survivingFolderId(folderId: string | null | undefined): string | null {
  return folderId && db.prepare('SELECT 1 FROM folders WHERE id=?').get(folderId) ? folderId : null;
}

export interface ImportedPaperAssignment {
  folderIds: string[];
  addition?: { title: string; folder: Pick<FolderRow, 'id' | 'name'>; undoToken: string };
}

// A receipt belongs to this session and this exact membership, not to later re-additions.
db.exec(`
  CREATE TEMP TABLE import_folder_undo (
    paper_id TEXT NOT NULL, folder_id TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
    PRIMARY KEY(paper_id, folder_id)
  );
  CREATE TEMP TRIGGER invalidate_import_folder_undo AFTER DELETE ON main.paper_folders
    BEGIN DELETE FROM import_folder_undo WHERE paper_id=OLD.paper_id AND folder_id=OLD.folder_id; END;
`);

export function assignImportedPaper(paperId: string, folderId: string | null | undefined): ImportedPaperAssignment {
  if (!folderId) return { folderIds: folderIdsForPaper(paperId) };
  return tx(() => {
    const folder = db.prepare('SELECT id, name FROM folders WHERE id=?').get(folderId) as Pick<FolderRow, 'id' | 'name'> | undefined;
    if (!folder || !addMembership.run(paperId, folderId).changes) return { folderIds: folderIdsForPaper(paperId) };

    touchPaper.run(now(), paperId);
    const title = db.prepare('SELECT title FROM papers WHERE id=?').get(paperId)!.title as string;
    const undoToken = nanoid();
    db.prepare('INSERT INTO import_folder_undo(paper_id, folder_id, token) VALUES (?,?,?)').run(paperId, folderId, undoToken);
    return { folderIds: folderIdsForPaper(paperId), addition: { title, folder, undoToken } };
  });
}

export function undoImportedAdditions(tokens: string[]): string[] {
  return tx(() => {
    const lookup = db.prepare('SELECT paper_id, folder_id FROM import_folder_undo WHERE token=?');
    const restored: string[] = [];
    const timestamp = now();
    for (const token of tokens) {
      const receipt = lookup.get(token) as { paper_id: string; folder_id: string } | undefined;
      if (!receipt) continue;
      changePaperFolders(receipt.paper_id, [], [receipt.folder_id], timestamp);
      restored.push(receipt.paper_id);
    }
    return restored;
  });
}
