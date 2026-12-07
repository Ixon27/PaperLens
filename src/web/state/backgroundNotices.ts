import { useCallback, useLayoutEffect, useSyncExternalStore } from 'react';
import { subscribeJob, type SseHandler } from '../api';
import type { JobDto, JobKind } from '../types';

export type ReaderResultTool = Exclude<JobKind, 'figure' | 'comparison'>;
export type BackgroundResultTarget =
  | { kind: 'tool'; tool: ReaderResultTool }
  | { kind: 'figure'; anchor: string }
  | { kind: 'comparison'; comparisonId: string };

export interface BackgroundResultSignal {
  jobId: string;
  paperIds: readonly string[];
  target: BackgroundResultTarget;
  /** A fresh start response or a server response explicitly listing the job as active. Never set for a cached ID. */
  active?: boolean;
}

export interface BackgroundResultNotice extends Omit<BackgroundResultSignal, 'active'> {
  status: 'done' | 'error';
}

type Snapshot = JobDto & { text?: string };
interface JobStream { live: boolean; snapshot?: Snapshot; listeners: Set<SseHandler> }
const EMPTY: readonly BackgroundResultNotice[] = [];

function targetKey(target: BackgroundResultTarget): string {
  switch (target.kind) {
    case 'tool': return `tool:${target.tool}`;
    case 'figure': return `figure:${target.anchor}`;
    case 'comparison': return `comparison:${target.comparisonId}`;
  }
}

export function createBackgroundNotices(subscribe: typeof subscribeJob, pageVisible: () => boolean) {
  const notices = new Map<string, readonly BackgroundResultNotice[]>();
  const views = new Map<string, number>();
  const listeners = new Set<() => void>();
  const settled = new Set<string>();
  const streams = new Map<string, JobStream>();
  const changed = () => listeners.forEach((listener) => listener());
  const viewKey = (key: string, paperId?: string) => JSON.stringify([paperId, key]);
  const write = (paperId: string, next: readonly BackgroundResultNotice[]) => {
    if (next.length) notices.set(paperId, next);
    else notices.delete(paperId);
  };

  return {
    track({ jobId, paperIds, target, active }: BackgroundResultSignal) {
      if (settled.has(jobId)) return;
      const existing = streams.get(jobId);
      if (existing) {
        if (active) existing.live = true;
        return;
      }
      const stream: JobStream = { live: active === true, listeners: new Set() };
      const key = targetKey(target);
      streams.set(jobId, stream);
      // The result owns this connection. Closing its pane or leaving its route only detaches UI listeners.
      subscribe(jobId, (event, data) => {
        if (event === 'snapshot') {
          const snapshot = data as Snapshot;
          stream.snapshot = { ...snapshot };
          if (snapshot.status === 'running' || snapshot.status === 'queued') stream.live = true;
        } else if (event === 'progress' && stream.snapshot) {
          Object.assign(stream.snapshot, data as Pick<JobDto, 'progress' | 'message'>);
        } else if ((event === 'text' || event === 'delta') && stream.snapshot) {
          const update = data as { text: string }; // The local job protocol sends the same shape for both.
          stream.snapshot.text = event === 'text' ? update.text : (stream.snapshot.text ?? '') + update.text;
        } else if (event === 'done' || event === 'error') {
          if (settled.has(jobId)) return;
          settled.add(jobId);
          streams.delete(jobId);
          const terminal = data as { message?: string } | null;
          const message = terminal?.message;
          if (stream.live && !(event === 'error' && message === '취소됨')) {
            const visible = pageVisible();
            let notice: BackgroundResultNotice | undefined;
            let updated = false;
            for (const paperId of paperIds) {
              // Older jobs at the same destination have been superseded; distinct results remain actionable.
              const previous = notices.get(paperId) ?? EMPTY;
              const older = previous.findIndex((notice) => targetKey(notice.target) === key);
              const inView = visible && (views.has(viewKey(key, paperId)) || views.has(viewKey(key)));
              if (inView && older < 0) continue;
              const next = previous.slice();
              if (older >= 0) next.splice(older, 1);
              if (!inView) next.push(notice ??= { jobId, paperIds, status: event, target });
              write(paperId, next);
              updated = true;
            }
            if (updated) changed();
          }
        }
        stream.listeners.forEach((listener) => listener(event, data));
      });
    },
    observeJob(jobId: string, listener: SseHandler) {
      const stream = streams.get(jobId);
      if (!stream) return subscribe(jobId, listener);
      stream.listeners.add(listener);
      // A re-opened panel can catch up while keeping the existing live connection.
      if (stream.snapshot) listener('snapshot', { ...stream.snapshot });
      return () => { stream.listeners.delete(listener); };
    },
    markVisible(target: BackgroundResultTarget, paperId?: string) {
      const scope = viewKey(targetKey(target), paperId);
      views.set(scope, (views.get(scope) ?? 0) + 1);
      return () => {
        const remaining = (views.get(scope) ?? 1) - 1;
        if (remaining) views.set(scope, remaining);
        else views.delete(scope);
      };
    },
    forPaper(paperId: string) {
      return notices.get(paperId) ?? EMPTY;
    },
    acknowledge(notice: BackgroundResultNotice) {
      let updated = false;
      for (const paperId of notice.paperIds) {
        const previous = notices.get(paperId);
        if (!previous?.some(({ jobId }) => jobId === notice.jobId)) continue;
        write(paperId, previous.filter(({ jobId }) => jobId !== notice.jobId));
        updated = true;
      }
      if (updated) changed();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const store = createBackgroundNotices(subscribeJob, () => document.visibilityState !== 'hidden');
export const trackBackgroundJob = store.track;
export const subscribeBackgroundJob = store.observeJob;
export const acknowledgeBackgroundNotice = store.acknowledge;

export function useBackgroundNotices(paperId: string) {
  const getSnapshot = useCallback(() => store.forPaper(paperId), [paperId]);
  return useSyncExternalStore(store.subscribe, getSnapshot);
}

/** Exact visible result; use a paper ID for reader tools, no paper for a comparison dialog. */
export function useBackgroundResultView(target: BackgroundResultTarget | null, visible: boolean, paperId?: string) {
  useLayoutEffect(() => visible && target ? store.markVisible(target, paperId) : undefined, [target, visible, paperId]);
}
