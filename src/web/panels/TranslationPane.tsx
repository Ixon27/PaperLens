import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { btnCls, chipCls, primaryBtnCls, smallPrimaryBtnCls } from '../components/Dialog';
import { AiUsageNotice } from '../components/AiUsageNotice';
import { isCancelled, JobBar } from '../components/JobBar';
import { ModelBadge, formatMadeBy } from '../components/ModelBadge';
import { TermCard } from '../components/TermCard';
import { useToast } from '../components/Toast';
import { readingPosition } from '../pdf/readingPosition';
import { usePaper } from '../state/paper';
import { useSyncHover, type SyncHover } from '../state/syncHover';
import { useJob } from '../state/useJob';
import { useViewer } from '../state/viewer';
import type { BlockDto, KoSentence } from '../types';
import type { MadeBy } from '../../shared/models';

const WHEEL_QUIET_MS = 800;

const ACTION_CLS = 'shrink-0 rounded px-1.5 py-0.5 text-[11.5px] font-medium text-fg-muted hover:bg-hover hover:text-fg';
const KIND_CLS: Record<BlockDto['kind'], string> = {
  heading: 'px-5 pt-3 pb-1 text-[15.5px] font-semibold leading-snug text-fg',
  body: 'px-5 py-1.5 text-[15px] leading-[1.85] text-fg',
  caption: 'mx-5 my-2 rounded-lg bg-sunken px-3 py-2 text-[13px] leading-relaxed text-fg-muted',
  aside: 'px-5 py-1.5 text-[15px] leading-[1.85] text-fg',
};
const UNIT_CLS = 'rounded-[3px] transition-colors duration-100';

/** The aligned sentence index, or nothing. */
type Lit = number | null;

const TranslatedBlock = memo(function TranslatedBlock({
  b,
  lit,
  onHover,
  mixed,
  onOpen,
  onReveal,
}: {
  b: BlockDto;
  lit: Lit;
  mixed: boolean;
  onHover(h: SyncHover | null): void;
  onOpen(b: BlockDto): void;
  onReveal(b: BlockDto, s: KoSentence): void;
}) {
  const [compare, setCompare] = useState(false);
  const paragraphClick = b.lines.length ? () => {
    if (window.getSelection()?.isCollapsed) onOpen(b);
  } : undefined;
  const clickable = paragraphClick ? 'cursor-pointer' : '';
  let content;
  if (!b.ko) {
    content = (
      <p className={`px-5 py-1.5 text-[13px] text-fg-dim ${clickable}`} onClick={paragraphClick}>
        {b.text.slice(0, 120)}
        {b.text.length > 120 && '…'}
      </p>
    );
  } else if (b.koSentences) {
    content = (
      <p className={`${KIND_CLS[b.kind]} ${clickable}`} onClick={paragraphClick} onMouseLeave={() => onHover(null)}>
        {b.koSentences.map((s, i) => (
          <span key={i}>
            {i > 0 && ' '}
            <span
              data-s={i}
              className={`${UNIT_CLS} ${lit === i ? 'bg-accent-soft' : ''}`}
              onMouseEnter={() => onHover({ block: b.idx, sentence: i, from: 'translation' })}
            >
              {s.ko}
            </span>
          </span>
        ))}
      </p>
    );
  } else {
    content = (
      <p className={`${KIND_CLS[b.kind]} ${clickable}`} onClick={paragraphClick} title="원문과 문장 구분이 달라 문장 연결을 표시하지 않습니다.">
        {b.ko}
      </p>
    );
  }
  return (
    <div data-block={b.idx} className="[word-break:keep-all] [overflow-wrap:anywhere]">
      {content}
      <div className="mx-5 mb-1 flex flex-wrap items-start gap-x-1.5">
        {b.lines.length > 0 && <button type="button" className={ACTION_CLS} onClick={() => onOpen(b)}>원문에서 보기</button>}
        {mixed && b.ko && (
          <details className="min-w-0">
            <summary className={`${ACTION_CLS} cursor-pointer`}>번역 모델</summary>
            <p className="ml-1.5 pb-1 text-[11.5px] text-fg-muted">{b.by ? formatMadeBy(b.by) : '기록 없음'}</p>
          </details>
        )}
      </div>
      {b.ko && Boolean(b.koSentences?.length) && (
        <details className="mx-5 mb-1" onToggle={(e) => setCompare(e.currentTarget.open)}>
          <summary className={`${ACTION_CLS} w-fit max-w-full cursor-pointer`}>문장 비교</summary>
          {compare && (
            <ol className="my-1 divide-y divide-line rounded-lg border border-line bg-sunken">
              {b.koSentences?.map((s, i) => (
                <li key={i} className="space-y-1 px-2.5 py-2 text-[12.5px] leading-relaxed">
                  <p className="text-fg-muted"><span className="mr-1.5 font-semibold">원문</span>{b.text.slice(s.start, s.end)}</p>
                  <p className={`text-fg ${lit === i ? 'rounded bg-accent-soft' : ''}`}><span className="mr-1.5 font-semibold">번역</span>{s.ko}</p>
                  {b.spans.some(([, , start, end]) => end > s.start && start < s.end) && (
                    <button
                      type="button"
                      className={ACTION_CLS}
                      onFocus={() => onHover({ block: b.idx, sentence: i, from: 'translation' })}
                      onBlur={() => onHover(null)}
                      onClick={() => onReveal(b, s)}
                    >
                      원문에서 보기<span className="sr-only"> · {i + 1}번째 문장</span>
                    </button>
                  )}
                </li>
              ))}
            </ol>
          )}
        </details>
      )}
    </div>
  );
});

