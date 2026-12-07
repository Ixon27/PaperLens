import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { anchorId, anchorOf, captionLabel, type ExplainAnchor } from '../../shared/explain';
import { FIGURE_KIND_GROUPS, FIGURE_KIND_LABELS, type FigureKind, type FigureSpec } from '../../shared/figure-spec';
import type { MadeBy } from '../../shared/models';
import { api } from '../api';
import { AiUsageNotice } from '../components/AiUsageNotice';
import { Dialog, primaryBtnCls, smallBtnCls } from '../components/Dialog';
import { JobBar, Spinner } from '../components/JobBar';
import { PageChip } from '../components/Markdown';
import { ModelBadge } from '../components/ModelBadge';
import { reducedMotion } from '../components/motion';
import { useToast } from '../components/Toast';
import { FigureWidget } from '../figures/FigureWidget';
import { renderPageImage } from '../pdf/pageImage';
import { subscribeBackgroundJob, trackBackgroundJob, useBackgroundResultView } from '../state/backgroundNotices';
import { usePaper } from '../state/paper';
import { useViewer } from '../state/viewer';
import type { BlockDto, JobDto } from '../types';
import { ResultLoadFeedback } from './ResultFeedback';
import { useResultData } from './useResultData';

type Item = { anchor: string; spec: FigureSpec; imageUrl: string | null; by: MadeBy | null; updatedAt: string };
type Marker = { id: string; anchor: ExplainAnchor; block: BlockDto };
type Response = { items: Item[]; running: { anchor: string; jobId: string }[] };

