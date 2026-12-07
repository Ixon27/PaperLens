import { ChevronDown, Copy, MessageCircle, Plus, RotateCw, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { api } from '../api';
import { AiUsageNotice } from '../components/AiUsageNotice';
import { ChatBubble } from '../components/ChatBubbles';
import { ChatComposer } from '../components/ChatComposer';
import { ChatModelPicker } from '../components/ChatModelPicker';
import { smallBtnCls, smallGhostBtnCls, smallIconBtnCls } from '../components/Dialog';
import { isCancelled, JobBar, Spinner } from '../components/JobBar';
import { Markdown, PageChip } from '../components/Markdown';
import { ModelBadge } from '../components/ModelBadge';
import { splitSections } from '../components/SectionedMarkdown';
import { useCopy, useToast } from '../components/Toast';
import { useBackgroundResultView } from '../state/backgroundNotices';
import { usePaper } from '../state/paper';
import { useArtifact } from '../state/useArtifact';
import type { DiscussionRequest } from '../state/discussionRequests';
import { useJob, type JobHandle } from '../state/useJob';
import { useThreadChat } from '../state/useThreadChat';
import { useViewer } from '../state/viewer';
import { ALT_KEY } from '../labels';
import type { ChatItem, TermDto, ThreadDto } from '../types';
import type { ModelSpec } from '../../shared/models';

type SectionId = 'keywords' | 'tldr' | 'summary' | 'discussion';
type OpenState = Record<SectionId, boolean>;

const OPEN_KEY = 'pr.overview.open';
const DEFAULT_OPEN: OpenState = { keywords: false, tldr: true, summary: false, discussion: false };

function readOpen(): OpenState {
  const out = { ...DEFAULT_OPEN };
  try {
    const saved = JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}') as Record<string, unknown>;
    for (const id of Object.keys(DEFAULT_OPEN) as SectionId[]) {
      const v = saved[id];
      if (typeof v === 'boolean') out[id] = v;
    }
  } catch {
    // Ignore a corrupt preference.
  }
  return out;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Summary and optional reading tools share a scroll; the question box stays pinned below. */
export function OverviewPanel() {
  const { paper } = usePaper();
  const { tab, panelVisible, resultFocus, takeResultFocus } = useViewer();
  const [open, setOpenState] = useState(readOpen);
  const reveal = useCallback((id: SectionId) => {
    setOpenState((state) => state[id] ? state : { ...state, [id]: true });
  }, []);
  const setOpen = useCallback((id: SectionId, on: boolean) => {
    setOpenState((state) => ({ ...state, [id]: on }));
    localStorage.setItem(OPEN_KEY, JSON.stringify({ ...readOpen(), [id]: on }));
  }, []);
  const revealKeywords = useCallback(() => reveal('keywords'), [reveal]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inView = panelVisible && tab === 'overview';
  useBackgroundResultView({ kind: 'tool', tool: 'summary' }, inView && (open.tldr || open.summary), paper.id);
  useBackgroundResultView({ kind: 'tool', tool: 'keywords' }, inView && open.keywords, paper.id);

  useLayoutEffect(() => {
    if (!inView || (resultFocus?.tool !== 'summary' && resultFocus?.tool !== 'keywords')) return;
    const section = resultFocus.tool === 'keywords' ? 'keywords' : 'tldr';
    reveal(section);
    if (section === 'tldr') reveal('summary');
    const heading = scrollRef.current?.querySelector<HTMLButtonElement>(`#overview-${section}`);
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: 'start', inline: 'nearest' });
    takeResultFocus(resultFocus.nonce);
  }, [inView, resultFocus, reveal, takeResultFocus]);
  /** Follow the streaming answer; set by sending, cleared when the reader scrolls up. */
  const stickRef = useRef(false);
  const onActivity = useCallback(() => {
    reveal('discussion');
    stickRef.current = true;
  }, [reveal]);
  const talk = useDiscussion(onActivity);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [talk.chat.items, talk.requests]);

  return (
    <div className="flex h-full flex-col">
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-1"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <SummarySections open={open} setOpen={setOpen} />
        <KeywordsSection open={open.keywords} inView={inView} onOpenChange={(on) => setOpen('keywords', on)} onFocusRequest={revealKeywords} />
        <DiscussionSection talk={talk} open={open.discussion} onOpenChange={(on) => setOpen('discussion', on)} />
        <details className="mx-3 my-2 text-[12px] text-fg-muted">
          <summary className="w-fit cursor-pointer rounded px-1 py-1">AI 사용 안내</summary>
          <AiUsageNotice
            profile="quick"
            detail="요약과 핵심 용어는 각각 AI 버튼을 눌렀을 때만 생성하며, 작업마다 기본 1회 요청합니다. 저장된 결과를 보거나 분야를 확인할 때는 생성하지 않습니다. 토론에서 모델을 따로 선택하면 그 토론에만 적용됩니다. 저장된 요약에는 생성에 사용한 모델이 표시됩니다."
          />
        </details>
      </div>
      <ChatComposer
        className="m-3 shrink-0 rounded-[18px] border border-line bg-raised px-3 pt-2 pb-2 transition-colors focus-within:border-line-strong"
        textareaClassName="max-h-40"
        rows={2}
        placeholder="무엇이든 질문하세요 (Shift+Enter 줄바꿈)"
        busy={talk.chat.busy}
        sendDisabled={talk.sendDisabled}
        draft={{ value: talk.draft, onChange: talk.setDraft }}
        onSubmit={talk.ask}
        onStop={talk.chat.stop}
        picker={
          <ChatModelPicker
            placement="up"
            value={talk.currentThread ? talk.currentThread.model : talk.pendingModel}
            disabled={talk.sendDisabled}
            onChange={(m) => void talk.changeModel(m)}
          />
        }
      />
    </div>
  );
}