const TERM_MAX = 80;

/**
 * Selecting up to 80 characters in the translation offers 용어 설명; the explanation is saved to the
 * vocabulary. Dismissed by a press elsewhere, Esc or scrolling the pane.
 */
function TermPicker({ scrollRef, paperId, pageOf }: { scrollRef: RefObject<HTMLDivElement | null>; paperId: string; pageOf(idx: number): number | null }) {
  const [pick, setPick] = useState<{ text: string; x: number; top: number; bottom: number; page: number | null; open: boolean } | null>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const pageOfRef = useRef(pageOf);
  pageOfRef.current = pageOf;

  useEffect(() => {
    const pane = scrollRef.current;
    if (!pane) return;
    const onMouseUp = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      if (!pane.contains(range.commonAncestorContainer)) return;
      const text = sel.toString().replace(/\s+/g, ' ').trim();
      if (!text || text.length > TERM_MAX) return;
      const rects = range.getClientRects();
      const rect = rects[rects.length - 1] ?? range.getBoundingClientRect();
      const start = range.startContainer;
      const blockEl = (start instanceof Element ? start : start.parentElement)?.closest('[data-block]');
      if (!blockEl) return;
      const page = pageOfRef.current(Number(blockEl.getAttribute('data-block')));
      setPick({ text, x: (rect.left + rect.right) / 2, top: rect.top, bottom: rect.bottom, page, open: false });
    };
    pane.addEventListener('mouseup', onMouseUp);
    return () => pane.removeEventListener('mouseup', onMouseUp);
  }, [scrollRef]);

  useEffect(() => {
    if (!pick) return;
    const pane = scrollRef.current;
    const dismiss = () => setPick(null);
    const onDown = (e: PointerEvent) => {
      if (!popRef.current?.contains(e.target as Node)) dismiss();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss();
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    pane?.addEventListener('scroll', dismiss, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
      pane?.removeEventListener('scroll', dismiss);
    };
  }, [pick, scrollRef]);

  useLayoutEffect(() => {
    const pane = scrollRef.current;
    const pop = popRef.current;
    if (!pick || !pane || !pop) return;
    const place = () => {
      const rect = pane.getBoundingClientRect();
      const width = pane.clientWidth;
      const height = pane.clientHeight;
      pop.style.maxWidth = `${Math.max(0, width - 16)}px`;
      pop.style.maxHeight = `${Math.max(0, height - 16)}px`;
      const { left, top } = readingPosition(
        { width, height },
        { x: pick.x - rect.left, top: pick.top - rect.top, bottom: pick.bottom - rect.top },
        { width: pop.offsetWidth, height: pop.offsetHeight },
      );
      pop.style.left = `${rect.left + left}px`;
      pop.style.top = `${rect.top + top}px`;
    };
    const resize = new ResizeObserver(place);
    resize.observe(pane);
    resize.observe(pop);
    window.addEventListener('resize', place);
    place();
    if (pick.open) pop.focus({ preventScroll: true });
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [pick, scrollRef]);

  const close = () => {
    if (popRef.current?.contains(document.activeElement)) scrollRef.current?.focus({ preventScroll: true });
    setPick(null);
  };

  if (!pick) return null;
  return createPortal(
    <div
      ref={popRef}
      role={pick.open ? 'dialog' : undefined}
      aria-label={pick.open ? '용어 설명' : undefined}
      tabIndex={pick.open ? -1 : undefined}
      className={`fixed z-[80] overflow-auto overscroll-contain ${pick.open ? 'w-[340px]' : 'w-max'}`}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        close();
      }}
    >
      {pick.open ? (
        <div className="pr-reading-term pr-tip rounded-xl border border-line bg-raised shadow-pop">
          <TermCard paperId={paperId} term={pick.text} page={pick.page} />
          <div className="flex justify-end px-2 pb-1"><button type="button" className={ACTION_CLS} onClick={close}>닫기</button></div>
        </div>
      ) : (
        <button className={`${smallPrimaryBtnCls} pr-tip shadow-pop`} onClick={() => setPick((p) => p && { ...p, open: true })}>
          용어 설명
        </button>
      )}
    </div>,
    document.body,
  );
}

