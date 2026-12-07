import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { COMPARISON_LABELS, locateComparisonSource, type ComparisonClaim, type ComparisonDimension, type ComparisonResult } from '../../shared/comparison';
import { parsePageHref } from '../../shared/cite';
import { api, ApiError } from '../api';
import { subscribeBackgroundJob, trackBackgroundJob, useBackgroundResultView } from '../state/backgroundNotices';
import { usePaper } from '../state/paper';
import { useViewer } from '../state/viewer';
import type { BlockDto, JobDto, PaperDto } from '../types';
import { AiUsageNotice } from './AiUsageNotice';
import { Dialog, primaryBtnCls, smallBtnCls } from './Dialog';
import { ModelBadge } from './ModelBadge';
import { comparisonClaimAnchor, comparisonEvidenceHrefs, comparisonReturnHref } from './comparison-navigation';

const NO_IDS: string[] = [];
export interface ComparisonDialogProps {
  paperIds?: string[];
  selectedPapers?: PaperDto[];
  libraryHref?: string;
  resumeId?: string;
  resumeAnchor?: string;
  resumeJobId?: string;
  onClose(): void;
}
interface PendingComparison { jobId: string; comparisonId: string }
type Lookup<T> = { value: T; error?: never } | { value?: never; error: string };
type RecordRead = { id: string; value?: ComparisonResult; error?: string; loading: boolean; failedJob?: boolean };

function readPending(key: string): PendingComparison | null {
  try {
    const raw = sessionStorage.getItem(key);
    const job = raw ? JSON.parse(raw) as PendingComparison | null : null;
    return typeof job?.jobId === 'string' && typeof job.comparisonId === 'string' ? job : null;
  } catch { return null; /* Browser storage is optional, server persistence is not. */ }
}

