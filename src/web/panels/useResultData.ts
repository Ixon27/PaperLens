import { useCallback, useEffect, useRef, useState } from 'react';

/** Reload a saved result without clearing the last good version or letting older reads win. */
export function useResultData<T>(read: (signal: AbortSignal) => Promise<T>) {
  const pending = useRef<AbortController | null>(null);
  const [result, setResult] = useState<{ read: typeof read; data: T | undefined; error: string | null; loading: boolean } | null>(null);
  const reload = useCallback(() => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setResult((previous) => ({ read, data: previous?.read === read ? previous.data : undefined, error: null, loading: true }));
    void read(controller.signal).then((data) => {
      if (!controller.signal.aborted) setResult({ read, data, error: null, loading: false });
    }, (error: Error) => {
      if (!controller.signal.aborted) setResult((previous) => ({ read, data: previous?.read === read ? previous.data : undefined, error: error.message, loading: false }));
    });
  }, [read]);

  useEffect(() => {
    reload();
    return () => pending.current?.abort();
  }, [reload]);

  const current = result?.read === read ? result : null;
  return { data: current?.data, error: current?.error ?? null, loading: current?.loading ?? true, reload };
}
