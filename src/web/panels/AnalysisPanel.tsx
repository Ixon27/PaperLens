import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ANALYSIS_PARTS, type AnalysisPartModels, type AnalysisStatusDto } from '../../shared/analysis';
import { computeCoverage } from '../../shared/coverage';
import { FIELD_LABELS, isFieldId, resolveField, type FieldId } from '../../shared/fields';
import type { MadeBy } from '../../shared/models';
import { api } from '../api';
import { AiUsageNotice } from '../components/AiUsageNotice';
import { primaryBtnCls, smallBtnCls, smallGhostBtnCls } from '../components/Dialog';
import { isCancelled, JobBar, Spinner } from '../components/JobBar';
import { Markdown } from '../components/Markdown';
import { ModelBadge } from '../components/ModelBadge';
import { SectionedMarkdown, type SectionNavigation } from '../components/SectionedMarkdown';
import { useToast } from '../components/Toast';
import { usePaper } from '../state/paper';
import { useViewer } from '../state/viewer';
import { useBackgroundResultView } from '../state/backgroundNotices';
import { useArtifact } from '../state/useArtifact';
import { useJob } from '../state/useJob';
import './AnalysisPanel.css';

const TOTAL = ANALYSIS_PARTS.length;
const isEngine = (v: unknown): v is MadeBy['engine'] => v === 'claude' || v === 'codex';

function legacyModel(meta: Record<string, unknown>): MadeBy | null {
  const by = meta.by as MadeBy | undefined;
  return by && isEngine(by.engine) ? by : isEngine(meta.engine) ? { engine: meta.engine } : null;
}

const fmtDate = (iso: string) => {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

function LoadError({ message, retry }: { message: string; retry(): void }) {
  return <p role="alert" className="px-1 text-[13px] text-danger">
    {message}{' '}<button type="button" className={smallGhostBtnCls} onClick={retry}>다시 불러오기</button>
  </p>;
}

function ModelDetails({ field, parts, by }: { field: FieldId | null; parts?: AnalysisPartModels; by?: MadeBy | null }) {
  if (!field && !parts && !by) return null;
  return <details className="px-1 text-[12px] text-fg-muted">
    <summary className="cursor-pointer">생성 정보</summary>
    <div className="mt-2 flex flex-col gap-1 pl-3">
      {field && <p>분야 · {FIELD_LABELS[field]}</p>}
      {parts ? ANALYSIS_PARTS.map((id) => {
        const model = parts[id];
        return model && <div key={id} className="flex items-baseline gap-2"><span>{id}번 부분</span><ModelBadge by={model} /></div>;
      }) : <ModelBadge by={by ?? null} />}
    </div>
  </details>;
}

interface GenerationProps {
  blockedReason?: string;
}

export function AnalysisPanel({ blockedReason }: GenerationProps) {
  const { paper } = usePaper();
  const { panelVisible, tab, resultFocus, takeResultFocus } = useViewer();
  const visible = panelVisible && tab === 'analysis';
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const flow = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (!visible || resultFocus?.tool !== 'analysis' || !heading.current) return;
    heading.current.scrollIntoView({ block: 'start' });
    heading.current.focus({ preventScroll: true });
    takeResultFocus(resultFocus.nonce);
  }, [visible, resultFocus, takeResultFocus]);
  return (
    <div key={paper.id} className="reader-analysis-panel">
      <div ref={setHost} className="reader-analysis-outline-host" />
      <div ref={setScroller} className="reader-analysis-scroll">
        <div ref={flow} className="mx-auto flex w-full max-w-[54rem] min-w-0 flex-col gap-4 p-4">
          <DeepAnalysisCard blockedReason={blockedReason} heading={heading} navigation={{ host, scroller, flow, active: visible }} />
          <AddonsCard blockedReason={blockedReason} />
        </div>
      </div>
    </div>
  );
}

