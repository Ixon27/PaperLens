import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useViewer } from '../state/viewer';
import type { TermDto } from '../types';
import { smallGhostBtnCls, smallPrimaryBtnCls } from './Dialog';
import { ModelBadge } from './ModelBadge';

type TermQuery = { paperId: string; term: string; page: number | null; block?: number };
type Result =
  | { status: 'checking' | 'missing' | 'generating' }
  | { status: 'lookup-error' | 'generation-error'; message: string }
  | { status: 'saved'; entry: TermDto };

/** A new paper, selection or source page cannot inherit the previous term's result or request. */
export function TermCard(query: TermQuery) {
  return <TermResult key={JSON.stringify([query.paperId, query.term, query.page, query.block])} {...query} />;
}

function TermResult({ paperId, term, page, block }: TermQuery) {
  const { showKeywords, bumpTerms } = useViewer();
  const [result, setResult] = useState<Result>({ status: 'checking' });
  const request = useRef<AbortController | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const notice = useId();
  const path = `/api/papers/${encodeURIComponent(paperId)}/terms`;

  const check = useCallback(async (focus = false) => {
    if (request.current) return;
    const ac = new AbortController();
    request.current = ac;
    if (focus) card.current?.focus({ preventScroll: true });
    setResult({ status: 'checking' });
    try {
      const entry = await api<TermDto | null>(`${path}/lookup?${new URLSearchParams({ term })}`, { signal: ac.signal });
      if (!ac.signal.aborted) setResult(entry ? { status: 'saved', entry } : { status: 'missing' });
    } catch (e) {
      if (!ac.signal.aborted) setResult({ status: 'lookup-error', message: (e as Error).message });
    } finally {
      if (request.current === ac) request.current = null;
    }
  }, [path, term]);

  const abort = useCallback(() => {
    request.current?.abort();
    request.current = null;
  }, []);

  useLayoutEffect(() => {
    void check();
    return abort;
  }, [check, abort]);

  const generate = async () => {
    if (request.current) return;
    const ac = new AbortController();
    request.current = ac;
    card.current?.focus({ preventScroll: true });
    setResult({ status: 'generating' });
    try {
      const entry = await api<TermDto>(path, { method: 'POST', json: { term, page, block }, signal: ac.signal });
      if (ac.signal.aborted) return;
      setResult({ status: 'saved', entry });
      bumpTerms();
    } catch (e) {
      if (!ac.signal.aborted) setResult({ status: 'generation-error', message: (e as Error).message });
    } finally {
      if (request.current === ac) request.current = null;
    }
  };

  const entry = result.status === 'saved' ? result.entry : null;
  return (
    <div ref={card} tabIndex={-1} role="group" aria-label="용어 설명 결과" className="w-[340px] max-w-full p-3 [overflow-wrap:anywhere]">
      {entry ? (
        <>
          <div>
            <span className="text-[14px] font-semibold text-fg">{entry.term}</span>
            {entry.ko !== entry.term && <span className="ml-1.5 text-[13px] text-accent">{entry.ko}</span>}
          </div>
          <p className="mt-1 text-[13px] leading-relaxed text-fg">{entry.definition}</p>
          {entry.inPaper && (
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-fg-muted">
              <span className="font-medium">이 논문에서</span> {entry.inPaper}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 truncate">
              <ModelBadge by={entry.by} />
            </span>
            <button type="button" className={smallGhostBtnCls} onClick={showKeywords}>
              키워드 사전에서 보기
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="mb-1 text-[14px] font-semibold text-fg">{term}</p>
          {result.status === 'checking' ? (
            <p role="status" className="text-[12.5px] text-fg-muted">저장된 용어 확인 중…</p>
          ) : result.status === 'lookup-error' ? (
            <>
              <p role="alert" className="text-[12.5px] text-danger">키워드 사전을 확인하지 못했습니다. {result.message}</p>
              <button type="button" className={smallGhostBtnCls} onClick={() => void check(true)}>다시 확인</button>
            </>
          ) : result.status === 'generating' ? (
            <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-fg-muted">
              <p role="status">AI로 용어 설명 만드는 중…</p>
              <button type="button" className={smallGhostBtnCls} onClick={() => {
                abort();
                void check(true);
              }}>취소</button>
            </div>
          ) : (
            <>
              {result.status === 'generation-error'
                ? <p role="alert" className="text-[12.5px] text-danger">용어 설명을 만들지 못했습니다. {result.message}</p>
                : <p role="status" className="text-[12.5px] text-fg-muted">키워드 사전에 저장된 설명이 없습니다.</p>}
              <p id={notice} className="my-2 text-[12.5px] leading-relaxed text-fg-muted">
                용어, 논문 제목, 초록(없으면 첫 페이지 원문), 찾을 수 있는 주변 문단을 AI로 보냅니다. 결과는 키워드 사전에 저장됩니다.
              </p>
              <div className="flex flex-wrap items-center gap-1">
                <button type="button" className={smallPrimaryBtnCls} aria-describedby={notice} onClick={() => void generate()}>
                  AI로 용어 설명 만들기
                </button>
                <button type="button" className={smallGhostBtnCls} onClick={() => void check(true)}>다시 확인</button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
