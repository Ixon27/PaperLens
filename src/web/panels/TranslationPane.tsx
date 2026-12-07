import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { btnCls, chipCls, Dialog, primaryBtnCls, smallPrimaryBtnCls } from '../components/Dialog';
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
import './translation.css';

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
      <details className="mx-5 py-1">
        <summary className={`${ACTION_CLS} w-fit max-w-full cursor-pointer`}>미번역 · 원문 보기</summary>
        <p className="pr-translation-original px-1.5 py-1 text-[13px] leading-relaxed text-fg">{b.text}</p>
      </details>
    );
  } else if (b.koSentences?.length) {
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
 * Selecting up to 80 characters offers a local dictionary lookup.
 * Dismissed by a press elsewhere, Esc or scrolling the pane.
 */
function TermPicker({ scrollRef, paperId, pageOf }: { scrollRef: RefObject<HTMLDivElement | null>; paperId: string; pageOf(idx: number): number | null }) {
  const [pick, setPick] = useState<{ text: string; x: number; top: number; bottom: number; page: number | null; block: number; open: boolean } | null>(null);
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
      const block = Number(blockEl.getAttribute('data-block'));
      const page = pageOfRef.current(block);
      setPick({ text, x: (rect.left + rect.right) / 2, top: rect.top, bottom: rect.bottom, page, block, open: false });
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
      aria-label={pick.open ? '저장된 용어 찾기' : undefined}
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
          <TermCard paperId={paperId} term={pick.text} page={pick.page} block={pick.block} />
          <div className="flex justify-end px-2 pb-1"><button type="button" className={ACTION_CLS} onClick={close}>닫기</button></div>
        </div>
      ) : (
        <button className={`${smallPrimaryBtnCls} pr-tip shadow-pop`} onClick={() => setPick((p) => p && { ...p, open: true })}>
          저장된 용어 찾기
        </button>
      )}
    </div>,
    document.body,
  );
}