function OverviewSection({
  id,
  title,
  disabled = false,
  open,
  onOpenChange,
  actions,
  notice,
  sectionRef,
  children,
}: {
  id: SectionId;
  title: string;
  open: boolean;
  disabled?: boolean;
  onOpenChange(on: boolean): void;
  actions?: ReactNode;
  notice?: ReactNode;
  sectionRef?: RefObject<HTMLElement>;
  children: ReactNode;
}) {
  return (
    <section ref={sectionRef} aria-labelledby={`overview-${id}`} className="scroll-mt-1">
      <div className="flex h-10 items-center gap-1.5 px-3">
        <button
          id={`overview-${id}`}
          className="flex min-w-0 items-center gap-1.5 rounded-md py-1 pr-1 text-left"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => onOpenChange(!open)}
        >
          <ChevronDown size={14} className={`shrink-0 text-fg-muted transition-transform duration-200 ${open ? '' : '-rotate-90'}`} />
          <span className="truncate text-[14px] font-semibold text-fg">{title}</span>
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">{actions}</div>
      </div>
      {notice && <div className="space-y-2 px-4 pb-2">{notice}</div>}
      <div className="pr-accordion" data-open={open || undefined}>
        <div
          ref={(el) => {
            if (el) el.inert = !open;
          }}
        >
          <div className="px-4 pb-4">{children}</div>
        </div>
      </div>
    </section>
  );
}

function RetryNotice({ children, onRetry, disabled = false, label = '다시 시도' }: {
  children: ReactNode;
  onRetry(): void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <div className="flex items-center gap-2 text-[13px] text-danger" role="alert">
      <span className="min-w-0 flex-1">{children}</span>
      <button className={`${smallBtnCls} shrink-0`} disabled={disabled} onClick={onRetry}>{label}</button>
    </div>
  );
}

interface OverviewGeneration {
  h: JobHandle;
  start(): Promise<void>;
  startError: string | null;
  starting: boolean;
}

