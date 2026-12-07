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

/** Omitted means preserve a duplicate's assignment; null explicitly means unfiled. */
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

interface ImportFolderMove {
  title: string;
  from: Pick<FolderRow, 'id' | 'name'> | null;
  to: Pick<FolderRow, 'id' | 'name'> | null;
  undoToken: string;
}

// Undo belongs to this running library session, not synced paper data. Invalidate
// on any intervening assignment, even if a later move returns to the same folder.
db.exec(`
  CREATE TEMP TABLE import_folder_undo (
    paper_id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, previous_folder_id TEXT
  );
  CREATE TEMP TRIGGER invalidate_import_folder_undo_on_move AFTER UPDATE OF folder_id ON main.papers
    WHEN OLD.folder_id IS NOT NEW.folder_id
    BEGIN DELETE FROM import_folder_undo WHERE paper_id=OLD.id; END;
  CREATE TEMP TRIGGER invalidate_import_folder_undo_on_paper_delete AFTER DELETE ON main.papers
    BEGIN DELETE FROM import_folder_undo WHERE paper_id=OLD.id; END;
  CREATE TEMP TRIGGER invalidate_import_folder_undo_on_folder_delete AFTER DELETE ON main.folders
    BEGIN DELETE FROM import_folder_undo WHERE previous_folder_id=OLD.id; END;
`);

export interface ImportedPaperAssignment {
  folderId: string | null;
  move?: ImportFolderMove;
}

export function assignImportedPaper(paperId: string, folderId: string | null | undefined): ImportedPaperAssignment {
  const paper = db.prepare('SELECT title, folder_id FROM papers WHERE id=?').get(paperId) as { title: string; folder_id: string | null };
  if (folderId === undefined || folderId === paper.folder_id) return { folderId: paper.folder_id };
  const to = folderId ? (db.prepare('SELECT id, name FROM folders WHERE id=?').get(folderId) as ImportFolderMove['to'] | undefined) ?? null : null;
  const assignedId = to?.id ?? null;
  if (assignedId === paper.folder_id) return { folderId: assignedId };

  return tx(() => {
    const from = paper.folder_id ? db.prepare('SELECT id, name FROM folders WHERE id=?').get(paper.folder_id) as ImportFolderMove['from'] : null;
    const undoToken = nanoid();
    db.prepare('UPDATE papers SET folder_id=?, updated_at=? WHERE id=?').run(assignedId, now(), paperId);
    db.prepare('INSERT INTO import_folder_undo (paper_id, token, previous_folder_id) VALUES (?,?,?)')
      .run(paperId, undoToken, paper.folder_id);
    return { folderId: assignedId, move: { title: paper.title, from, to, undoToken } };
  });
}

export function undoImportedMoves(tokens: string[]): string[] {
  return tx(() => {
    const lookup = db.prepare('SELECT paper_id, previous_folder_id FROM import_folder_undo WHERE token=?');
    const restore = db.prepare('UPDATE papers SET folder_id=?, updated_at=? WHERE id=?');
    const restored: string[] = [];
    const timestamp = now();
    for (const token of tokens) {
      const receipt = lookup.get(token) as { paper_id: string; previous_folder_id: string | null } | undefined;
      if (!receipt) continue;
      restore.run(receipt.previous_folder_id, timestamp, receipt.paper_id);
      restored.push(receipt.paper_id);
    }
    return restored;
  });
}