/** Also usable with no selected IDs: a library browser for all saved comparison results. */
export function ComparisonDialog({ paperIds = NO_IDS, selectedPapers, libraryHref, resumeId, resumeAnchor, resumeJobId, onClose }: ComparisonDialogProps) {
  const [, navigate] = useLocation();
  const [list, setList] = useState<Lookup<ComparisonResult[]> | null>(null);
  const [listRevision, reloadList] = useState(0);
  const [selection, setSelection] = useState<string | null>(null);
  const recordId = selection ?? resumeId;
  const restoreAnchor = selection === null ? resumeAnchor : undefined;
  const failureJobId = selection === null ? resumeJobId : undefined;
  const [record, setRecord] = useState<RecordRead | null>(null);
  const [recordRevision, reloadRecord] = useState(0);
  const current = record?.id === recordId ? record : null;
  const selected = current?.value;
  const resumedLink = useRef<HTMLAnchorElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const failureHeading = useRef<HTMLHeadingElement>(null);
  const [generationError, setGenerationError] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [pendingLookupError, setPendingLookupError] = useState<string | null>(null);
  const [pendingRevision, retryPending] = useState(0);
  const selectionKey = `pr.comparison.${[...paperIds].sort().join(',')}`;
  const [pending, setPending] = useState<PendingComparison | null>(() => readPending(selectionKey));
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('');
  const mounted = useRef(false);
  const validSelection = paperIds.length >= 2 && paperIds.length <= 4 && new Set(paperIds).size === paperIds.length;
  const papers = paperIds.map((id) => selectedPapers?.find((paper) => paper.id === id));
  const ready = validSelection && papers.every((paper) => paper?.hasPdf && paper.status.comparisonText);
  const comparisonId = pending?.comparisonId ?? recordId;
  useBackgroundResultView(comparisonId ? { kind: 'comparison', comparisonId } : null, !!comparisonId);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setList(null);
    void api<{ comparisons: ComparisonResult[] }>('/api/comparisons', { signal: controller.signal }).then(
      (response) => { if (!controller.signal.aborted) setList({ value: response.comparisons }); },
      (error: Error) => { if (!controller.signal.aborted) setList({ error: error.message }); },
    );
    return () => controller.abort();
  }, [listRevision]);
  useEffect(() => {
    if (!recordId) return;
    const controller = new AbortController();
    setRecord((previous) => ({ id: recordId, value: previous?.id === recordId ? previous.value : undefined, loading: true }));
    const read = async (): Promise<RecordRead> => {
      if (failureJobId) {
        const job = await api<JobDto>(`/api/jobs/${encodeURIComponent(failureJobId)}`, { signal: controller.signal });
        if (job.kind === 'comparison' && job.status === 'error') {
          return { id: recordId, error: job.error ?? '비교를 완료하지 못했습니다', loading: false, failedJob: true };
        }
      }
      const { comparison } = await api<{ comparison: ComparisonResult }>(`/api/comparisons/${encodeURIComponent(recordId)}`, { signal: controller.signal });
      return { id: recordId, value: comparison, loading: false };
    };
    void read().then(
      (response) => { if (!controller.signal.aborted) setRecord(response); },
      (error: Error) => { if (!controller.signal.aborted) setRecord((previous) => ({ id: recordId, value: previous?.id === recordId ? previous.value : undefined, error: error.message, loading: false })); },
    );
    return () => controller.abort();
  }, [recordId, recordRevision, failureJobId]);
  useEffect(() => {
    const target = selected ? resumedLink.current ?? resultHeading.current : current?.failedJob ? failureHeading.current : null;
    target?.scrollIntoView({ block: resumedLink.current ? 'center' : 'start' });
    target?.focus({ preventScroll: true });
  }, [selected, restoreAnchor, current?.failedJob]);
  useEffect(() => {
    if (!pending) return;
    let active = true;
    const controller = new AbortController();
    setPendingLookupError(null);
    const finish = (error?: string) => {
      if (!active) return;
      active = false;
      setPending(null);
      setCancelling(false);
      setCancelError(null);
      try { sessionStorage.removeItem(selectionKey); } catch { /* Optional resume state. */ }
      if (error === '취소됨') setGenerationError(null);
      else if (error !== undefined) setGenerationError(error);
      else {
        setSelection(pending.comparisonId);
        reloadRecord((n) => n + 1);
        reloadList((n) => n + 1);
      }
    };
    trackBackgroundJob({ jobId: pending.jobId, paperIds, target: { kind: 'comparison', comparisonId: pending.comparisonId } });
    const cleanup = subscribeBackgroundJob(pending.jobId, (event, data) => {
      if (!active) return;
      const value = data as { progress?: number; message?: string; error?: string };
      if (event === 'snapshot' || event === 'progress') {
        if (typeof value.progress === 'number') setProgress(value.progress);
        setMessage(value.message ?? 'PDF 원문 비교 중…');
      }
      if (event === 'done') finish();
      if (event === 'error') finish(value.message ?? value.error ?? '비교를 완료하지 못했습니다');
    });
    // The stream cannot report a missing resumed job's HTTP response.
    if (active) void api(`/api/jobs/${encodeURIComponent(pending.jobId)}`, { signal: controller.signal }).catch((error: Error) => {
      if (!active || controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 404) finish(error.message);
      else setPendingLookupError(error.message);
    });
    return () => { active = false; controller.abort(); cleanup(); };
  }, [pending, selectionKey, paperIds, pendingRevision]);

  const generate = async () => {
    if (!ready || starting || pending) return;
    setStarting(true);
    setGenerationError(null);
    setProgress(0);
    setMessage('');
    try {
      const job = await api<PendingComparison>('/api/comparisons', { method: 'POST', json: { paperIds } });
      trackBackgroundJob({ jobId: job.jobId, paperIds, target: { kind: 'comparison', comparisonId: job.comparisonId }, active: true });
      try { sessionStorage.setItem(selectionKey, JSON.stringify(job)); } catch { /* Optional resume state. */ }
      if (mounted.current) setPending(job);
    } catch (error) { if (mounted.current) setGenerationError((error as Error).message); }
    finally { if (mounted.current) setStarting(false); }
  };
  const cancel = async () => {
    if (!pending) return;
    setCancelError(null);
    setCancelling(true);
    try { await api(`/api/jobs/${encodeURIComponent(pending.jobId)}/cancel`, { method: 'POST' }); }
    catch (error) {
      if (!mounted.current) return;
      setCancelError((error as Error).message);
      setCancelling(false);
    }
  };
  const renderClaim = (result: ComparisonResult, claim: ComparisonClaim, dimension: ComparisonDimension, cell: number | 'synthesis') => <>
    {claim.unavailable && <span className="mr-1 text-[12px] font-medium text-fg-muted">발췌에서 확인 불가</span>}
    <p className="whitespace-pre-wrap text-[13px] leading-relaxed">{claim.text}</p>
    {claim.sources.map((source, i) => {
      const anchor = comparisonClaimAnchor(dimension, cell, i);
      const restored = restoreAnchor === anchor;
      const { evidenceHref, returnHref } = comparisonEvidenceHrefs(source, result.id, anchor, libraryHref);
      return <details key={anchor} open={restored || undefined} className="mt-2 rounded-lg border border-line px-2 py-1 text-[12px]">
        <summary className="cursor-pointer text-accent">{result.papers.find((p) => p.id === source.paperId)?.title ?? source.paperId} · p.{source.page}</summary>
        <blockquote className="my-2 whitespace-pre-wrap border-l-2 border-accent/30 pl-2 text-fg-muted">“{source.quote}”</blockquote>
        <a id={anchor} ref={restored ? resumedLink : undefined} href={evidenceHref} className="text-accent underline" onClick={(event) => {
          // Record the dialog location for native Back; modified clicks keep ordinary link behavior.
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          navigate(returnHref, { replace: true });
          navigate(evidenceHref);
        }}>PDF 원문과 하이라이트 열기</a>
      </details>;
    })}
  </>;
  return <Dialog title="논문 비교" width={1120} onClose={onClose}>
    <div className="space-y-4 text-fg">
      {pending && <div role="status" className="space-y-2 rounded-xl border border-line p-3">
        <p className="text-[13px]">{message || '비교 시작 중…'} · {Math.round(progress * 100)}%</p>
        <progress className="h-2 w-full accent-accent" max={1} value={progress} aria-label="논문 비교 진행률" />
        <button className={smallBtnCls} disabled={cancelling} onClick={() => void cancel()}>{cancelling ? '취소 중…' : cancelError ? '취소 다시 시도' : '비교 취소'}</button>
        {cancelError && <p role="alert" className="text-[13px] text-danger">비교 취소 실패: {cancelError}</p>}
        {pendingLookupError && <div className="text-[13px] text-danger">
          <p role="alert">비교 진행 상태를 불러오지 못했습니다: {pendingLookupError}</p>
          <button className={smallBtnCls} onClick={() => retryPending((n) => n + 1)}>진행 상태 다시 불러오기</button>
        </div>}
        <p className="text-[12px] text-fg-muted">창을 닫아도 작업은 계속됩니다. 취소하려면 위 버튼을 사용하세요.</p>
      </div>}
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[14px] font-semibold">저장된 비교{list?.value && ` (${list.value.length})`}</h3>
        {!list && <span role="status" className="text-[12px] text-fg-muted">불러오는 중…</span>}
        {list?.value && <button className={smallBtnCls} onClick={() => reloadList((n) => n + 1)}>새로 고침</button>}
      </div>
      {list?.error !== undefined && <div role="alert" className="space-y-2 rounded-lg bg-danger-soft p-3 text-[13px] text-danger">
        <p>저장된 비교 목록을 불러오지 못했습니다: {list.error}</p>
        <button className={smallBtnCls} onClick={() => reloadList((n) => n + 1)}>목록 다시 불러오기</button>
      </div>}
      {list?.value?.length === 0 && !recordId && <p className="text-[13px] text-fg-muted">저장된 비교가 없습니다. 라이브러리에서 논문 2~4개를 선택해 비교하세요.</p>}
      {!!list?.value?.length && <div className="max-h-44 space-y-1 overflow-y-auto">
        {list.value.map((result) => <button key={result.id} aria-pressed={recordId === result.id} className={`block w-full rounded-lg border p-2 text-left text-[13px] ${recordId === result.id ? 'border-accent bg-accent-soft' : 'border-line hover:bg-hover'}`} onClick={() => {
          setSelection(result.id);
          if (recordId !== result.id) return;
          if (current?.error !== undefined) reloadRecord((n) => n + 1);
          else if (selection === result.id && selected) {
            resultHeading.current?.scrollIntoView({ block: 'start' });
            resultHeading.current?.focus({ preventScroll: true });
          }
        }}>
          <span className="block font-medium">{result.papers.map((p) => p.title).join(' ↔ ')}</span>
          <span className="text-[12px] text-fg-muted">{new Date(result.createdAt).toLocaleString()}</span>
        </button>)}
      </div>}
      {recordId && (!current || current.loading) && <p role="status" className="text-[13px] text-fg-muted">비교 결과를 불러오는 중…</p>}
      {current?.error !== undefined && <div role="alert" className="space-y-2 rounded-lg bg-danger-soft p-3 text-[13px] text-danger">
        <h3 ref={failureHeading} tabIndex={-1} className="font-semibold">{current.failedJob ? '비교를 완료하지 못했습니다' : '비교 결과를 불러오지 못했습니다'}</h3>
        <p>{current.error}</p>
        {!current.failedJob && <button className={smallBtnCls} onClick={() => reloadRecord((n) => n + 1)}>결과 다시 불러오기</button>}
      </div>}
      {selected && <article key={selected.id} className="space-y-4 border-t border-line pt-4">
        <div className="flex flex-wrap items-center gap-3">
          <h3 ref={resultHeading} tabIndex={-1} className="text-[15px] font-semibold">비교 결과</h3>
          <ModelBadge by={selected.by} />
          <a className={smallBtnCls} href={`/api/comparisons/${encodeURIComponent(selected.id)}/markdown`} download>Markdown 다운로드</a>
        </div>
        <p className="break-words text-[13px] font-medium">{selected.papers.map((paper) => paper.title).join(' ↔ ')}</p>
        <p className="text-[12px] leading-relaxed text-fg-muted">PDF 원문 발췌에 근거한 AI 비교입니다. 확인 불가는 제공된 발췌의 범위이며 논문 전체에 없다는 뜻이 아닙니다. 수치는 연결된 원문에서 확인하세요. {selected.papers.map((p) => `${p.title}: ${p.sampledBlocks}/${p.totalBlocks} 본문 블록`).join(' · ')}</p>
        {selected.sections.map((section) => <section key={section.dimension} className="space-y-3">
          <h4 className="text-[14px] font-semibold">{COMPARISON_LABELS[section.dimension]}</h4>
          <div className="grid gap-3 md:grid-cols-2">
            {section.papers.map((cell, i) => <div key={cell.paperId} className="min-w-0 rounded-xl border border-line p-3">
              <h5 className="mb-2 text-[13px] font-semibold">{selected.papers.find((p) => p.id === cell.paperId)?.title}</h5>
              {renderClaim(selected, cell.claim, section.dimension, i)}
            </div>)}
          </div>
          <div className="rounded-xl bg-sunken p-3"><h5 className="mb-2 text-[13px] font-semibold">공통점과 차이점</h5>{renderClaim(selected, section.synthesis, section.dimension, 'synthesis')}</div>
        </section>)}
      </article>}
      {paperIds.length > 0 && <section className="space-y-2 rounded-xl border border-line p-3">
        <h3 className="text-[14px] font-semibold">새 비교 · 선택한 논문 ({paperIds.length})</h3>
        <p className="text-[13px] text-fg-muted">2~4개 논문의 연구 질문·방법·데이터·결과·한계를 PDF 원문으로 비교합니다. 이전 비교는 그대로 보관됩니다.</p>
        <ul className="divide-y divide-line text-[13px]">
          {papers.map((paper, i) => <li key={i} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5">
            <span className="font-medium">{paper?.title ?? '선택한 논문을 찾을 수 없습니다'}</span>
            {paper && <span className={paper.hasPdf && paper.status.comparisonText ? 'text-fg-muted' : 'text-danger'}>
              {paper.hasPdf ? 'PDF 있음' : 'PDF 없음'} · {paper.status.comparisonText ? '사용 가능한 원문 있음' : '사용 가능한 원문 없음'}
            </span>}
          </li>)}
        </ul>
        <AiUsageNotice profile="heavy" requests={1} detail="선택한 PDF의 제한된 원문 발췌를 한 번 요청합니다. 인용 검증 실패 시 자동 재요청하지 않습니다." />
        {!validSelection && <p role="status" className="text-[13px] text-danger">중복 없이 논문 2~4개를 선택하세요.</p>}
        {validSelection && !ready && <p role="status" className="text-[13px] text-danger">선택한 모든 논문에 PDF와 비교에 사용할 원문이 필요합니다.</p>}
        {generationError && <p role="alert" className="rounded-lg bg-danger-soft p-3 text-[13px] text-danger">비교 실패: {generationError}</p>}
        <button className={primaryBtnCls} disabled={!ready || starting || !!pending} onClick={() => void generate()}>{starting ? '요청 중…' : generationError ? '비교 다시 시도' : `${paperIds.length}개 논문 새 비교`}</button>
      </section>}
    </div>
  </Dialog>;
}