function useOverviewGeneration(kind: 'summary' | 'keywords', reload: () => Promise<void>): OverviewGeneration {
  const { paper } = usePaper();
  const h = useJob(kind, { onFinish: (job) => { if (job.status === 'done') void reload(); } });
  const posting = useRef(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const start = useCallback(async () => {
    if (posting.current) return;
    posting.current = true;
    setStarting(true);
    setStartError(null);
    try {
      const { jobId } = await api<{ jobId: string }>(`/api/papers/${paper.id}/${kind}`, { method: 'POST' });
      h.attach(jobId);
    } catch (e) {
      setStartError((e as Error).message);
    } finally {
      posting.current = false;
      setStarting(false);
    }
  }, [paper.id, kind, h.attach]);
  return { h, start, startError, starting };
}

function GenerationNotice({ label, generation }: {
  label: string;
  generation: OverviewGeneration;
}) {
  const { h, start, startError, starting } = generation;
  const cancelled = isCancelled(h.job);
  const failure = !starting && !h.running && (startError || (h.job?.status === 'error' && !cancelled ? h.job.error || `${label} 생성에 실패했습니다.` : null));
  return (
    <>
      {h.loadError && (
        <RetryNotice onRetry={h.retryLoad} label="상태 다시 불러오기">{label} 작업 상태를 불러오지 못했습니다. {h.loadError}</RetryNotice>
      )}
      {starting && <Spinner text={`${label} 생성 준비 중…`} />}
      {h.running && <JobBar job={h.job} onCancel={() => void h.cancel()} label={`${label} 생성 중…`} />}
      {failure && (
        <RetryNotice onRetry={() => void start()} label="AI 생성 다시 시도" disabled={!h.loaded}>{label}: {failure}</RetryNotice>
      )}
      {!starting && !failure && cancelled && (
        <div className="flex items-center gap-2 text-[13px] text-fg-muted">
          <span className="min-w-0 flex-1">{label} 생성을 멈췄습니다.</span>
          <button className={smallBtnCls} disabled={!h.loaded} onClick={() => void start()}>AI로 다시 만들기</button>
        </div>
      )}
    </>
  );
}

/** Clips long content to `maxPx` with a fade and a 더 보기 toggle. */
function Clamp({ maxPx, children, revealOnFocus = false }: { maxPx: number; children: ReactNode; revealOnFocus?: boolean }) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const measure = () => setOver(el.scrollHeight > maxPx + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [maxPx]);

  const clipped = over && !expanded;
  return (
    <div>
      <div
        className="relative overflow-hidden"
        style={clipped ? { maxHeight: maxPx } : undefined}
        onFocusCapture={revealOnFocus && clipped ? (event) => {
          const chip = event.target;
          if (!chip.matches('button[aria-haspopup="dialog"]')) return;
          const clip = event.currentTarget;
          const target = chip.getBoundingClientRect();
          const bounds = clip.getBoundingClientRect();
          // The browser can scroll an overflow:hidden box itself when focus enters it.
          if (clip.scrollTop || target.bottom > bounds.bottom - 48) {
            clip.scrollTop = 0;
            setExpanded(true);
            requestAnimationFrame(() => {
              if (document.activeElement === chip) chip.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            });
          }
        } : undefined}
      >
        <div ref={innerRef}>{children}</div>
        {clipped && (
          <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-12" style={{ background: 'linear-gradient(to bottom, transparent, var(--pr-surface))' }} />
        )}
      </div>
      {over && (
        <button className={`${smallGhostBtnCls} mt-1 -ml-2`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? (
            <>
              <X size={12} />
              간략히 보기
            </>
          ) : (
            '더 보기'
          )}
        </button>
      )}
    </div>
  );
}

// ---------- 키워드 사전 ----------

const HOVER_MS = 150;