/** A direct keyboard path to the same lookup as the mouse selection shortcut. */
function TermLookup({ paperId, page, visible }: { paperId: string; page: number; visible: boolean }) {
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
  // Keep the draft, but never use the prior PDF page's lookup after navigating.
  useLayoutEffect(() => {
    setLookup(null);
    if (!visible) setOpen(false);
  }, [paperId, page, visible]);

  return (
    <>
      <button ref={trigger} type="button" className={btnCls} aria-expanded={open} onClick={() => open ? close() : setOpen(true)}>저장된 용어 찾기</button>
      {visible && open && (
        <div
          className="max-h-[45vh] min-w-0 basis-full overflow-auto overscroll-contain rounded-xl border border-line bg-raised p-2"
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
              aria-label="찾을 용어"
              placeholder="찾을 용어"
              maxLength={TERM_MAX}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setLookup(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
              }}
            />
            <button type="submit" className={smallPrimaryBtnCls} disabled={!text.trim()}>찾기</button>
            <button type="button" className={ACTION_CLS} onClick={close}>닫기</button>
          </form>
          {lookup?.page === page && <div className="pr-reading-term mt-1"><TermCard paperId={paperId} term={lookup.term} page={lookup.page} /></div>}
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
  const [intent, setIntent] = useState<{ label: string; force: boolean } | null>(null);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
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
  const firstPage = pages[0]?.[0];
  const activePage = visible && sync ? pages.findLast(([page]) => page <= currentPage)?.[0] : undefined;
  useEffect(() => {
    if (!sync) syncedPage.current = undefined;
    if (activePage === undefined || activePage === syncedPage.current) return;
    const pane = scrollRef.current;
    const section = pane?.querySelector(`[data-page="${activePage}"]`);
    if (!pane || !section) return;
    syncedPage.current = activePage;
    if (Date.now() - lastWheelRef.current < WHEEL_QUIET_MS || (activePage === firstPage && pane.scrollTop === 0)) return;
    pane.scrollTop += section.getBoundingClientRect().top - pane.getBoundingClientRect().top - (headerRef.current?.offsetHeight ?? 0);
  }, [activePage, firstPage, sync]);

  useLayoutEffect(() => {
    if (!visible || job.running) setIntent(null);
  }, [visible, job.running]);

  useLayoutEffect(() => {
    if (visible && starting) headerRef.current?.focus({ preventScroll: true });
  }, [visible, starting]);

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

  const start = async () => {
    if (!intent || startingRef.current || job.running) return;
    const { force } = intent;
    startingRef.current = true;
    setStarting(true);
    setIntent(null);
    try {
      const { jobId } = await api<{ jobId: string }>(`/api/papers/${paper.id}/translation`, { method: 'POST', json: { force } });
      // A forced re-extraction can change block indices and PDF coordinates.
      if (force) {
        syncedPage.current = undefined;
        setBlocks(null);
      }
      job.attach(jobId);
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    } finally {
      startingRef.current = false;
      setStarting(false);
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
  const translateLabel = done === 0 ? '번역 시작' : done < total ? '이어서 번역' : '다시 번역';

  return (
    <div ref={scrollRef} className="h-full overflow-y-auto pb-10" tabIndex={-1}>
      {visible && <TermPicker scrollRef={scrollRef} paperId={paper.id} pageOf={pageOf} />}
      <div ref={headerRef} tabIndex={-1} role="group" aria-label="번역 상태" className="pr-translation-status border-b border-line bg-surface">
        <span className="min-w-0 truncate font-mono text-[12px] tabular-nums text-fg-muted" title={`${done}/${total} 문단 번역됨`}>
          {done}/{total} 문단
        </span>
        <button
          type="button"
          className={`${chipCls(sync)} shrink-0`}
          aria-pressed={sync}
          title="번역 열이 PDF의 현재 쪽을 따라갑니다"
          onClick={() => setSync((v) => !v)}
        >
          스크롤 연동
        </button>
        <button
          type="button"
          className={ACTION_CLS}
          aria-label="번역 작업으로 이동"
          onClick={() => {
            scrollRef.current!.scrollTop = 0;
            toolsRef.current?.focus({ preventScroll: true });
          }}
        >
          작업
        </button>
      </div>

      <div ref={toolsRef} tabIndex={-1} className="flex flex-wrap items-center gap-2 px-4 py-2" role="group" aria-label="번역 작업">
        {!job.running && (
          <button
            type="button"
            aria-haspopup="dialog"
            className={done < total ? primaryBtnCls : btnCls}
            disabled={starting}
            onClick={() => setIntent({ label: translateLabel, force: done === total })}
          >
            {starting ? '번역 준비 중…' : translateLabel}
          </button>
        )}
        <TermLookup paperId={paper.id} page={currentPage} visible={visible} />
        {mixed ? (
          <span className="min-w-0 truncate text-[11px] text-fg-dim" title={[...models.map(formatMadeBy), ...(hasUnknown ? ['기록 없음'] : [])].join('\n')}>
            {models.length > 1 ? '여러 모델' : '일부 모델 기록 없음'}
          </span>
        ) : models.length === 1 ? <ModelBadge by={models[0]} /> : null}
        {unaligned > 0 && (
          <details className="min-w-0 basis-full text-[12px] text-fg-muted">
            <summary className="w-fit cursor-pointer">문장 연결 없음 {unaligned}개</summary>
            <p className="my-1">문장이나 PDF 좌표를 연결하지 못한 번역도 보존됩니다. 두 열이 섞였거나 그림 설명이 누락된 경우 다시 번역하면 PDF를 새로 추출합니다.</p>
            {done < total && !job.running && (
              <button type="button" aria-haspopup="dialog" className={btnCls} disabled={starting} onClick={() => setIntent({ label: '배치 복구 후 다시 번역', force: true })}>
                배치 복구 후 다시 번역
              </button>
            )}
          </details>
        )}
        {job.running || (job.job?.status === 'error' && !isCancelled(job.job)) ? (
          <div className="min-w-0 basis-full">
            <JobBar job={job.job} onCancel={() => void job.cancel()} />
          </div>
        ) : (
          job.job?.status === 'done' && job.job.message && <p className="basis-full text-[12px] text-warning">{job.job.message}</p>
        )}
      </div>
      {visible && intent && !job.running && (
        <Dialog
          title={intent.label}
          onClose={() => setIntent(null)}
          footer={(close) => (
            <>
              <button type="button" className={btnCls} data-dialog-autofocus onClick={close}>취소</button>
              <button type="button" className={primaryBtnCls} onClick={() => void start()}>AI로 {intent.label}</button>
            </>
          )}
        >
          <AiUsageNotice
            profile="quick"
            detail="번역할 논문 원문과 논문 제목, 초록(없으면 첫 페이지 원문)을 AI로 보냅니다. 분량에 따라 여러 번 요청합니다."
          />
          {intent.force && (
            <p className="mt-3 text-[13px] leading-relaxed text-warning">
              PDF 문단과 그림 설명을 다시 추출하고 기존 번역을 모두 교체합니다. 하이라이트와 메모는 유지됩니다.
            </p>
          )}
        </Dialog>
      )}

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
