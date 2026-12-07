import { useCallback, useEffect, useRef, useState } from 'react';
import { api, postSse } from '../api';
import type { AskInput, ChatItem, MessageDto, ThreadDto } from '../types';

const ACTION_LABEL: Record<Exclude<AskInput['action'], 'ask'>, string> = { explain: '설명 요청', figure: '그림 설명 요청', card: '설명 요청' };

/**
 * Messages of one thread and a streaming `send`. `onThread` receives the thread after each answer
 * (its title may have changed). `send` takes a thread id or a function creating it on first use
 * and returns an error message on failure, or null when the answer was saved.
 */
export function useThreadChat(onThread?: (t: ThreadDto) => void) {
  const [items, setItems] = useState<ChatItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const loadRef = useRef<AbortController | null>(null);
  const messageNonce = useRef(0);
  const onThreadRef = useRef(onThread);
  onThreadRef.current = onThread;

  useEffect(() => () => {
    const load = loadRef.current;
    const send = abortRef.current;
    loadRef.current = abortRef.current = null;
    load?.abort();
    send?.abort();
  }, []);

  const load = useCallback(async (tid: string) => {
    loadRef.current?.abort();
    const ac = new AbortController();
    loadRef.current = ac;
    setItems([]);
    setLoadError(null);
    setLoading(true);
    try {
      const messages = await api<MessageDto[]>(`/api/threads/${tid}/messages`, { signal: ac.signal });
      if (loadRef.current === ac) setItems(messages);
    } catch (e) {
      if (loadRef.current === ac) {
        setLoadError((e as Error).message);
        throw e;
      }
    } finally {
      if (loadRef.current === ac) {
        loadRef.current = null;
        setLoading(false);
      }
    }
  }, []);

  const clear = useCallback(() => {
    loadRef.current?.abort();
    loadRef.current = null;
    setLoading(false);
    setLoadError(null);
    setItems([]);
  }, []);

  const stop = useCallback(() => abortRef.current?.abort(), []);

  const send = useCallback(async (thread: string | (() => Promise<string>), ask: AskInput, { retainFailure = true } = {}) => {
    if (abortRef.current || loadRef.current) return '다른 요청을 처리 중입니다';
    setBusy(true);
    const ac = new AbortController();
    abortRef.current = ac;
    const stamp = new Date().toISOString();
    const id = ++messageNonce.current;
    const tempUserId = `tmp-user-${id}`;
    const liveId = `tmp-live-${id}`;
    const patchLive = (fn: (m: ChatItem) => ChatItem) => setItems((list) => list.map((m) => (m.id === liveId ? fn(m) : m)));
    setItems((list) => [
      ...list,
      {
        id: tempUserId,
        role: 'user',
        action: ask.action,
        content: ask.action === 'ask' ? (ask.question ?? '') : ACTION_LABEL[ask.action],
        quote: ask.quote ?? null,
        page: ask.page ?? null,
        imageUrl: ask.imageDataUrl ?? null,
        by: null,
        createdAt: stamp,
      },
      { id: liveId, role: 'assistant', action: null, content: '', quote: null, page: null, imageUrl: null, by: null, createdAt: stamp, streaming: true },
    ]);
    let finished = false;
    let failure: string | null = null;
    const fail = (message: string) => {
      failure = message;
      if (abortRef.current !== ac) return;
      if (retainFailure) patchLive((m) => ({ ...m, streaming: false, error: message }));
      else setItems((list) => list.filter((m) => m.id !== tempUserId && m.id !== liveId));
    };
    try {
      const tid = typeof thread === 'string' ? thread : await thread();
      ac.signal.throwIfAborted();
      await postSse(`/api/threads/${tid}/ask`, ask, {
        signal: ac.signal,
        onEvent: (event, data) => {
          if (abortRef.current !== ac || finished) return;
          if (event === 'user') {
            const { message } = data as { message: MessageDto };
            // keep the local data URL thumbnail: it is already decoded
            setItems((list) => list.map((m) => (m.id === tempUserId ? { ...message, imageUrl: m.imageUrl ?? message.imageUrl } : m)));
          } else if (event === 'delta') {
            const { text } = data as { text: string };
            patchLive((m) => ({ ...m, content: m.content + text }));
          } else if (event === 'done') {
            finished = true;
            const { message, thread: t } = data as { message: MessageDto; thread: ThreadDto };
            setItems((list) => list.map((m) => (m.id === liveId ? message : m)));
            onThreadRef.current?.(t);
          } else if (event === 'error') {
            finished = true;
            const { message } = data as { message: string };
            fail(message);
          }
        },
      });
      if (!finished) fail('응답이 끊겼습니다');
    } catch (e) {
      if (!finished) fail(ac.signal.aborted ? '중지됨' : (e as Error).message);
    } finally {
      if (abortRef.current === ac) {
        abortRef.current = null;
        setBusy(false);
      }
    }
    return failure;
  }, []);

  return { items, busy, loading, loadError, load, clear, send, stop };
}