function KeywordsSection({ open, inView, onOpenChange, onFocusRequest }: { open: boolean; inView: boolean; onOpenChange(on: boolean): void; onFocusRequest(): void }) {
  const { paper } = usePaper();
  const { termsVersion, keywordsFocus } = useViewer();
  const toast = useToast();
  const copy = useCopy();
  const [terms, setTerms] = useState<TermDto[] | null>(null);
  const [termsLoading, setTermsLoading] = useState(true);
  const [termsError, setTermsError] = useState<string | null>(null);
  const termLoad = useRef<AbortController | null>(null);
  const [popup, setPopup] = useState<{ term: TermDto; trigger: HTMLButtonElement; active: boolean } | null>(null);
  const popupId = useId();
  const timers = useRef<{ open?: ReturnType<typeof setTimeout>; close?: ReturnType<typeof setTimeout> }>({});
  const sectionRef = useRef<HTMLElement>(null);
  const focusSeen = useRef(0);

  const reload = useCallback(async () => {
    termLoad.current?.abort();
    const ac = new AbortController();
    termLoad.current = ac;
    setTermsLoading(true);
    setTermsError(null);
    try {
      const next = await api<TermDto[]>(`/api/papers/${paper.id}/terms`, { signal: ac.signal });
      if (termLoad.current === ac) setTerms(next);
    } catch (e) {
      if (termLoad.current === ac) setTermsError((e as Error).message);
    } finally {
      if (termLoad.current === ac) {
        termLoad.current = null;
        setTermsLoading(false);
      }
    }
  }, [paper.id]);
  useEffect(() => {
    void reload();
    return () => {
      termLoad.current?.abort();
      termLoad.current = null;
    };
  }, [reload, termsVersion]);

  const generation = useOverviewGeneration('keywords', reload);
  const { h: kw, start, startError, starting } = generation;

  // 키워드 사전에서 보기 (TermCard).
  useEffect(() => {
    if (keywordsFocus === focusSeen.current) return;
    focusSeen.current = keywordsFocus;
    onFocusRequest();
    sectionRef.current?.scrollIntoView({ block: 'start' });
  }, [keywordsFocus, onFocusRequest]);

  const clearTimers = useCallback(() => {
    clearTimeout(timers.current.open);
    clearTimeout(timers.current.close);
  }, []);
  const dismiss = useCallback(() => {
    clearTimers();
    setPopup(null);
  }, [clearTimers]);
  const preview = (term: TermDto, trigger: HTMLButtonElement) => {
    if (popup?.active) return;
    clearTimers();
    timers.current.open = setTimeout(() => setPopup({ term, trigger, active: false }), HOVER_MS);
  };
  const hideSoon = () => {
    if (popup?.active) return;
    clearTimers();
    timers.current.close = setTimeout(() => setPopup(null), HOVER_MS);
  };
  useEffect(() => clearTimers, [clearTimers]);
  useEffect(() => {
    dismiss();
  }, [open, inView, paper.id, dismiss]);
  useEffect(() => {
    if (!popup) return;
    const onDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !popup.trigger.parentElement?.contains(event.target)) dismiss();
    };
    const onScroll = (event: Event) => {
      if (!popup.active && event.target instanceof Node && event.target.contains(popup.trigger)) dismiss();
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [popup, dismiss]);

  const remove = async (t: TermDto) => {
    try {
      await api(`/api/terms/${t.id}`, { method: 'DELETE' });
      if (popup?.trigger.parentElement?.contains(document.activeElement)) {
        sectionRef.current?.querySelector<HTMLButtonElement>('#overview-keywords')?.focus({ preventScroll: true });
      }
      setPopup((current) => current?.term.id === t.id ? null : current);
      await reload();
      toast('삭제했습니다');
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    }
  };

  const copyAll = () => copy((terms ?? []).map((t) => `${t.term}${t.ko && t.ko !== t.term ? ` (${t.ko})` : ''}: ${t.definition}`).join('\n'));
  const hasCoreTerms = terms?.some((t) => t.source === 'auto');
  const regenerate = () => {
    if (confirm('AI로 핵심 용어를 다시 만들까요? 직접 찾은 용어는 그대로 둡니다.')) void start();
  };
  const generating = starting || kw.running;
  const showGeneration = generating || !!kw.loadError || !!startError || kw.job?.status === 'error';

  return (
    <OverviewSection
      id="keywords"
      title="키워드 사전"
      open={open}
      onOpenChange={onOpenChange}
      sectionRef={sectionRef}
      notice={(termsError || showGeneration) && (
        <>
          {termsError && <RetryNotice onRetry={() => void reload()} label="다시 불러오기">용어를 불러오지 못했습니다. {termsError}</RetryNotice>}
          <GenerationNotice label="핵심 용어" generation={generation} />
        </>
      )}
      actions={
        <>
          <button className={smallIconBtnCls} aria-label="키워드 사전 복사" title="복사" disabled={!terms?.length} onClick={copyAll}>
            <Copy size={14} />
          </button>
          {hasCoreTerms ? (
            <button className={smallIconBtnCls} aria-label="AI로 핵심 용어 다시 만들기" title="AI로 핵심 용어 다시 만들기" disabled={generating || !kw.loaded} onClick={regenerate}>
              <RotateCw size={14} />
            </button>
          ) : terms !== null && !termsLoading && !termsError && !showGeneration && (
            <button className={smallBtnCls} disabled={!kw.loaded} onClick={() => void start()}>AI로 핵심 용어 만들기</button>
          )}
        </>
      }
    >
      {termsLoading && terms === null && !showGeneration && <Spinner text="용어를 불러오는 중…" />}
      {terms !== null && !terms.length && !termsLoading && !termsError && !showGeneration && (
        <p className="text-[12.5px] leading-relaxed text-fg-muted">
          PDF나 번역에서 용어를 드래그한 뒤 ‘용어’를 누르면 여기에 모입니다.
        </p>
      )}
      {!!terms?.length && (
        <Clamp maxPx={88} revealOnFocus>
          <ul className="flex flex-wrap gap-1.5">
            {terms.map((t) => {
              const shown = inView && open && popup?.term.id === t.id ? popup : null;
              return (
                <li
                  key={t.id}
                  className="min-w-0 max-w-full"
                  onPointerLeave={hideSoon}
                  onBlur={(event) => {
                    if (shown?.active && !event.currentTarget.contains(event.relatedTarget)) dismiss();
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Escape' || !shown) return;
                    event.stopPropagation();
                    dismiss();
                    shown.trigger.focus({ preventScroll: true });
                  }}
                >
                  <button
                    className="h-8 max-w-full truncate rounded-full bg-sunken px-3 text-[13px] text-fg transition-colors duration-150 hover:bg-hover focus-visible:outline-offset-[-2px]"
                    aria-haspopup="dialog"
                    aria-expanded={!!shown}
                    aria-controls={shown ? popupId : undefined}
                    onPointerEnter={(event) => {
                      if (event.pointerType === 'mouse') preview(t, event.currentTarget);
                    }}
                    onPointerLeave={hideSoon}
                    onClick={(event) => {
                      clearTimers();
                      setPopup(shown?.active ? null : { term: t, trigger: event.currentTarget, active: true });
                    }}
                  >
                    {t.term}
                  </button>
                  {shown && <KeywordPopover
                    id={popupId}
                    term={t}
                    trigger={shown.trigger}
                    active={shown.active}
                    onEnter={clearTimers}
                    onDelete={() => void remove(t)}
                  />}
                </li>
              );
            })}
          </ul>
        </Clamp>
      )}
    </OverviewSection>
  );
}

