import { ChartScatter, GripVertical, MessageCircleMore, Minimize2, Sparkles, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { api } from '../api';
import { ChatBubble } from '../components/ChatBubbles';
import { ChatComposer } from '../components/ChatComposer';
import { ChatModelPicker } from '../components/ChatModelPicker';
import { Dialog, primaryBtnCls, smallBtnCls, smallIconBtnCls, solidDangerBtnCls } from '../components/Dialog';
import { Spinner } from '../components/JobBar';
import { Markdown } from '../components/Markdown';
import { formatMadeBy } from '../components/ModelBadge';
import { useToast } from '../components/Toast';
import { parseCard } from '../explain-card';
import { useThreadChat } from '../state/useThreadChat';
import { useViewer } from '../state/viewer';
import type { ExplanationDto, ThreadDto } from '../types';
import type { ModelSpec } from '../../shared/models';
import { anchorId, type ExplainAnchor } from '../../shared/explain';

export interface CardSize {
  w: number;
  h: number;
}

export const CARD_MIN: CardSize = { w: 300, h: 220 };
const SKIP_CONFIRM_KEY = 'pr.explain.skipDeleteConfirm';
const WRITING = '설명 작성 중…';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function ExplainConsent({ anchor, withImage, onClose, onConfirm }: {
  anchor: ExplainAnchor;
  withImage: boolean;
  onClose(): void;
  onConfirm(): void;
}) {
  const subject = anchor.type === 'figure' ? '그림' : '표';
  return (
    <Dialog title={anchor.type === 'section' ? '이 섹션을 AI로 설명할까요?' : `이 ${subject}${anchor.type === 'figure' ? '을' : '를'} AI로 설명할까요?`}
      width={420} onClose={onClose}
      footer={(close) => (
        <>
          <button type="button" className={smallBtnCls} data-dialog-autofocus onClick={close}>취소</button>
          <button type="button" className={primaryBtnCls} onClick={onConfirm}>AI로 설명 생성</button>
        </>
      )}
    >
      <p className="text-[13px] leading-relaxed text-fg">
        {anchor.type === 'section'
          ? '이 섹션의 제목과 본문 일부(최대 8,000자)를 AI에 보냅니다.'
          : `이 ${subject}의 캡션과 본문에서 ${subject}${anchor.type === 'figure' ? '을' : '를'} 언급한 최대 세 곳의 텍스트를 AI에 보냅니다.`}
        {' '}{withImage ? `PDF ${anchor.page}쪽 전체 이미지도 보냅니다.` : '이미지는 보내지 않습니다.'}
      </p>
      <p className="mt-2 text-[12px] text-fg-muted">읽기 맞춤의 ‘나에 대해’ 설정도 함께 보냅니다.</p>
    </Dialog>
  );
}

/** A floating AI explanation of one figure, table or section, with follow-up chat. */
export function ExplainCard({
  explanation,
  hidden,
  style,
  size,
  maxWidth,
  viewport,
  onResize,
  onMinimize,
  onDeleted,
  onThread,
  onBusyChange,
  takeStartImage,
  hasPageImage,
  captureImage,
}: {
  explanation: ExplanationDto;
  /** Minimized: kept mounted so a running answer keeps streaming. */
  hidden: boolean;
  /** `left`/`top` inside the PDF scroll content. */
  style: { left: number; top: number };
  size: CardSize;
  /** Maximum width available inside the PDF viewport and page. */
  maxWidth: number;
  viewport: HTMLElement;
  onResize(size: CardSize): void;
  onMinimize(): void;
  onDeleted(id: string): void;
  /** `answered`: sent after a saved answer (the marker turns accent). */
  onThread(t: ThreadDto, answered: boolean): void;
  onBusyChange(busy: boolean): void;
  /** Consume the scope approved at the marker (null: no image, undefined: no approval). */
  takeStartImage(id: string): string | null | undefined;
  hasPageImage(): boolean;
  captureImage(): string | null;
}) {
  const { jumpToPage, openFigure } = useViewer();
  const toast = useToast();
  const id = explanation.id;
  const chat = useThreadChat((t) => onThread(t, true));
  const { items, busy, clear, load, loadError, send } = chat;
  const [loaded, setLoaded] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [live, setLive] = useState<CardSize | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; x: number; y: number; left: number; top: number } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [retryConsent, setRetryConsent] = useState<{ withImage: boolean } | null>(null);
  const [dontAsk, setDontAsk] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(false);
  const writing = useRef(false);
  const busyRef = useRef(onBusyChange);
  busyRef.current = onBusyChange;

  useEffect(() => busyRef.current(busy), [busy]);

  useEffect(() => {
    let current = true;
    void load(id).then(() => {
      if (current) setLoaded(true);
    }, () => { /* The chat hook exposes the load error. */ });
    return () => { current = false; };
  }, [id, load, loadAttempt]);

  // The server drops earlier attempts that never got an answer; mirror that before writing again.
  const writeCard = useCallback((image: string | null) => {
    if (writing.current) return;
    writing.current = true;
    clear();
    void send(id, { action: 'card', imageDataUrl: image ?? undefined }).finally(() => { writing.current = false; });
  }, [id, clear, send]);

  const retryCard = () => {
    if (!retryConsent || writing.current) return;
    const image = retryConsent.withImage ? captureImage() : null;
    if (retryConsent.withImage && !image) {
      setRetryConsent({ withImage: false });
      return;
    }
    setRetryConsent(null);
    writeCard(image);
  };

  const answerIdx = items.findIndex((m) => m.role === 'assistant');
  const answer = answerIdx >= 0 ? items[answerIdx] : undefined;
  const source = items.find((m) => m.role === 'user' && m.action === 'card');
  const saved = Boolean(answer && !answer.streaming && !answer.error);

  // Before paint, so a new card never flashes its failure state.
  useLayoutEffect(() => {
    if (!loaded || loadError) return;
    const image = takeStartImage(id);
    if (image !== undefined && !saved) writeCard(image);
  }, [loaded, loadError, id, saved, takeStartImage, writeCard]);

  // A minimized card remains mounted for streaming, but its temporary placement does not.
  useLayoutEffect(() => {
    if (hidden) {
      dragRef.current = null;
      setPosition(null);
    } else {
      cardRef.current?.focus({ preventScroll: true });
    }
  }, [hidden]);

  const constrain = (left: number, top: number) => {
    const card = cardRef.current;
    if (!card) return { left, top };
    const rect = card.getBoundingClientRect();
    const pane = viewport.getBoundingClientRect();
    const minX = Math.max(0, pane.left) + 8;
    const maxX = Math.min(window.innerWidth, pane.right) - 8;
    const minY = Math.max(0, pane.top) + 8;
    const maxY = Math.min(window.innerHeight, pane.bottom) - 8;
    const currentLeft = card.offsetLeft;
    const currentTop = card.offsetTop;
    const x = rect.left + left - currentLeft;
    const y = rect.top + top - currentTop;
    return {
      left: left + clamp(x, minX, Math.max(minX, maxX - rect.width)) - x,
      top: top + clamp(y, minY, Math.max(minY, maxY - rect.height)) - y,
    };
  };

  useEffect(() => {
    if (hidden || !position) return;
    const adjust = () => setPosition((p) => {
      if (!p) return p;
      const next = constrain(p.left, p.top);
      return next.left === p.left && next.top === p.top ? p : next;
    });
    const observer = new ResizeObserver(adjust);
    observer.observe(viewport);
    if (cardRef.current) observer.observe(cardRef.current);
    window.addEventListener('resize', adjust);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', adjust);
    };
  }, [hidden, position !== null, viewport]);

  const onHeaderDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    const card = cardRef.current;
    if (!card) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, left: card.offsetLeft, top: card.offsetTop };
  };
  const onHeaderMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    setPosition(constrain(drag.left + e.clientX - drag.x, drag.top + e.clientY - drag.y));
  };
  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) dragRef.current = null;
  };

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [items]);

  const ask = (question: string) => {
    stickRef.current = true;
    void chat.send(id, { action: 'ask', question });
  };

  const changeModel = async (model: ModelSpec | null) => {
    try {
      onThread(await api<ThreadDto>(`/api/threads/${id}`, { method: 'PATCH', json: { model } }), false);
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    }
  };

  const remove = async () => {
    if (dontAsk) localStorage.setItem(SKIP_CONFIRM_KEY, '1');
    chat.stop();
    try {
      await api(`/api/threads/${id}`, { method: 'DELETE' });
      onDeleted(id);
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    }
  };

  const onTrash = () => {
    if (localStorage.getItem(SKIP_CONFIRM_KEY) === '1') void remove();
    else setConfirming(true);
  };

  // The title line streams first; until it is complete the card says it is writing.
  let title = explanation.title;
  if (answer?.streaming || (busy && !saved)) {
    const content = answer?.content ?? '';
    const complete = content.slice(0, content.lastIndexOf('\n') + 1);
    title = parseCard(complete).title ?? (complete.trim() ? explanation.title : WRITING);
  }

  const shown = live ?? { w: Math.min(size.w, maxWidth), h: size.h };
  const onGripDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const grip = e.currentTarget;
    grip.setPointerCapture(e.pointerId);
    const x0 = e.clientX;
    const y0 = e.clientY;
    const start = shown;
    let last = start;
    const move = (ev: PointerEvent) => {
      last = { w: clamp(start.w + ev.clientX - x0, Math.min(CARD_MIN.w, maxWidth), maxWidth), h: Math.max(CARD_MIN.h, start.h + ev.clientY - y0) };
      setLive(last);
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      setLive(null);
      onResize(last);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  };

  const failed = loaded && !loadError && !busy && !saved;
  const followUps = answerIdx >= 0 ? items.slice(answerIdx + 1) : [];
  const width = Math.min(shown.w, maxWidth);
  const leftEdge = viewport.scrollLeft + 8;
  const left = clamp(position?.left ?? style.left, leftEdge, Math.max(leftEdge, viewport.scrollLeft + viewport.clientWidth - width - 8));

  return (
    <div
      id={`pdf-explanation-${id}`}
      ref={cardRef}
      role="dialog"
      aria-label={`설명: ${title}`}
      tabIndex={-1}
      hidden={hidden}
      className="pr-explain-card pr-tip absolute flex flex-col overflow-hidden rounded-2xl border border-line bg-raised shadow-pop"
      style={{ left, top: position?.top ?? style.top, width, height: shown.h, maxHeight: Math.max(0, viewport.clientHeight - 16) }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !e.currentTarget.contains(e.target as Node)) return;
        e.stopPropagation();
        if (confirming) setConfirming(false);
        else onMinimize();
      }}
    >
      <div
        className="pr-explain-header flex h-11 shrink-0 cursor-grab touch-none select-none items-center gap-2 border-b border-line px-3 active:cursor-grabbing"
        onPointerDown={onHeaderDown}
        onPointerMove={onHeaderMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
      >
        <Sparkles size={15} className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-fg" title={title}>
          {title}
        </span>
        {explanation.anchor.type !== 'section' && (
          <button className={smallIconBtnCls} aria-label="인터랙티브로 보기" title="인터랙티브로 보기" onClick={() => openFigure(anchorId(explanation.anchor), true)}>
            <ChartScatter size={14} />
          </button>
        )}
        <button className={smallIconBtnCls} aria-label="설명 삭제" title="설명 삭제" onClick={onTrash}>
          <Trash2 size={14} />
        </button>
        <button className={smallIconBtnCls} aria-label="최소화" title="최소화" onClick={onMinimize}>
          <Minimize2 size={14} />
        </button>
      </div>

      {confirming && (
        <div role="alertdialog" aria-label="설명 삭제" className="pr-explain-confirm pr-pop absolute top-12 right-2 z-10 w-[280px] max-w-[calc(100%-16px)] rounded-xl border border-line bg-raised p-3 shadow-pop">
          <p className="text-[13.5px] font-semibold text-fg">설명을 영구 삭제할까요?</p>
          <p className="mt-1 text-[12.5px] leading-relaxed text-fg-muted">잠시 숨기려면 옆에 있는 최소화 버튼을 사용하세요.</p>
          <label className="mt-2.5 flex items-center gap-2 text-[12.5px] text-fg">
            <input type="checkbox" checked={dontAsk} onChange={(e) => setDontAsk(e.target.checked)} />
            이 메시지를 다시 표시하지 않음
          </label>
          <div className="mt-3 flex justify-end gap-1.5">
            <button className={smallBtnCls} onClick={() => setConfirming(false)}>
              취소
            </button>
            <button className={solidDangerBtnCls} onClick={() => void remove()}>
              삭제
            </button>
          </div>
        </div>
      )}

      {retryConsent && (
        <ExplainConsent anchor={explanation.anchor} withImage={retryConsent.withImage} onClose={() => setRetryConsent(null)} onConfirm={retryCard} />
      )}

      <div
        ref={bodyRef}
        className="pr-explain-body min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 [overflow-wrap:anywhere]"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {loadError ? (
          <div className="flex flex-col items-start gap-2 text-[13px]">
            <p role="alert" className="text-danger">설명 불러오기 실패: {loadError}</p>
            <button type="button" className={smallBtnCls} onClick={() => {
              setLoaded(false);
              setLoadAttempt((attempt) => attempt + 1);
            }}>다시 불러오기</button>
          </div>
        ) : !loaded ? (
          <Spinner text="불러오는 중…" />
        ) : (
          <>
            {saved && (
              <div className="mb-3 rounded-lg bg-sunken px-2.5 py-2 text-[11.5px] text-fg-muted">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium text-fg">첫 설명 출처</span>
                  <button className="rounded text-accent underline-offset-2 hover:underline" onClick={() => jumpToPage(source?.page ?? explanation.anchor.page)}>
                    원문 {source?.page ?? explanation.anchor.page}쪽
                  </button>
                </div>
                {source?.quote && (
                  <details className="mt-1">
                    <summary className="cursor-pointer">사용한 원문 인용</summary>
                    <blockquote className="mt-1 whitespace-pre-wrap">{source.quote}</blockquote>
                  </details>
                )}
                <p className="mt-1">첫 설명 모델 · {answer?.by ? formatMadeBy(answer.by) : '기록 없음'}</p>
              </div>
            )}
            {answer &&
              (answer.content ? (
                <CardAnswer md={answer.content} busy={busy} onAsk={ask} />
              ) : (
                answer.streaming && <div className="animate-pulse text-[13px] text-fg-dim">{WRITING}</div>
              ))}
            {failed && (
              <div className="flex flex-col items-start gap-2 text-[13px]">
                {answer?.error && <p className="text-danger">{answer.error}</p>}
                <p className="text-fg-muted">설명을 만들지 못했습니다</p>
                <button type="button" className={smallBtnCls} onClick={() => setRetryConsent({ withImage: hasPageImage() })}>
                  다시 시도
                </button>
              </div>
            )}
            {saved && followUps.length > 0 && (
              <ul className="mt-4 flex flex-col gap-4 border-t border-line pt-4">
                {followUps.map((m) => (
                  <ChatBubble key={m.id} m={m} onJump={jumpToPage} />
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      <div className="shrink-0 border-t border-line p-2">
        <p id={`pdf-next-model-${id}`} className="mb-1 px-1 text-[11px] text-fg-muted">다음 요청 모델</p>
        <ChatComposer
          className="rounded-xl border border-line bg-surface px-2.5 pt-1.5 pb-1.5 transition-colors focus-within:border-line-strong"
          textareaClassName="max-h-28"
          rows={1}
          placeholder="이어서 궁금한 점을 물어보세요."
          busy={busy}
          disabled={!saved}
          onSubmit={ask}
          onStop={chat.stop}
          picker={
            <div className="min-w-0" role="group" aria-labelledby={`pdf-next-model-${id}`}>
              <ChatModelPicker placement="up" value={explanation.model} disabled={busy} onChange={(m) => void changeModel(m)} />
            </div>
          }
        />
      </div>

      <div
        role="separator"
        aria-label="크기 조절"
        className="absolute right-0 bottom-0 grid h-4 w-4 cursor-nwse-resize place-items-center text-fg-dim"
        onPointerDown={onGripDown}
      >
        <GripVertical size={12} className="-rotate-45" />
      </div>
    </div>
  );
}

function CardAnswer({ md, busy, onAsk }: { md: string; busy: boolean; onAsk(question: string): void }) {
  const card = useMemo(() => parseCard(md), [md]);
  return (
    <div className="text-[14px] text-fg">
      <Markdown text={card.body} />
      {card.questions.length > 0 && (
        <>
          <hr className="my-4 border-line" />
          <h4 className="text-[14px] font-semibold text-fg">생각의 확장</h4>
          {card.intro && <Markdown text={card.intro} className="text-fg-muted" />}
          <ol className="mt-1 flex flex-col gap-0.5">
            {card.questions.map((q) => (
              <li key={q}>
                <button
                  className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-accent transition-colors duration-150 hover:bg-hover disabled:opacity-50"
                  disabled={busy}
                  onClick={() => onAsk(q)}
                >
                  <MessageCircleMore size={14} className="mt-0.5 shrink-0" />
                  {q}
                </button>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}
