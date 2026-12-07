import { parsePageHref } from '../../shared/cite';
import { api } from '../api';
import type { PaperDto } from '../types';

type ReadingPaper = Pick<PaperDto, 'id' | 'lastReadPage'>;
type Position = {
  page: number;
  saved: number;
  timer?: ReturnType<typeof setTimeout>;
  saving?: Promise<boolean>;
};

const SAVE_INTERVAL = 450;
// Recent local changes take priority over a library response fetched before their write finished.
const positions = new Map<string, Position>();

export function readingPage(paper: ReadingPaper): number {
  return positions.get(paper.id)?.page ?? paper.lastReadPage ?? 1;
}

/** Only an available explicit page overrides the saved one, including an explicit page 1. */
export function entryReadingPage(hash: string, total: number): number | undefined {
  const page = parsePageHref(hash)?.page;
  return page !== undefined && page >= 1 && page <= total ? page : undefined;
}

function persist(id: string, position: Position): Promise<boolean> {
  const { page } = position;
  return position.saving = api(`/api/papers/${encodeURIComponent(id)}/reading-position`, {
    method: 'PUT', json: { page }, keepalive: true,
  }).then(() => {
    position.saved = page;
    return true;
  }, () => false).finally(() => { position.saving = undefined; });
}

async function flushPosition(id: string, position: Position) {
  clearTimeout(position.timer);
  position.timer = undefined;
  // A preview and a reader can hand off before a write completes. Never let the old write win.
  while (positions.get(id) === position && (position.saving || position.page !== position.saved)) {
    if (!await (position.saving ?? persist(id, position))) return;
  }
}

export function rememberReadingPage(paper: ReadingPaper, page: number) {
  const current = readingPage(paper);
  if (current === page) return;
  let position = positions.get(paper.id);
  if (position) position.page = page;
  else {
    position = { page, saved: current };
    positions.set(paper.id, position);
  }
  const pending = position;
  pending.timer ??= setTimeout(() => { void flushPosition(paper.id, pending); }, SAVE_INTERVAL);
}

export function flushReadingPage(id: string) {
  const position = positions.get(id);
  if (position) void flushPosition(id, position);
}

export function forgetReadingPage(id: string) {
  clearTimeout(positions.get(id)?.timer);
  positions.delete(id);
}

async function flushAllReadingPages() {
  const pending: Promise<void>[] = [];
  for (const [id, position] of positions) {
    if (position.saving || position.page !== position.saved || position.timer !== undefined) {
      pending.push(flushPosition(id, position));
    }
  }
  await Promise.all(pending);
}

declare global {
  interface Window {
    __paperLensFlushReadingPosition?: () => Promise<void>;
  }
}

if (typeof window !== 'undefined') {
  // The native shell drains acknowledged writes before stopping the loopback server.
  window.__paperLensFlushReadingPosition = flushAllReadingPages;
  window.addEventListener('pagehide', () => { void flushAllReadingPages(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flushAllReadingPages();
  });
}