function KeywordPopover({ id, term, trigger, active, onEnter, onDelete }: {
  id: string;
  term: TermDto;
  trigger: HTMLButtonElement;
  active: boolean;
  onEnter(): void;
  onDelete(): void;
}) {
  const { jumpToPage } = useViewer();
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const h = el.offsetHeight;
      const top = rect.bottom + 6 + h <= innerHeight - 8 ? rect.bottom + 6 : rect.top - 6 - h;
      el.style.top = `${clamp(top, 8, Math.max(8, innerHeight - h - 8))}px`;
      el.style.left = `${clamp(rect.left, 8, Math.max(8, innerWidth - el.offsetWidth - 8))}px`;
    };
    place();
    const resize = new ResizeObserver(place);
    resize.observe(el);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [trigger]);
  useLayoutEffect(() => {
    if (active) ref.current?.focus({ preventScroll: true });
  }, [active]);

  // Keep the fixed card beside its trigger in DOM order: Tab goes to its actions,
  // then continues with the dictionary instead of jumping to the end of the app.
  return (
    <div
      id={id}
      ref={ref}
      tabIndex={-1}
      role="dialog"
      aria-label={term.term}
      aria-describedby={`${id}-definition`}
      className="pr-tip fixed z-[80] max-h-[calc(100dvh-16px)] w-[320px] max-w-[calc(100vw-16px)] overflow-auto rounded-xl border border-line bg-raised p-3 shadow-pop"
      onPointerEnter={onEnter}
    >
      <div>
        <span className="text-[14px] font-semibold text-fg">{term.term}</span>
        {term.ko !== term.term && <span className="ml-1.5 text-[13px] text-accent">{term.ko}</span>}
      </div>
      <p id={`${id}-definition`} className="mt-1 text-[13px] leading-relaxed text-fg">{term.definition}</p>
      {term.inPaper && (
        <p className="mt-1.5 text-[12.5px] leading-relaxed text-fg-muted">
          <span className="font-medium">이 논문에서</span> {term.inPaper}
        </p>
      )}
      <div className="mt-2 flex items-center gap-2">
        {term.page !== null && <PageChip page={term.page} onJump={jumpToPage} />}
        <span className="min-w-0 flex-1 truncate">
          <ModelBadge by={term.by} />
        </span>
        <button className={smallIconBtnCls} aria-label={`${term.term} 삭제`} title="삭제" onClick={onDelete}>
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

// ---------- 3줄 요약 · 요약 ----------

/** The summary's `#### 3줄 요약` body, and every other section re-joined. */
function splitSummary(md: string): { tldr: string; rest: string } {
  const sections = splitSections(md);
  const tldr = sections.find((s) => s.title?.startsWith('3줄 요약'));
  const rest = sections
    .filter((s) => s !== tldr && s.body.trim())
    .map((s) => (s.title ? `#### ${s.title}\n\n${s.body}` : s.body))
    .join('\n\n')
    .trim();
  return { tldr: tldr?.body ?? '', rest };
}

function SummarySections({ open, setOpen }: { open: OpenState; setOpen(id: SectionId, on: boolean): void }) {
  const { paper } = usePaper();
  const { artifact, error, load } = useArtifact(paper.id, 'summary');
  const copy = useCopy();
  const generation = useOverviewGeneration('summary', load);
  const { h, start, startError, starting } = generation;

  const source = (h.running && h.text) || artifact?.content || '';
  const { tldr, rest } = useMemo(() => splitSummary(source), [source]);
  const generating = starting || h.running;
  const showGeneration = generating || !!h.loadError || !!startError || h.job?.status === 'error';

  const regenerate = () => {
    if (confirm('AI로 요약을 다시 만들까요?')) void start();
  };
  const copyAction = (label: string, body: string) => (
    <button className={smallIconBtnCls} aria-label={`${label} 복사`} title="복사" disabled={!body || h.running} onClick={() => copy(body)}>
      <Copy size={14} />
    </button>
  );

  let status: ReactNode = null;
  if (!generating && !error && !showGeneration) {
    if (artifact === undefined) {
      status = <Spinner text="요약을 불러오는 중…" />;
    } else if (artifact === null) {
      status = <p className="text-[13px] text-fg-muted">저장된 요약이 없습니다.</p>;
    } else if (!tldr) {
      status = <p className="text-[13px] text-fg-muted">{rest ? '저장된 3줄 요약이 없습니다. 아래에서 자세한 요약을 펼쳐 보세요.' : '저장된 3줄 요약이 없습니다.'}</p>;
    }
  }
  const badge = artifact && !h.running && (
    <div className="mt-2 text-right">
      <ModelBadge by={artifact.by} />
    </div>
  );

  return (
    <>
      <OverviewSection
        id="tldr"
        title="3줄 요약"
        open={open.tldr}
        onOpenChange={(on) => setOpen('tldr', on)}
        actions={
          <>
            {copyAction('3줄 요약', tldr)}
            {artifact ? (
              <button className={smallIconBtnCls} aria-label="AI로 요약 다시 만들기" title="AI로 요약 다시 만들기" disabled={generating || !h.loaded} onClick={regenerate}>
                <RotateCw size={14} />
              </button>
            ) : artifact === null && !showGeneration && (
              <button className={smallBtnCls} disabled={!h.loaded} onClick={() => void start()}>AI로 요약 만들기</button>
            )}
          </>
        }
        notice={(error || showGeneration) && (
          <>
            {error && <RetryNotice label="다시 불러오기" onRetry={() => void load()}>요약을 불러오지 못했습니다. {error.message}</RetryNotice>}
            <GenerationNotice label="요약" generation={generation} />
          </>
        )}
      >
        {tldr ? <Markdown text={tldr} /> : status}
        {tldr && badge}
      </OverviewSection>
      <OverviewSection
        id="summary"
        title="자세한 요약"
        open={!!rest && open.summary}
        disabled={!rest}
        onOpenChange={(on) => setOpen('summary', on)}
        actions={copyAction('자세한 요약', rest)}
        notice={!rest && artifact !== undefined && !generating && !error && <p className="text-[13px] text-fg-muted">저장된 자세한 요약이 없습니다.</p>}
      >
        {rest && <Clamp maxPx={320}><Markdown text={rest} /></Clamp>}
        {rest && badge}
      </OverviewSection>
    </>
  );
}

// ---------- 토론 ----------

type Discussion = ReturnType<typeof useDiscussion>;

/** The paper's discussion threads (not explanation cards) and the PDF's 설명·질문 requests. `onActivity` runs on every send. */
function useDiscussion(onActivity: () => void) {
  const { paper } = usePaper();
  const { discussion, dispatchDiscussion, requestAsk } = useViewer();
  const { destination: currentId, entries: requests } = discussion;
  const toast = useToast();
  const [threads, setThreads] = useState<ThreadDto[] | null>(null);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const [listAttempt, retryThreads] = useState(0);
  const [pendingModel, setPendingModel] = useState<ModelSpec | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [managing, setManaging] = useState(false);
  const operation = useRef(false);
  const activeRequest = useRef<number | null>(null);
  const chat = useThreadChat((t) => setThreads((list) => list && list.map((x) => (x.id === t.id ? t : x))));
  const { load, clear, send, busy, loading, loadError } = chat;
  const selectThread = useCallback((id: string | null) => {
    dispatchDiscussion({ type: 'select', id });
    if (id === null) clear();
    else void load(id).catch(() => { /* useThreadChat exposes the latest load error */ });
  }, [dispatchDiscussion, clear, load]);

  useEffect(() => {
    const ac = new AbortController();
    setThreadsError(null);
    void api<ThreadDto[]>(`/api/papers/${paper.id}/threads`, { signal: ac.signal }).then((list) => {
      if (ac.signal.aborted) return;
      setThreads(list);
      selectThread(list[0]?.id ?? null);
    }).catch((e: unknown) => {
      if (!ac.signal.aborted) setThreadsError((e as Error).message);
    });
    return () => ac.abort();
  }, [paper.id, listAttempt, selectThread]);

  const createThread = useCallback(async (fromDraft: boolean) => {
    const t = await api<ThreadDto>(`/api/papers/${paper.id}/threads`, { method: 'POST', json: { model: pendingModel } });
    setThreads((list) => [t, ...(list ?? [])]);
    dispatchDiscussion({ type: 'select', id: t.id, fromDraft });
    if (fromDraft) {
      setDrafts((previous) => {
        if (!previous['']) return previous;
        const { '': draft, ...rest } = previous;
        return { ...rest, [t.id]: draft };
      });
    }
    return t.id;
  }, [dispatchDiscussion, paper.id, pendingModel]);

  const next = requests.find((request) => request.status === 'queued');
  const currentThread = threads?.find((t) => t.id === currentId) ?? null;
  const locked = busy || managing || next !== undefined;
  const sendDisabled = locked || loading || loadError !== null || threads === null;
  const draftKey = currentId ?? '';

  // First persist the request in the viewer, then issue it against its captured destination.
  // The ref also protects the effect against overlapping renders before React publishes `busy`.
  useEffect(() => {
    if (!next || next.destination === undefined || threads === null || busy || activeRequest.current !== null || operation.current) return;
    const { nonce, ask, destination } = next;
    if (destination !== null && !threads.some((thread) => thread.id === destination)) {
      dispatchDiscussion({ type: 'finish', nonce, error: '받을 토론이 삭제되었습니다.' });
      return;
    }
    if (currentId !== destination) {
      selectThread(destination);
      return;
    }
    if (loading || loadError !== null) return;
    activeRequest.current = nonce;
    dispatchDiscussion({ type: 'start', nonce });
    onActivity();
    void send(destination ?? (() => createThread(true)), ask, { retainFailure: false }).then((error) => {
      activeRequest.current = null;
      dispatchDiscussion({ type: 'finish', nonce, error });
    });
  }, [next, threads, busy, managing, currentId, loading, loadError, createThread, dispatchDiscussion, onActivity, selectThread, send]);

  useEffect(() => {
    if (next) onActivity();
  }, [next, onActivity]);

  const manage = async (work: () => Promise<void>) => {
    if (locked || operation.current) return;
    operation.current = true;
    setManaging(true);
    try {
      await work();
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    } finally {
      operation.current = false;
      setManaging(false);
    }
  };

  return {
    threads, threadsError, currentId, currentThread, pendingModel, chat, requests, locked, sendDisabled,
    retryThreads: () => retryThreads((a) => a + 1),
    reloadMessages: () => { if (currentId) selectThread(currentId); },
    selectThread: (id: string) => { if (!locked && !operation.current) selectThread(id); },
    retryRequest: (request: DiscussionRequest) => dispatchDiscussion({
      type: 'retry',
      nonce: request.nonce,
      destination: request.destination && !threads?.some((thread) => thread.id === request.destination) ? currentId : undefined,
    }),
    dismissRequest: (nonce: number) => dispatchDiscussion({ type: 'dismiss', nonce }),
    draft: drafts[draftKey] ?? '',
    setDraft: (value: string) => setDrafts((previous) => ({ ...previous, [draftKey]: value })),
    ask: (question: string) => requestAsk({ action: 'ask', question }),
    changeModel: (model: ModelSpec | null) => manage(async () => {
      if (!currentThread) setPendingModel(model);
      else {
        const t = await api<ThreadDto>(`/api/threads/${currentThread.id}`, { method: 'PATCH', json: { model } });
        setThreads((list) => list && list.map((x) => (x.id === t.id ? t : x)));
      }
    }),
    newThread: () => manage(async () => {
      await createThread(currentId === null);
      clear();
    }),
    deleteThread: () => manage(async () => {
      if (!currentId || !confirm('이 토론을 지울까요?')) return;
      await api(`/api/threads/${currentId}`, { method: 'DELETE' });
      const rest = (threads ?? []).filter((t) => t.id !== currentId);
      setThreads(rest);
      selectThread(rest[0]?.id ?? null);
    }),
  };
}

const threadText = (items: ChatItem[]) =>
  items
    .filter((m) => m.content && !m.streaming && !m.error)
    .map((m) => {
      const quote = m.quote ? `\n${m.quote.split('\n').map((line) => `> ${line}`).join('\n')}` : '';
      return `**${m.role === 'user' ? '나' : 'AI'}**: ${m.content}${m.page === null ? '' : ` (p.${m.page})`}${quote}`;
    })
    .join('\n\n');

function DiscussionSection({ talk, open, onOpenChange }: { talk: Discussion; open: boolean; onOpenChange(on: boolean): void }) {
  const { jumpToPage } = useViewer();
  const copy = useCopy();
  const { threads, currentId, chat, locked, requests } = talk;

  return (
    <OverviewSection
      id="discussion"
      title="토론"
      open={open}
      onOpenChange={onOpenChange}
      notice={(talk.threadsError || chat.loadError || (!open && requests.length > 0)) && (
        <>
          {talk.threadsError && <RetryNotice onRetry={talk.retryThreads}>토론 목록을 불러오지 못했습니다. {talk.threadsError}</RetryNotice>}
          {chat.loadError && <RetryNotice onRetry={talk.reloadMessages}>메시지를 불러오지 못했습니다. {chat.loadError}</RetryNotice>}
          {!open && !!requests.length && (
            <button className={smallGhostBtnCls} onClick={() => onOpenChange(true)}>
              {requests.some((request) => request.status === 'failed') ? '실패한 토론 요청 확인' : '진행 중인 토론 요청 확인'}
            </button>
          )}
        </>
      )}
      actions={
        <>
          <button className={smallIconBtnCls} aria-label="토론 복사" title="복사" disabled={locked || chat.loading || !!chat.loadError || !chat.items.some((m) => m.content)} onClick={() => copy(threadText(chat.items))}>
            <Copy size={14} />
          </button>
          <button className={smallIconBtnCls} aria-label="새 토론" title="새 토론" disabled={locked || threads === null} onClick={() => void talk.newThread()}>
            <Plus size={15} />
          </button>
        </>
      }
    >
      <div className="flex items-center gap-1">
        <div className="relative min-w-0 flex-1">
          <MessageCircle size={14} aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-muted" />
          <select
            aria-label="토론 선택"
            className="pr-input truncate pl-8"
            value={currentId ?? ''}
            disabled={locked || !threads?.length}
            onChange={(e) => talk.selectThread(e.target.value)}
          >
            {!threads?.length && <option value="">{threads === null ? '토론 목록을 확인하는 중' : '새 토론'}</option>}
            {threads?.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
          </select>
          <ChevronDown size={14} aria-hidden className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-fg-muted" />
        </div>
        {currentId && (
          <button className={smallIconBtnCls} aria-label="토론 삭제" title="토론 삭제" disabled={locked} onClick={() => void talk.deleteThread()}>
            <Trash2 size={14} />
          </button>
        )}
      </div>
      {chat.loading || (threads === null && !talk.threadsError) ? (
        <Spinner text="토론을 불러오는 중…" />
      ) : !chat.items.length ? (
        threads !== null && !chat.loadError && !requests.length && (
          <p className="mt-3 text-[13px] leading-relaxed text-fg-muted">
            논문에 대해 물어보세요. PDF에서 글을 선택해 설명·질문을 누르거나, {ALT_KEY} 드래그로 고른 영역에서 설명을 눌러도 됩니다.
          </p>
        )
      ) : (
        <ul className="mt-3 flex flex-col gap-4">
          {chat.items.map((m) => (
            <ChatBubble key={m.id} m={m} onJump={jumpToPage} />
          ))}
        </ul>
      )}
      {!!requests.length && (
        <ol className="mt-3 space-y-2" aria-label="토론 요청">
          {requests.map((request) => (
            <li key={request.nonce} className="rounded-lg border border-line bg-sunken px-3 py-2 text-[12px] text-fg-muted">
              <RequestStatus request={request} talk={talk} onJump={jumpToPage} />
            </li>
          ))}
        </ol>
      )}
    </OverviewSection>
  );
}

function RequestStatus({ request, talk, onJump }: { request: DiscussionRequest; talk: Discussion; onJump(n: number): void }) {
  const { ask, destination, status } = request;
  const thread = talk.threads?.find((t) => t.id === destination);
  const target = thread?.title ?? (destination === null ? '새 토론' : destination === undefined ? '토론 확인 중' : '삭제된 토론');
  const label = ask.question || (ask.action === 'figure' ? '그림 설명 요청' : '설명 요청');
  return (
    <>
      <p className="font-medium" role={status === 'failed' ? 'alert' : 'status'}>
        {target} · {status === 'failed' ? `실패: ${request.error}` : status === 'sending' ? '생성 중…' : '대기 중'}
        {status !== 'sending' && ask.page !== undefined && <PageChip page={ask.page} onJump={onJump} />}
      </p>
      {status !== 'sending' && (
        <>
          <p className="whitespace-pre-wrap break-words text-fg">{label}</p>
          {ask.quote && <details className="mt-1"><summary className="cursor-pointer">선택한 인용문</summary><blockquote className="whitespace-pre-wrap break-words">{ask.quote}</blockquote></details>}
          {ask.imageDataUrl && <img className="mt-1 max-h-16 max-w-full rounded" src={ask.imageDataUrl} alt="선택한 그림" />}
        </>
      )}
      {status !== 'sending' && (
        <div className="mt-1 flex gap-2">
          {status === 'failed' && (
            <button className={smallBtnCls} disabled={talk.threads === null} onClick={() => talk.retryRequest(request)}>
              {destination && !thread ? '현재 토론으로 보내기' : '다시 시도'}
            </button>
          )}
          <button className={smallGhostBtnCls} onClick={() => talk.dismissRequest(request.nonce)}>요청 지우기</button>
        </div>
      )}
    </>
  );
}
