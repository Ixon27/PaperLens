import type { NavigateOptions } from 'wouter';

interface Entry { url: URL; index: number }
type RouteChange = { href: string; options: NavigateOptions };
const INDEX = 'paperLensHistoryIndex';

function paperId(pathname: string) {
  return /^\/paper\/([^/]+)\/?$/.exec(pathname)?.[1];
}

export interface PaperHistory {
  start(): void;
  subscribe(listener: () => void): () => void;
  pathname(): string;
  search(): string;
  navigate(href: string, options?: NavigateOptions): void;
  pop(): boolean;
  hash(): boolean;
}

export function createPaperHistory(
  { history, location, navigation }: Pick<Window, 'history' | 'location'> & { navigation?: { currentEntry: { index: number } | null } },
  guard: { hasWork(): boolean; request(): boolean | Promise<boolean> },
): PaperHistory {
  const index = () => navigation?.currentEntry?.index ?? (history.state?.[INDEX] as number | undefined);
  const mark = (value: number) => history.replaceState({ ...history.state, [INDEX]: value }, '');
  let current: Entry = { url: new URL(location.href), index: index() ?? 0 };
  let batch: RouteChange[] = [];
  let restoring: PromiseWithResolvers<void> | null = null;
  let replaying: number | null = null;
  const listeners = new Set<() => void>();

  function publish(next: Entry) {
    current = next;
    for (const listener of listeners) listener();
  }

  const isLeaving = (url: URL) => {
    const id = paperId(current.url.pathname);
    return !!id && id !== paperId(url.pathname) && guard.hasWork();
  };

  function commit(changes: RouteChange[]) {
    let nextIndex = current.index;
    for (const { href, options } of changes) {
      if (!options.replace) nextIndex++;
      history[options.replace ? 'replaceState' : 'pushState']({ ...options.state, [INDEX]: nextIndex }, '', href);
    }
    publish({ url: new URL(location.href), index: index() ?? nextIndex });
  }

  return {
    start() { if (index() === undefined) mark(current.index); },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    pathname: () => current.url.pathname,
    search: () => current.url.search,
    navigate(href, options = {}) {
      // Comparison evidence replaces the return entry and opens the source in one
      // turn. Guard the final paper, and apply neither history edit on cancellation.
      if (!batch.length) queueMicrotask(() => {
        const changes = batch;
        batch = [];
        if (restoring || replaying !== null) return;
        if (!isLeaving(new URL(changes.at(-1)!.href, current.url))) {
          commit(changes);
          return;
        }
        void Promise.resolve(guard.request()).then(async (allowed) => {
          if (!allowed) return;
          await restoring?.promise;
          commit(changes);
        });
      });
      batch.push({ href, options });
    },
    pop() {
      const url = new URL(location.href);
      const target = index();
      if (restoring) {
        if (target === current.index) restoring.resolve();
        else if (target !== undefined) history.go(current.index - target);
        return true;
      }
      if (target !== undefined && replaying === target) {
        replaying = null;
        publish({ url, index: target });
        return false;
      }
      if (target === undefined || !isLeaving(url)) {
        // Untagged same-document entries can be made by native fragment links.
        const next = target ?? current.index + 1;
        if (target === undefined) mark(next);
        publish({ url, index: next });
        return false;
      }
      // Popstate cannot be cancelled. Return to the original entry while the
      // modal is open; approval replays the exact traversal without adding entries.
      const returned = Promise.withResolvers<void>();
      restoring = returned;
      const decision = guard.request();
      history.go(current.index - target);
      void Promise.all([returned.promise, decision]).then(([, allowed]) => {
        restoring = null;
        if (!allowed) return;
        replaying = target;
        history.go(target - current.index);
      });
      return true;
    },
    hash() {
      if (restoring) return true;
      if (current.url.href !== location.href) {
        const target = index();
        const next = target ?? current.index + 1;
        if (target === undefined) mark(next);
        publish({ url: new URL(location.href), index: next });
      }
      return false;
    },
  };
}
