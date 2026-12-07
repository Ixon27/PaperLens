import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import type { ArtifactDto } from '../types';

interface ArtifactState {
  artifact?: ArtifactDto | null;
  error: Error | null;
}

/** `undefined` while unresolved, including errors; `null` only when absence is confirmed. */
export function useArtifact(paperId: string, kind: string) {
  const scope = useMemo(() => ({
    path: `/api/papers/${encodeURIComponent(paperId)}/artifacts/${encodeURIComponent(kind)}`,
    request: null as AbortController | null,
  }), [paperId, kind]);
  const [state, setState] = useState<{ scope: typeof scope; value: ArtifactState }>();
  const load = useCallback(async () => {
    scope.request?.abort();
    const request = scope.request = new AbortController();
    setState({ scope, value: { error: null } });
    try {
      const artifact = await api<ArtifactDto>(scope.path, { signal: request.signal });
      if (!request.signal.aborted) setState({ scope, value: { artifact, error: null } });
    } catch (e) {
      if (request.signal.aborted) return;
      const value: ArtifactState = e instanceof ApiError && e.status === 404 && e.message === '아직 없습니다'
        ? { artifact: null, error: null }
        : { error: e instanceof Error ? e : new Error(String(e)) };
      setState({ scope, value });
    }
  }, [scope]);
  useEffect(() => {
    void load();
    return () => scope.request?.abort();
  }, [load, scope]);
  const value = state?.scope === scope ? state.value : undefined;
  return { artifact: value?.artifact, error: value?.error ?? null, load };
}