function DeepAnalysisCard({ blockedReason, heading, navigation }: GenerationProps & { heading: RefObject<HTMLHeadingElement>; navigation: SectionNavigation }) {
  const { paper, blocks, reloadPaper } = usePaper();
  const { scrollToBlock, pdfMode, setPdfMode, compact } = useViewer();
  const toast = useToast();
  const path = `/api/papers/${encodeURIComponent(paper.id)}/analysis`;
  const [data, setData] = useState<AnalysisStatusDto>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [optionsOpened, setOptionsOpened] = useState(false);
  const statusRequest = useRef<AbortController | null>(null);
  const startRequest = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    statusRequest.current?.abort();
    const request = statusRequest.current = new AbortController();
    setLoading(true);
    setLoadError(null);
    try {
      const status = await api<AnalysisStatusDto>(path, { signal: request.signal });
      if (!request.signal.aborted) setData(status);
    } catch (e) {
      if (!request.signal.aborted) setLoadError((e as Error).message);
    } finally {
      if (!request.signal.aborted) {
        statusRequest.current = null;
        setLoading(false);
      }
    }
  }, [path]);
  useEffect(() => {
    void load();
    return () => {
      statusRequest.current?.abort();
      startRequest.current?.abort();
    };
  }, [load]);

  const h = useJob('analysis', {
    onFinish: () => {
      void load();
      void reloadPaper();
    },
  });
  const reportedActive = data?.job?.status === 'running' || data?.job?.status === 'queued' ? data.job.id : null;
  const { loaded, running, attach } = h;
  const jobId = h.job?.id;
  useEffect(() => {
    if (!reportedActive || !loaded || running) return;
    if (reportedActive !== jobId) attach(reportedActive);
    else if (!statusRequest.current) void load();
  }, [reportedActive, loaded, running, jobId, attach, load]);
  const displayedJob = running || loading || loadError || !data ? h.job : data.job;

  const saved = data?.saved;
  const draft = data?.draft;
  const savedCount = typeof saved?.meta.callsDone === 'number' ? saved.meta.callsDone : TOTAL;
  const legacyPartial = Boolean(saved && savedCount < TOTAL);
  const missing = TOTAL - (draft?.callsDone ?? 0);
  const content = saved?.content ?? draft?.content;
  const coverage = useMemo(() => blocks && content ? computeCoverage(blocks, content) : null, [blocks, content]);
  const ready = Boolean(data && !loading && !loadError && loaded && !running && !reportedActive && !starting && !blockedReason);
  const big = pdfMode === 'full-panel';

  const start = async (restart = false) => {
    if (!data || !ready || startRequest.current) return;
    if (restart && !confirm('이 초안을 버리고 처음부터 다시 분석할까요? 기존에 저장된 분석은 유지됩니다.')) return;
    if (!draft && saved && !legacyPartial && !confirm('다시 분석할까요? 새 분석이 모두 완료될 때까지 기존 분석은 유지됩니다.')) return;
    const request = startRequest.current = new AbortController();
    setStarting(true);
    setStartError(null);
    try {
      const { jobId } = await api<{ jobId: string }>(path, {
        method: 'POST', signal: request.signal, json: { expectedJobId: data.job?.id ?? null, restart },
      });
      if (!request.signal.aborted) attach(jobId);
    } catch (e) {
      if (!request.signal.aborted) {
        setStartError((e as Error).message);
        void load();
      }
    } finally {
      if (!request.signal.aborted) {
        startRequest.current = null;
        setStarting(false);
      }
    }
  };

  const startLabel = draft ? missing ? '남은 부분만 다시 시도' : '저장 다시 시도'
    : legacyPartial ? '처음부터 다시 분석' : saved ? '다시 분석' : '심층 분석 시작';
  const partModels = saved?.meta.partModels;
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-2xl border border-line bg-canvas/60 p-3">
      <header className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 px-1">
        <h3 ref={heading} tabIndex={-1} className="text-[15px] font-semibold text-fg">심층 분석</h3>
        {saved && (
          <span className={`text-[12px] ${legacyPartial ? 'text-warning' : 'text-fg-muted'}`}>
            {legacyPartial ? '저장된 일부 분석' : '저장된 분석'} · {savedCount}/{TOTAL} · {fmtDate(saved.updatedAt)}
          </span>
        )}
        {content && !compact && <button type="button" className={`${smallBtnCls} ml-auto`} onClick={() => setPdfMode(big ? 'split' : 'full-panel')}>
          {big ? 'PDF와 함께 보기' : '크게 읽기'}
        </button>}
      </header>
      {!data && loading && <Spinner text="분석을 불러오는 중…" />}
      {loadError && <LoadError message={`분석을 불러오지 못했습니다. ${loadError}`} retry={() => void load()} />}
      {h.loadError && <LoadError message={`분석 진행 상태를 불러오지 못했습니다. ${h.loadError}`} retry={h.retryLoad} />}
      {blockedReason && <p className="px-1 text-[13px] text-fg-muted">{blockedReason}</p>}
      {startError && <p role="alert" className="px-1 text-[13px] text-danger">{startError}</p>}
      {(running || displayedJob?.status === 'error') && (
        <div className="flex flex-col gap-2 rounded-lg border border-line px-3 py-2">
          <p className="text-[13px] font-medium text-fg">
            {running ? '분석 작성 중' : isCancelled(displayedJob) ? '분석 작성이 취소되었습니다' : '분석을 완료하지 못했습니다'}
            {saved && ' · 저장된 결과는 유지됩니다'}
          </p>
          <JobBar job={displayedJob} onCancel={() => void h.cancel().catch((e: Error) => toast(e.message, { tone: 'error' }))} />
          {running && h.text && (
            <details className="text-[12px] text-fg-muted">
              <summary className="cursor-pointer">작성 중인 초안 보기</summary>
              <Markdown text={h.text} />
            </details>
          )}
        </div>
      )}
      {data && !saved && !draft && !blockedReason && !running && (
        <p className="px-1 text-[13px] leading-relaxed text-fg-muted">
          {FIELD_LABELS[resolveField(paper.field, paper.fieldSuggested)]} 분야 틀로 Methods·Results·Discussion까지 자세히 풀어 씁니다.
          세 부분을 동시에 작성해 몇 분 걸립니다.
        </p>
      )}
      {legacyPartial && !draft && <p className="px-1 text-[12px] text-warning">이전 버전에서 저장한 일부 분석에는 완료된 부분의 구분이 없어 세 부분을 처음부터 작성합니다.</p>}
      {draft && <p className="px-1 text-[12px] text-warning">
        {saved ? '새 분석 초안' : '저장된 초안'} · {draft.callsDone}/{TOTAL}부분 완료{draft.callsDone > 0 && missing > 0 && !running ? ' · 완료된 부분은 다시 요청하지 않습니다.' : ''}
      </p>}
      {!blockedReason && !running && !reportedActive && data && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1">
          <button type="button" className={saved && !legacyPartial ? smallBtnCls : primaryBtnCls} disabled={!ready} onClick={() => void start()}>
            {starting ? '시작 중…' : startLabel}
          </button>
          <span className="text-[12px] text-fg-muted">{missing ? `기본 AI 요청 ${missing}회` : '추가 AI 요청 없음'}</span>
        </div>
      )}
      {!blockedReason && data && (
        <details className="px-1 text-[12px] text-fg-muted" onToggle={(e) => { if (e.currentTarget.open) setOptionsOpened(true); }}>
          <summary className="cursor-pointer">실행 모델 · 사용량 안내</summary>
          <div className="mt-2 flex flex-col items-start gap-2">
            {draft ? (
              <>
                <div>초안의 설정으로 이어서 작성합니다. <ModelBadge by={draft.requested} /></div>
                <p>응답 형식 보정 등으로 추가 요청이 발생할 수 있으며, 실제 사용량·비용을 예측하지 않습니다.</p>
                <button type="button" disabled={!ready} className={smallBtnCls} onClick={() => void start(true)}>초안을 버리고 처음부터 분석</button>
              </>
            ) : optionsOpened && <AiUsageNotice profile="heavy" requests={TOTAL} detail="세 부분을 병렬 작성합니다." />}
          </div>
        </details>
      )}
      {saved ? (
        <ModelDetails field={isFieldId(saved.meta.field) ? saved.meta.field : null}
          parts={partModels && typeof partModels === 'object' ? partModels as AnalysisPartModels : undefined}
          by={saved.by ?? legacyModel(saved.meta)} />
      ) : draft && draft.callsDone > 0 && <ModelDetails field={draft.field} parts={draft.partModels} />}
      {coverage && coverage.total > 0 && (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-1 text-[12px] text-fg-muted">
          <span>원문 섹션 {coverage.total}개 중 {coverage.covered}개 다룸 · 근거 {coverage.citations}회</span>
          {coverage.covered < coverage.total && (
            <details className="min-w-0">
              <summary className="cursor-pointer">빠진 섹션 {coverage.total - coverage.covered}개 보기</summary>
              <ul className="mt-1 flex flex-wrap gap-1">
                {coverage.sections.map((section) => {
                  if (section.covered) return null;
                  const block = blocks?.find((b) => b.idx === section.idx);
                  return block && (
                    <li key={section.idx}>
                      <button type="button" className={smallGhostBtnCls} onClick={() => scrollToBlock(block)}>
                        {block.page}쪽 · {section.title}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </details>
          )}
        </div>
      )}
      {content && <SectionedMarkdown key={saved?.updatedAt ?? 'draft'} text={content} navigation={navigation} />}
      {saved && draft?.content && (
        <details className="rounded-lg border border-line p-3">
          <summary className="cursor-pointer text-[13px] font-medium text-fg">저장된 새 초안 읽기 · {draft.callsDone}/{TOTAL}</summary>
          <div className="mt-3 flex flex-col gap-3">
            <ModelDetails field={draft.field} parts={draft.partModels} />
            <SectionedMarkdown text={draft.content} />
          </div>
        </details>
      )}
    </section>
  );
}

const ADDONS = [
  { id: 'gap', name: '연구 Gap 표', description: '기존에 몰랐던 것 → 이 논문이 채운 것 → 아직 남은 것을 표로 정리합니다.' },
  { id: 'critique', name: '논문 비평', description: '리뷰어 시선으로 강점·약점·대안 해석·재현성 위험을 짚습니다.' },
  { id: 'questions', name: '예상 질문', description: '랩미팅·저널클럽·디펜스에서 나올 질문과 모범답안을 만듭니다.' },
] as const;
type AddonId = (typeof ADDONS)[number]['id'];

function AddonsCard({ blockedReason }: GenerationProps) {
  const { paper } = usePaper();
  const { panelVisible, tab, resultFocus, takeResultFocus } = useViewer();
  const visible = panelVisible && tab === 'analysis';
  const [open, setOpen] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useBackgroundResultView({ kind: 'tool', tool: 'addons' }, visible && open, paper.id);
  const [visited, setVisited] = useState(false);
  useLayoutEffect(() => {
    if (!visible || resultFocus?.tool !== 'addons') return;
    if (!open) {
      setVisited(true);
      setOpen(true);
      return;
    }
    heading.current?.scrollIntoView({ block: 'start' });
    heading.current?.focus({ preventScroll: true });
    takeResultFocus(resultFocus.nonce);
  }, [open, visible, resultFocus, takeResultFocus]);
  return <details open={open} className="rounded-2xl border border-line bg-canvas/60 p-3" onToggle={(e) => {
    setOpen(e.currentTarget.open);
    if (e.currentTarget.open) setVisited(true);
  }}>
    <summary className="cursor-pointer px-1 text-fg"><h3 ref={heading} tabIndex={-1} className="inline text-[15px] font-semibold">추가 분석</h3></summary>
    {visited && <Addons blockedReason={blockedReason} />}
  </details>;
}

function Addons({ blockedReason }: GenerationProps) {
  const { paper } = usePaper();
  const toast = useToast();
  const gap = useArtifact(paper.id, 'addon-gap');
  const critique = useArtifact(paper.id, 'addon-critique');
  const questions = useArtifact(paper.id, 'addon-questions');
  const results = { gap, critique, questions };
  const [selected, setSelected] = useState<Set<AddonId>>(new Set());
  const [starting, setStarting] = useState(false);
  const startRequest = useRef<AbortController | null>(null);
  useEffect(() => () => startRequest.current?.abort(), []);

  const h = useJob('addons', {
    onFinish: () => {
      void gap.load();
      void critique.load();
      void questions.load();
    },
  });

  const start = async () => {
    if (blockedReason || h.running || startRequest.current) return;
    const ids = ADDONS.filter(({ id }) => selected.has(id)).map(({ id }) => id);
    if (!ids.length) return;
    if (ids.some((id) => results[id].artifact) && !confirm('선택한 항목 중 이미 있는 결과는 새로 바뀝니다. 계속할까요?')) return;
    const request = startRequest.current = new AbortController();
    setStarting(true);
    try {
      const { jobId } = await api<{ jobId: string }>(`/api/papers/${encodeURIComponent(paper.id)}/addons`, {
        method: 'POST', signal: request.signal, json: { ids },
      });
      if (!request.signal.aborted) h.attach(jobId);
    } catch (e) {
      if (!request.signal.aborted) toast((e as Error).message, { tone: 'error' });
    } finally {
      if (!request.signal.aborted) {
        startRequest.current = null;
        setStarting(false);
      }
    }
  };

  return (
    <div className="mt-3 flex flex-col gap-3 px-1">
      {blockedReason ? <p className="text-[13px] text-fg-muted">{blockedReason}</p>
        : <p className="text-[13px] text-fg-muted">필요한 분석만 골라 실행합니다. 항목마다 기본 AI 요청 1회가 추가됩니다.</p>}
      {h.loadError && <LoadError message={`추가 분석 진행 상태를 불러오지 못했습니다. ${h.loadError}`} retry={h.retryLoad} />}
      {ADDONS.map(({ id, name, description }) => {
        const { artifact, error, load } = results[id];
        return (
          <div key={id} className="flex flex-col gap-1">
            <label className="flex items-start gap-2 text-[13px] text-fg">
              <input type="checkbox" className="mt-1" checked={selected.has(id)} disabled={!!blockedReason || h.running || starting}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setSelected((current) => {
                    const next = new Set(current);
                    if (checked) next.add(id);
                    else next.delete(id);
                    return next;
                  });
                }} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-semibold">{name}</span>
                <span className="text-fg-muted">{description}</span>
                {artifact ? <span className="flex flex-wrap items-center gap-1.5 text-[12px] text-fg-dim">
                  <span>완료 · {fmtDate(artifact.updatedAt)}</span><ModelBadge by={artifact.by} />
                </span> : artifact === null && <span className="text-[12px] text-fg-dim">없음</span>}
              </span>
            </label>
            {error && <LoadError message={`${name}을 불러오지 못했습니다. ${error.message}`} retry={() => void load()} />}
          </div>
        );
      })}
      {!blockedReason && <div>
        <button type="button" className={primaryBtnCls}
          disabled={!selected.size || h.running || starting || !h.loaded || [...selected].some((id) => results[id].artifact === undefined)}
          onClick={() => void start()}>
          선택한 분석 시작
        </button>
      </div>}
      <JobBar job={h.job} onCancel={() => void h.cancel().catch((e: Error) => toast(e.message, { tone: 'error' }))} />
      {h.running && (h.text ? <Markdown text={h.text} /> : <Spinner text="추가 분석 작성 중…" />)}
      {ADDONS.map(({ id }) => {
        const artifact = results[id].artifact;
        return artifact ? <SectionedMarkdown key={id} text={artifact.content} /> : null;
      })}
    </div>
  );
}