/** A direct keyboard path to the same lookup as the mouse selection shortcut. */
function TermLookup({ paperId, page }: { paperId: string; page: number }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [lookup, setLookup] = useState<{ term: string; page: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const close = () => {
    setOpen(false);
    setText('');
    setLookup(null);
    trigger.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (open) input.current?.focus({ preventScroll: true });
  }, [open]);

  return (
    <>
      <button ref={trigger} type="button" className={btnCls} aria-expanded={open} onClick={() => open ? close() : setOpen(true)}>용어 설명</button>
      {open && (
        <div
          className="mt-1 max-h-[45vh] min-w-0 basis-full overflow-auto overscroll-contain rounded-xl border border-line bg-raised p-2"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            close();
          }}
        >
          <form className="flex flex-wrap items-center gap-1.5" onSubmit={(event) => {
            event.preventDefault();
            const term = text.replace(/\s+/g, ' ').trim();
            if (term) setLookup({ term, page });
          }}>
            <input
              ref={input}
              className="pr-input min-w-0 flex-1 basis-32"
              aria-label="설명할 용어"
              placeholder="설명할 용어"
              maxLength={TERM_MAX}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
              }}
            />
            <button type="submit" className={smallPrimaryBtnCls} disabled={!text.trim()}>찾기</button>
            <button type="button" className={ACTION_CLS} onClick={close}>닫기</button>
          </form>
          {lookup && <div className="pr-reading-term mt-1"><TermCard paperId={paperId} term={lookup.term} page={lookup.page} /></div>}
        </div>
      )}
    </>
  );
}