export function FiguresPanel() {
  const { paper, blocks } = usePaper();
  const { utilsRef, scrollToBlock, jumpToPage, pdfMode, setPdfMode, figureFocus, takeFigureFocus, panelVisible, compact, tab } = useViewer();
  const visible = panelVisible && tab === 'figures';
  const toast = useToast();
  const read = useCallback((signal: AbortSignal) => api<Response>(`/api/papers/${paper.id}/figures`, { signal }), [paper.id]);
  const result = useResultData(read);
  const items = result.data?.items;
  const ready = items !== undefined && !result.loading && result.error === null;
  const [jobs, setJobs] = useState<Record<string, JobDto>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Record<string, FigureKind | 'auto'>>({});
  const [optionsAnchor, setOptionsAnchor] = useState<string | null>(null);
  const [replacement, setReplacement] = useState<{ marker: Marker; kind: FigureKind | 'auto' } | null>(null);
  const [inspecting, setInspecting] = useState<{ anchor: string; jobId: string } | null>(null);
  const [inspectLookupError, setInspectLookupError] = useState<string | null>(null);
  const [visibleCards, setVisibleCards] = useState<Set<string>>(new Set());
  const [starting, setStarting] = useState<Set<string>>(new Set());
  const subscriptions = useRef(new Map<string, { id: string; close?: () => void }>());
  const finishedJobs = useRef(new Set<string>());
  const startingRef = useRef(new Set<string>());
  const generation = useRef(0);
  const panel = useRef<HTMLDivElement>(null);
  const cards = useRef(new Map<string, HTMLElement>());
  const markers = useMemo(() => {
    const result: Marker[] = [];
    if (!blocks) return result;
    blocks.forEach((block, i) => {
      const anchor = anchorOf(blocks, i);
      if (anchor && anchor.type !== 'section') result.push({ id: anchorId(anchor), anchor, block });
    });
    return result;
  }, [blocks]);
  const rows = useMemo(() => {
    const saved = new Map(items?.map((item) => [item.anchor, item]));
    const results: { id: string; marker?: Marker; item?: Item }[] = [];
    const newFigures: typeof results = [];
    for (const marker of markers) {
      const item = saved.get(marker.id);
      if (item) {
        results.push({ id: marker.id, marker, item });
        saved.delete(marker.id);
      } else newFigures.push({ id: marker.id, marker });
    }
    for (const item of saved.values()) results.push({ id: item.anchor, item });
    return results.concat(newFigures);
  }, [items, markers]);
  useEffect(() => {
    if (!visible || !items) return;
    const observer = new IntersectionObserver((entries) => {
      setVisibleCards((old) => {
        const next = new Set(old);
        for (const entry of entries) {
          const anchor = (entry.target as HTMLElement).dataset.anchor!;
          if (entry.isIntersecting) next.add(anchor);
          else next.delete(anchor);
        }
        return next;
      });
    }, { root: panel.current });
    cards.current.forEach((card) => observer.observe(card));
    return () => observer.disconnect();
  }, [items, visible, rows]);

  const reloadRef = useRef(result.reload);
  reloadRef.current = result.reload;
  const attach = useCallback((anchor: string, jobId: string) => {
    const previous = subscriptions.current.get(anchor);
    if (finishedJobs.current.has(jobId)) return;
    if (previous?.id === jobId) return;
    previous?.close?.();
    setJobs((old) => ({ ...old, [anchor]: { id: jobId, kind: 'figure', status: 'queued', progress: 0, message: null, error: null } }));
    const subscription: { id: string; close?: () => void } = { id: jobId };
    subscriptions.current.set(anchor, subscription);
    trackBackgroundJob({ jobId, paperIds: [paper.id], target: { kind: 'figure', anchor }, active: true });
    subscription.close = subscribeBackgroundJob(jobId, (event, data) => {
      if (subscriptions.current.get(anchor)?.id !== jobId) return;
      if (event === 'snapshot' || event === 'progress') {
        const value = data as Partial<JobDto>;
        setJobs((old) => old[anchor]?.id === jobId ? { ...old, [anchor]: { ...old[anchor], ...value, id: jobId, kind: 'figure' } } : old);
      } else if (event === 'done' || event === 'error') {
        finishedJobs.current.add(jobId);
        subscription.close?.();
        subscriptions.current.delete(anchor);
        setJobs((old) => { const next = { ...old }; if (next[anchor]?.id === jobId) delete next[anchor]; return next; });
        if (event === 'error') {
          const message = data && typeof data === 'object' && 'message' in data && typeof data.message === 'string'
            ? data.message : '그림 위젯을 만들지 못했습니다';
          if (message !== '취소됨') setErrors((old) => ({ ...old, [anchor]: message }));
        } else {
          setOptionsAnchor((current) => current === anchor ? null : current);
          reloadRef.current();
        }
      }
    });
    if (subscriptions.current.get(anchor) !== subscription) subscription.close();
  }, [paper.id]);

  useEffect(() => {
    generation.current++;
    setJobs({}); setErrors({}); setSelected({}); setStarting(new Set());
    setOptionsAnchor(null); setReplacement(null); setInspecting(null); setVisibleCards(new Set());
    startingRef.current.clear();
    return () => {
      generation.current++;
      subscriptions.current.forEach(({ close }) => close?.());
      subscriptions.current.clear();
      finishedJobs.current.clear();
    };
  }, [paper.id]);
  useEffect(() => {
    result.data?.running.forEach(({ anchor, jobId }) => attach(anchor, jobId));
  }, [result.data, attach]);

  useEffect(() => {
    setInspectLookupError(null);
    if (!inspecting) return;
    const { anchor, jobId } = inspecting;
    const controller = new AbortController();
    void api<JobDto & { paperId: string | null }>(`/api/jobs/${encodeURIComponent(jobId)}`, { signal: controller.signal }).then((job) => {
      if (!controller.signal.aborted && job.paperId === paper.id && job.kind === 'figure' && job.status === 'error' && job.error !== '취소됨') {
        setErrors((old) => ({ ...old, [anchor]: job.error ?? '그림 위젯을 만들지 못했습니다' }));
      }
    }, (error: Error) => {
      if (!controller.signal.aborted) setInspectLookupError(error.message);
    });
    return () => controller.abort();
  }, [inspecting, paper.id]);

  const start = useCallback(async (marker: Marker, kind: FigureKind | 'auto') => {
    if (startingRef.current.has(marker.id) || subscriptions.current.has(marker.id)) return;
    startingRef.current.add(marker.id);
    setStarting(new Set(startingRef.current));
    setInspecting((old) => old?.anchor === marker.id ? null : old);
    setErrors((old) => { const next = { ...old }; delete next[marker.id]; return next; });
    const current = generation.current;
    try {
      const viewer = utilsRef.current?.getViewer();
      const imageDataUrl = viewer ? await renderPageImage(viewer, marker.anchor.page) : null;
      if (current !== generation.current) return;
      if (!imageDataUrl) throw new Error('쪽 이미지를 만들지 못했습니다');
      const result = await api<{ jobId: string }>(`/api/papers/${paper.id}/figures`, { method: 'POST', json: { anchor: marker.anchor, imageDataUrl, kind: kind === 'auto' ? null : kind } });
      if (current === generation.current) attach(marker.id, result.jobId);
      else trackBackgroundJob({ jobId: result.jobId, paperIds: [paper.id], target: { kind: 'figure', anchor: marker.id }, active: true });
    } catch (error) {
      if (current === generation.current) setErrors((old) => ({ ...old, [marker.id]: (error as Error).message }));
    } finally {
      if (current === generation.current) { startingRef.current.delete(marker.id); setStarting(new Set(startingRef.current)); }
    }
  }, [paper.id, utilsRef, attach]);

  useEffect(() => {
    if (!figureFocus || !visible) return;
    const row = rows.find(({ id }) => id === figureFocus.anchor);
    const card = row && cards.current.get(row.id);
    if (!row || !card) return;
    takeFigureFocus(figureFocus.nonce);
    card.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
    card.querySelector<HTMLElement>('h4')?.focus({ preventScroll: true });
    if (figureFocus.jobId) setInspecting({ anchor: row.id, jobId: figureFocus.jobId });
    if (figureFocus.autoStart && !row.item) setOptionsAnchor(row.id);
  }, [figureFocus, visible, rows, takeFigureFocus]);

  const big = pdfMode === 'full-panel';
  return <div ref={panel} className="h-full overflow-y-auto p-4">
    <div className="mb-3 flex flex-wrap items-center gap-2"><h3 className="flex-1 font-medium text-fg">그림·표 {items ? rows.length : markers.length}개</h3>{!compact && <button className={smallBtnCls} onClick={() => setPdfMode(big ? 'split' : 'full-panel')}>{big ? 'PDF와 함께 보기' : '크게 보기'}</button>}</div>
    <ResultLoadFeedback label="그림 위젯" loading={result.loading || !blocks} error={result.error} reload={result.reload} />
    {items && (rows.length === 0
      ? blocks && <p className="text-[13px] text-fg-muted">인식된 그림·표 캡션이 없습니다. PDF에서 번호가 있는 그림·표 캡션이 추출되어야 위젯을 만들 수 있습니다.</p>
      : <div className="flex flex-col gap-3">{rows.map(({ id, marker, item }) => {
      const job = jobs[id];
      const kind = selected[id] ?? 'auto';
      const label = marker ? captionLabel(marker.block.text)?.label ?? '그림' : '저장된 그림 위젯';
      const optionsOpen = optionsAnchor === id;
      const busy = starting.has(id);
      return <article key={id} aria-label={label} data-anchor={id} ref={(node) => { if (node) cards.current.set(id, node); else cards.current.delete(id); }} className="space-y-2 rounded-xl border border-line bg-surface p-3">
        <FigureResultView anchor={id} paperId={paper.id} visible={visible && visibleCards.has(id)} />
        <div className="flex flex-wrap items-center gap-2"><h4 tabIndex={-1} className="mr-auto text-sm font-semibold text-fg">{label}</h4>
          {marker && <><PageChip page={marker.anchor.page} onJump={jumpToPage} /><button className={smallBtnCls} onClick={() => scrollToBlock(marker.block)}>원본 보기</button></>}
        </div>
        {item && <><FigureWidget key={`${item.updatedAt}:${item.imageUrl ?? ''}`} spec={item.spec} imageUrl={item.imageUrl} /><div className="flex items-center gap-2 text-xs text-fg-muted"><ModelBadge by={item.by} /><span>{item.updatedAt.slice(0, 10)}</span></div></>}
        {marker && <details className="text-[13px] text-fg-muted">
          <summary className="cursor-pointer">원본 캡션</summary>
          <p className="mt-1 whitespace-pre-wrap break-words">{marker.block.text}</p>
        </details>}
        {busy && <Spinner text="쪽 이미지 만드는 중…" />}
        {job && <JobBar job={job} onCancel={() => void api(`/api/jobs/${job.id}/cancel`, { method: 'POST' }).catch((error: Error) => toast(error.message, { tone: 'error' }))} />}
        {errors[id] && <p role="alert" className="text-sm text-danger">{errors[id]}</p>}
        {inspecting?.anchor === id && inspectLookupError && <div className="text-[13px] text-danger">
          <p role="alert">작업 상태를 불러오지 못했습니다: {inspectLookupError}</p>
          <button type="button" className={smallBtnCls} onClick={() => setInspecting({ ...inspecting })}>작업 상태 다시 불러오기</button>
        </div>}
        {marker && <button type="button" className={smallBtnCls} aria-expanded={optionsOpen} onClick={() => setOptionsAnchor(optionsOpen ? null : id)}>{item ? '위젯 다시 만들기 옵션' : '새 위젯 만들기 옵션'}</button>}
        {marker && optionsOpen && <div className="space-y-2">
          <AiUsageNotice profile="heavy" requests={1} detail="이 그림의 쪽 이미지를 보내 새 위젯을 만듭니다. 그림에서 읽은 값은 근사값입니다." />
          <div className="flex flex-wrap items-center gap-2">
            <select aria-label={`${label} 위젯 종류`} className="pr-input w-auto text-[12.5px]" value={kind} disabled={!ready || !!job || busy} onChange={(e) => setSelected((old) => ({ ...old, [id]: e.target.value as FigureKind | 'auto' }))}><option value="auto">자동</option>{FIGURE_KIND_GROUPS.map((group) => <optgroup key={group.label} label={group.label}>{group.kinds.map((k) => <option key={k} value={k}>{FIGURE_KIND_LABELS[k]}</option>)}</optgroup>)}</select>
            <button className={primaryBtnCls} disabled={!ready || !!job || busy} onClick={() => { if (item) setReplacement({ marker, kind }); else void start(marker, kind); }}>{item ? '위젯 다시 만들기' : '인터랙티브로 만들기'}</button>
          </div>
        </div>}
      </article>;
    })}</div>)}
    {replacement && <Dialog title="저장된 그림 위젯을 교체할까요?" onClose={() => setReplacement(null)} footer={(close) => <>
      <button type="button" data-dialog-autofocus className={smallBtnCls} onClick={close}>기존 위젯 유지</button>
      <button type="button" className={primaryBtnCls} disabled={!ready || !!jobs[replacement.marker.id] || starting.has(replacement.marker.id)} onClick={() => {
        setReplacement(null);
        void start(replacement.marker, replacement.kind);
      }}>AI로 새 위젯 만들기</button>
    </>}>
      <p className="text-[13px] text-fg-muted">{captionLabel(replacement.marker.block.text)?.label ?? '이 그림'}의 쪽 이미지를 AI에 보냅니다. 새 위젯을 완성하면 저장된 위젯을 교체합니다. 취소하거나 실패하면 기존 위젯이 유지됩니다.</p>
    </Dialog>}
  </div>;
}

function FigureResultView({ anchor, paperId, visible }: { anchor: string; paperId: string; visible: boolean }) {
  useBackgroundResultView({ kind: 'figure', anchor }, visible, paperId);
  return null;
}
