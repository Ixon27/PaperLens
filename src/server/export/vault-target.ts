import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, writeFileSync, type BigIntStats } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { EXPORT_FILENAME_HINT, validExportFilename, type ExportTarget, type OverwriteConsent } from '../../shared/obsidian-export';
import { HttpError } from '../http-error';

export const PAPERS_FOLDER = ['04_References', 'Papers'];
const INTERNAL_DIRS: Record<string, true> = { '.git': true, '.obsidian': true, '.trash': true };

/** Do not follow links in the folders that PaperLens writes to. */
export function vaultDirectory(vault: string, parts: readonly string[], create = false): string {
  let dir = vault;
  for (const part of parts) {
    dir = join(dir, part);
    if (create) mkdirSync(dir, { recursive: true });
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new HttpError(409, `볼트의 저장 폴더를 사용할 수 없습니다: ${relative(vault, dir)}`);
  }
  return dir;
}

export function* markdownFiles(dir: string, recursive: boolean): IterableIterator<string> {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (recursive && INTERNAL_DIRS[entry.name] !== true) yield* markdownFiles(join(dir, entry.name), true);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      yield join(dir, entry.name);
    }
  }
}

const sameNoteName = (filename: string) => filename.normalize('NFC').toLowerCase();
const revision = (path: string, stat: BigIntStats) => createHash('sha256')
  .update(`${path}\0${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}:${stat.nlink}`)
  .digest('hex');

function targetLocation(vault: string, filename: string): { path: string; status: ExportTarget } {
  if (!validExportFilename(filename)) throw new HttpError(400, EXPORT_FILENAME_HINT);
  const dir = vaultDirectory(vault, PAPERS_FOLDER);
  const stat = lstatSync(join(dir, filename), { bigint: true, throwIfNoEntry: false });
  const path = join(stat ? realpathSync(dir) : dir, filename);
  const wanted = sameNoteName(filename);
  for (const note of markdownFiles(vault, true)) {
    if (note !== path && sameNoteName(basename(note)) === wanted) {
      return { path, status: { kind: 'blocked', filename, message: `볼트에 같은 이름의 노트가 이미 있습니다: ${relative(vault, note)}` } };
    }
  }
  if (!stat) return { path, status: { kind: 'new', filename } };
  if (!stat.isFile() || stat.nlink !== 1n) {
    return { path, status: { kind: 'blocked', filename, message: `이 파일은 덮어쓸 수 없습니다: ${relative(vault, path)}` } };
  }
  return { path, status: { kind: 'exists', filename, revision: revision(path, stat) } };
}

export function inspectExportTarget(vault: string, filename: string): ExportTarget {
  return targetLocation(vault, filename).status;
}

const changedTarget = () => new HttpError(409, '저장 대상이 변경되었습니다. 다시 확인한 뒤 내보내세요.');

/** Validate the chosen name even when the client has an older preview or used to send overwrite: true. */
export function prepareNoteWrite(vault: string, filename: string, consent?: OverwriteConsent): (note: string) => string {
  const { path, status } = targetLocation(vault, filename);
  if (status.kind === 'blocked') throw new HttpError(409, status.message);
  if (status.kind === 'exists') {
    if (!consent) {
      throw new HttpError(409, '이미 있는 노트입니다. 저장 대상을 확인하고 덮어쓰기를 선택하세요.');
    }
    if (consent.filename !== filename || consent.revision !== status.revision) throw changedTarget();
  } else if (consent !== undefined) {
    throw changedTarget();
  }
  return (note) => {
    vaultDirectory(vault, PAPERS_FOLDER, true);
    try {
      if (status.kind === 'new') {
        // A note created after the check must never be truncated.
        writeFileSync(path, note, { encoding: 'utf8', flag: 'wx' });
      } else {
        // Open without truncation. Check the opened file, not just the path previously inspected.
        const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd, { bigint: true });
          if (!stat.isFile() || revision(path, stat) !== status.revision) throw changedTarget();
          ftruncateSync(fd, 0);
          writeFileSync(fd, note, 'utf8');
        } finally {
          closeSync(fd);
        }
      }
    } catch (error) {
      if (['EEXIST', 'ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw changedTarget();
      throw error;
    }
    return path;
  };
}