/** With or without workspace providers (e.g. a synced comparison whose source PDF is absent). */
export function ComparisonReturnLink() {
  const href = comparisonReturnHref(useSearch());
  return href ? <Link href={href} className="reader-button">비교로 돌아가기</Link> : null;
}

const HASH_EVENTS = ['hashchange', 'popstate', 'pushState', 'replaceState'];
function subscribeHash(changed: () => void) {
  for (const event of HASH_EVENTS) window.addEventListener(event, changed);
  return () => { for (const event of HASH_EVENTS) window.removeEventListener(event, changed); };
}
const getHash = () => window.location.hash;

/** Mount inside the workspace providers to consume paper-specific PDF quote deep links. */
export function ComparisonSourceNavigation() {
  const { paper, blocks } = usePaper();
  const { numPages, jumpToPage, revealSource, scrollToBlock } = useViewer();
  const search = useSearch();
  const hash = useSyncExternalStore(subscribeHash, getHash);
  const navigated = useRef('');
  useEffect(() => {
    const key = `${paper.id}?${search}${hash}`;
    if (navigated.current === key) return;
    const source = parsePageHref(hash);
    if (!source || source.page < 1) {
      navigated.current = '';
      return;
    }
    if (!numPages || source.page > numPages) return;
    const params = new URLSearchParams(search);
    const hinted = params.get('sourceBlock');
    if ((hinted !== null || source.quote) && !blocks) return;
    navigated.current = key;

    const openBlock = (block: BlockDto, start?: number, end?: number) => {
      if (start !== undefined && end !== undefined && block.spans.length) revealSource(block, start, end);
      else {
        jumpToPage(block.page);
        scrollToBlock(block);
      }
    };
    const block = hinted !== null && /^\d+$/.test(hinted) ? blocks?.find((b) => b.idx === Number(hinted) && b.page === source.page) : undefined;
    if (block) {
      if (!source.quote) {
        openBlock(block);
        return;
      }
      const start = block.text.indexOf(source.quote);
      if (start !== -1) {
        openBlock(block, start, start + source.quote.length);
        return;
      }
    }
    // Legacy cite/Markdown links have no block hint. A comparison restored on another
    // device can also have a different layout; still require the original quote/page.
    if (source.quote && blocks && (hinted === null || comparisonReturnHref(search))) {
      try {
        const hit = locateComparisonSource({ paperId: paper.id, page: source.page, quote: source.quote }, [{ id: paper.id, blocks }]);
        const matched = blocks.find((b) => b.idx === hit.blockIdx);
        if (matched) {
          openBlock(matched, hit.start, hit.end);
          return;
        }
      } catch { /* A changed/missing PDF must not fabricate a source highlight. */ }
    }
    jumpToPage(source.page);
  }, [paper.id, blocks, numPages, search, hash, jumpToPage, revealSource, scrollToBlock]);
  return <ComparisonReturnLink />;
}