export function TranslationPane({ visible }: { visible: boolean }) {
  const { paper, blocks, setBlocks, reloadBlocks, reloadPaper } = usePaper();
  const { currentPage, numPages, scrollToBlock, revealSource, resultFocus, takeResultFocus } = useViewer();
  const { hover, setHover, clearHover } = useSyncHover();
  const toast = useToast();
  const [sync, setSync] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const lastWheelRef = useRef(0);
  const syncedPage = useRef<number | undefined>(undefined);

  const job = useJob('translation', {
    onEvent(event, data) {
      if (event === 'snapshot') {
        // Following an already-running job: pick up pages translated before we subscribed.
        void reloadBlocks();
      } else if (event === 'page') {
        const { translations } = data as { page: number; translations: Record<string, { ko: string; sentences: KoSentence[] | null; by: MadeBy }> };
        setBlocks((list) =>
          list &&
          list.map((b) => {
            const t = translations[String(b.idx)];
            return t ? { ...b, ko: t.ko, koSentences: t.sentences, by: t.by } : b;
          }),
        );
      }
    },
    onFinish() {
      void reloadBlocks();
      void reloadPaper();
    },
  });

  const pages = useMemo(() => {
    const map = new Map<number, BlockDto[]>();
    for (const b of blocks ?? []) {
      if (!b.translatable) continue;
      const list = map.get(b.page);
      if (list) list.push(b);
      else map.set(b.page, [b]);
    }
    return [...map.entries()].sort(([a], [b]) => a - b);
  }, [blocks]);
  const total = pages.reduce((n, [, list]) => n + list.length, 0);
  const done = pages.reduce((n, [, list]) => n + list.filter((b) => b.ko).length, 0);
  const unaligned = pages.reduce((n, [, list]) => n + list.filter((b) => b.ko && (!b.koSentences?.length || !b.spans.length)).length, 0);

  const { models, hasUnknown } = useMemo(() => {
    const seen = new Map<string, MadeBy>();
    let hasUnknown = false;
    for (const [, list] of pages) {
      for (const b of list) {
        if (!b.ko) continue;
        if (b.by) seen.set(formatMadeBy(b.by), b.by);
        else hasUnknown = true;
      }
    }
    return { models: [...seen.values()], hasUnknown };
  }, [pages]);
  const mixed = models.length > 1 || (models.length > 0 && hasUnknown);

  // Remember when the user last wheeled the pane.
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const onWheel = () => {
      lastWheelRef.current = Date.now();
    };
    container.addEventListener('wheel', onWheel, { passive: true });
    return () => container.removeEventListener('wheel', onWheel);
  }, []);

  // Reopening the pane on the same PDF page must not discard the reader's place in the translation.
  const activePage = visible && sync ? pages.findLast(([page]) => page <= currentPage)?.[0] : undefined;
  useEffect(() => {
    if (!sync) syncedPage.current = undefined;
    if (activePage === undefined || activePage === syncedPage.current) return;
    const pane = scrollRef.current;
    const section = pane?.querySelector(`[data-page="${activePage}"]`);
    if (!pane || !section) return;
    syncedPage.current = activePage;
    if (Date.now() - lastWheelRef.current < WHEEL_QUIET_MS) return;
    pane.scrollTop += section.getBoundingClientRect().top - pane.getBoundingClientRect().top - (headerRef.current?.offsetHeight ?? 0);
  }, [activePage, sync]);

  useLayoutEffect(() => {
    if (!visible || resultFocus?.tool !== 'translation') return;
    (headerRef.current ?? scrollRef.current)?.focus({ preventScroll: true });
    takeResultFocus(resultFocus.nonce);
  }, [visible, resultFocus, takeResultFocus]);

  /** Entering a sentence takes the hover; leaving clears it only if this pane set it. */
  const onHover = useCallback(
    (h: SyncHover | null) => {
      if (h) setHover(h);
      else clearHover('translation');
    },
    [setHover, clearHover],
  );

  const onOpen = useCallback(
    (b: BlockDto) => {
      // The PDF scroll this causes must not yank the pane back to the page header.
      lastWheelRef.current = Date.now();
      scrollToBlock(b);
    },
    [scrollToBlock],
  );

  const onReveal = useCallback((b: BlockDto, s: KoSentence) => {
    lastWheelRef.current = Date.now();
    revealSource(b, s.start, s.end);
  }, [revealSource]);

  const start = async (force: boolean) => {
    if (force && !confirm('PDF 문단과 그림 설명을 다시 추출하고 기존 번역을 모두 교체합니다. 하이라이트와 메모는 유지됩니다. 선택한 모델로 여러 번 AI 요청하며 사용량이 발생할 수 있습니다. 다시 번역할까요?')) return;
    try {
      const { jobId } = await api<{ jobId: string }>(`/api/papers/${paper.id}/translation`, { method: 'POST', json: { force } });
      if (force) setBlocks((list) => list && list.map((b) => ({ ...b, ko: null, koSentences: null, by: null })));
      job.attach(jobId);
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    }
  };

  if (!blocks || !total) {
    return (
      <div ref={scrollRef} tabIndex={-1} className={`h-full overflow-y-auto p-6 text-[13px] ${blocks ? 'text-fg-muted' : 'text-fg-dim'}`}>
        {blocks ? '번역할 문단이 없습니다.' : '불러오는 중…'}
      </div>
    );
  }

  const litOf = (b: BlockDto): Lit => (hover?.block === b.idx ? hover.sentence : null);
  const pageCount = numPages || paper.pageCount;
  const pageOf = (idx: number) => blocks.find((b) => b.idx === idx)?.page ?? null;

  return (
    <div ref={scrollRef} className="h-full overflow-y-auto pb-10" tabIndex={-1}>
      {visible && <TermPicker scrollRef={scrollRef} paperId={paper.id} pageOf={pageOf} />}
      <div ref={headerRef} tabIndex={-1} role="group" aria-label="번역 상태" className="sticky top-0 z-10 border-b border-line bg-surface px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          {!job.running &&
            (done === 0 ? (
              <button className={`${primaryBtnCls} shrink-0`} onClick={() => void start(false)}>
                번역 시작
              </button>
            ) : done < total ? (
              <button className={`${primaryBtnCls} shrink-0`} onClick={() => void start(false)}>
                이어서 번역
              </button>
            ) : (
              <button className={`${btnCls} shrink-0`} onClick={() => void start(true)}>
                다시 번역
              </button>
            ))}
          <span className="min-w-0 truncate font-mono text-[12px] whitespace-nowrap tabular-nums text-fg-muted" title={`${done}/${total} 문단`}>
            {done}/{total} 문단
          </span>
          <span className="flex min-w-0 items-center gap-2 truncate">
            {unaligned > 0 && (
              <span className="truncate text-[11px] text-fg-dim" title="문장 구분이나 PDF 좌표를 연결할 수 없는 번역은 문단 전체를 강조하지 않습니다.">
                문장 연결 없음 {unaligned}개
              </span>
            )}
            {mixed ? (
              <span className="truncate text-[11px] text-fg-dim" title={[...models.map(formatMadeBy), ...(hasUnknown ? ['기록 없음'] : [])].join('\n')}>
                {models.length > 1 ? '여러 모델' : '일부 모델 기록 없음'}
              </span>
            ) : models.length === 1 ? <ModelBadge by={models[0]} /> : null}
          </span>
          <button
            className={`${chipCls(sync)} ml-auto shrink-0`}
            aria-pressed={sync}
            title="번역 열이 PDF의 현재 쪽을 따라갑니다"
            onClick={() => setSync((v) => !v)}
          >
            스크롤 연동
          </button>
          <TermLookup paperId={paper.id} page={currentPage} />
        </div>
        {!job.running && <AiUsageNotice profile="quick" detail="번역 분량과 응답 형식에 따라 여러 번 요청합니다. 다시 번역은 기존 번역을 교체합니다." />}
        {unaligned > 0 && !job.running && (
          <div className="mt-2 text-[12px] text-warning">
            이전 문단 배치와 일치하지 않는 번역은 원문 연결 없이 보존됩니다. 두 열이 섞였거나 그림 설명이 누락된 경우 다시 번역하면 PDF를 새로 추출합니다.
            {done < total && <button className={`${btnCls} ml-2`} onClick={() => void start(true)}>배치 복구 후 다시 번역</button>}
          </div>
        )}
        {job.running || (job.job?.status === 'error' && !isCancelled(job.job)) ? (
          <div className="mt-2">
            <JobBar job={job.job} onCancel={() => void job.cancel()} />
          </div>
        ) : (
          job.job?.status === 'done' && job.job.message && <div className="mt-1.5 text-[12px] text-warning">{job.job.message}</div>
        )}
      </div>

      {pages.map(([page, list]) => (
        <section key={page} data-page={page} className="scroll-mt-16">
          <div className="flex items-center gap-3 px-5 pt-6 pb-2">
            <span className="font-mono text-[11.5px] text-fg-dim">
              {page} / {pageCount}
            </span>
            <span className="h-px flex-1 bg-line" />
          </div>
          {list.map((b) => (
            <TranslatedBlock key={b.idx} b={b} lit={litOf(b)} mixed={mixed} onHover={onHover} onOpen={onOpen} onReveal={onReveal} />
          ))}
        </section>
      ))}
    </div>
  );
}
