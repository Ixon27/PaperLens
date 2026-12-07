import { useCallback, useEffect, useRef, useState } from 'react';
import { api, subscribeJob } from '../api';
import type { JobDto, JobKind } from '../types';
import { subscribeBackgroundJob, trackBackgroundJob } from './backgroundNotices';
import { usePaper } from './paper';

interface Snapshot extends JobDto {
  text: string;
}

export interface JobHandle {
  job: JobDto | null;
  /** Accumulated streamed text (snapshot + deltas; `text` events replace it). */
  text: string;
  running: boolean;
  /** The latest job of this kind has been looked up (`job` null then means there is none). */
  loaded: boolean;
  /** Failure to read the job list, distinct from a job's own error. */
  loadError: string | null;
  retryLoad(): void;
  /** Follow a job that was just started (or is already running). */
  attach(jobId: string): void;
  cancel(): Promise<void>;
}

/**
 * Track the latest job of `kind` for the current paper: loads it on mount, follows it over SSE while
 * running. `onEvent` sees every event (e.g. `page`); `onFinish` runs once when the job ends.
 */
export function useJob(
  kind: JobKind,
  handlers: { onEvent?(event: string, data: unknown): void; onFinish?(job: JobDto): void } = {},
): JobHandle {
  const { paper } = usePaper();
  const [job, setJobState] = useState<JobDto | null>(null);
  const [text, setText] = useState('');
  const [lookup, setLookup] = useState<{ paperId: string; kind: JobKind; error: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const jobRef = useRef<JobDto | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);
  const scopeRef = useRef<{ paperId: string; kind: JobKind } | null>(null);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const setJob = useCallback((j: JobDto | null) => {
    jobRef.current = j;
    setJobState(j);
  }, []);

  const attach = useCallback(
    (jobId: string) => {
      // Track the server start even when its POST response arrives just after leaving the paper.
      if (kind !== 'figure' && kind !== 'comparison') {
        trackBackgroundJob({ jobId, paperIds: [paper.id], target: { kind: 'tool', tool: kind }, active: true });
      }
      const scope = scopeRef.current;
      if (!scope || scope.paperId !== paper.id || scope.kind !== kind) return;
      unsubRef.current?.();
      setText('');
      if (jobRef.current?.id !== jobId) setJob({ id: jobId, kind, status: 'queued', progress: 0, message: null, error: null });
      const subscribe = kind === 'figure' || kind === 'comparison' ? subscribeJob : subscribeBackgroundJob;
      unsubRef.current = subscribe(jobId, (event, data) => {
        const cur = jobRef.current;
        if (event === 'snapshot') {
          const s = data as Snapshot;
          setJob({ id: s.id, kind: s.kind, status: s.status, progress: s.progress, message: s.message, error: s.error });
          setText(s.text ?? '');
        } else if (event === 'progress' && cur) {
          const p = data as { progress: number; message: string | null };
          setJob({ ...cur, progress: p.progress, message: p.message });
        } else if (event === 'delta') {
          const d = data as { text: string };
          setText((t) => t + d.text);
        } else if (event === 'text') {
          setText((data as { text: string }).text);
        } else if ((event === 'done' || event === 'error') && cur) {
          const finished: JobDto =
            event === 'done'
              ? { ...cur, status: 'done', progress: 1, message: (data as JobDto).message ?? cur.message }
              : { ...cur, status: 'error', error: (data as { message: string }).message };
          setJob(finished);
          handlersRef.current.onEvent?.(event, data);
          handlersRef.current.onFinish?.(finished);
          return;
        }
        handlersRef.current.onEvent?.(event, data);
      });
    },
    [paper.id, kind, setJob],
  );

  useEffect(() => {
    scopeRef.current = { paperId: paper.id, kind };
    setJob(null);
    setText('');
    return () => {
      scopeRef.current = null;
      unsubRef.current?.();
      unsubRef.current = null;
    };
  }, [paper.id, kind, setJob]);

  const retryLoad = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    const previous = jobRef.current;
    setLookup(null);
    void api<Snapshot[]>(`/api/papers/${paper.id}/jobs`, { signal: controller.signal }).then((list) => {
      if (controller.signal.aborted) return;
      // Do not replace a job we attached to (or advanced) while the lookup was in flight.
      if (jobRef.current === previous) {
        const latest = list.find((j) => j.kind === kind);
        if (latest) {
          setJob({ id: latest.id, kind: latest.kind, status: latest.status, progress: latest.progress, message: latest.message, error: latest.error });
          if (latest.status === 'running' || latest.status === 'queued') attach(latest.id);
        }
      }
      setLookup({ paperId: paper.id, kind, error: null });
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setLookup({ paperId: paper.id, kind, error: error.message });
    });
    return () => controller.abort();
  }, [paper.id, kind, attempt, attach, setJob]);

  const cancel = useCallback(async () => {
    if (job) await api(`/api/jobs/${job.id}/cancel`, { method: 'POST' });
  }, [job]);

  const current = lookup?.paperId === paper.id && lookup.kind === kind ? lookup : null;
  return { job, text, running: job?.status === 'running' || job?.status === 'queued', loaded: current !== null && current.error === null, loadError: current?.error ?? null, retryLoad, attach, cancel };
}
