import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'wouter';
import {
  ArrowLeft,
  CircleAlert,
  Check,
  ChevronDown,
  Download,
  ChartScatter,
  FileText,
  FileSearch,
  GraduationCap,
  GitFork,
  Highlighter,
  Languages,
  MessagesSquare,
  Network,
  Pencil,
  Presentation,
  Quote,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { FIELD_LABELS } from '../../shared/fields';
import { api, ApiError } from '../api';
import { ComparisonDialog, ComparisonReturnLink, ComparisonSourceNavigation } from '../components/ComparisonDialog';
import { PresentationPanel } from '../panels/PresentationPanel';
import { SearchHighlightNavigation } from '../components/SearchHighlightNavigation';
import { primaryBtnCls } from '../components/Dialog';
import { ExportDialog } from '../components/ExportDialog';
import { FieldConfirmBar } from '../components/FieldConfirmBar';
import { JobBar, Spinner } from '../components/JobBar';
import { MetadataDialog } from '../components/MetadataDialog';
import { AnalysisPanel } from '../panels/AnalysisPanel';
import { CitationsPanel } from '../panels/CitationsPanel';
import { HighlightsPanel } from '../panels/HighlightsPanel';
import { LineagePanel } from '../panels/LineagePanel';
import { MindmapPanel } from '../panels/MindmapPanel';
import { OverviewPanel } from '../panels/OverviewPanel';
import { QuizPanel } from '../panels/QuizPanel';
import { TranslationPane } from '../panels/TranslationPane';
import { PdfPane } from '../pdf/PdfPane';
import { acknowledgeBackgroundNotice, useBackgroundNotices, useBackgroundResultView, type BackgroundResultNotice, type ReaderResultTool } from '../state/backgroundNotices';
import { useGlassRegion } from '../state/glass';
import { PaperProvider, usePaper } from '../state/paper';
import { createPaperEdits } from '../state/paperEdits';
import { PaperEditsContext, usePaperLeave } from '../state/paperLeave';
import { SyncHoverProvider } from '../state/syncHover';
import { useJob, type JobHandle } from '../state/useJob';
import { useViewer, ViewerProvider, type TabId } from '../state/viewer';
import type { PaperDto } from '../types';
import { authorShort } from './Library';
import './Workspace.css';

const FiguresPanel = lazy(() => import('../panels/FiguresPanel').then((m) => ({ default: m.FiguresPanel })));

const PANELS = [
  { id: 'highlights', label: '하이라이트·메모', Panel: HighlightsPanel },
  { id: 'overview', label: '요약·토론', Icon: MessagesSquare, Panel: OverviewPanel },
  { id: 'analysis', label: '심층 분석', Icon: FileSearch, Panel: AnalysisPanel },
  { id: 'figures', label: '그림·표', Icon: ChartScatter, Panel: FiguresPanel },
  { id: 'mindmap', label: '마인드맵', Icon: Network, Panel: MindmapPanel },
  { id: 'quiz', label: '퀴즈', Icon: GraduationCap, Panel: QuizPanel },
  { id: 'presentation', label: '발표 준비', Icon: Presentation, Panel: PresentationPanel },
  { id: 'lineage', label: '인용 계보', Icon: GitFork, Panel: LineagePanel },
  { id: 'citations', label: '인용·관련 논문', Icon: Quote, Panel: CitationsPanel },
] as const;
const TOOLS = PANELS.filter((panel) => panel.id !== 'highlights' && panel.id !== 'analysis');

const RESULT_TOOLS: Partial<Record<TabId, ReaderResultTool>> = {
  analysis: 'analysis', mindmap: 'mindmap', quiz: 'quiz', presentation: 'presentation', lineage: 'lineage', citations: 'references',
};
const RESULT_PANELS: Record<Exclude<ReaderResultTool, 'translation' | 'import'>, TabId> = {
  analysis: 'analysis', addons: 'analysis', summary: 'overview', keywords: 'overview',
  mindmap: 'mindmap', quiz: 'quiz', presentation: 'presentation', lineage: 'lineage', references: 'citations',
};
const RESULT_LABELS: Record<ReaderResultTool, string> = {
  import: 'PDF 추가', translation: '번역', analysis: '심층 분석', addons: '추가 분석',
  summary: '요약', keywords: '핵심 용어', mindmap: '마인드맵', quiz: '퀴즈',
  presentation: '발표 준비', lineage: '인용 계보', references: '인용·관련 논문',
};

function noticeLabel({ target, status }: BackgroundResultNotice) {
  const result = target.kind === 'tool' ? RESULT_LABELS[target.tool] : target.kind === 'figure' ? '그림·표 설명' : '논문 비교';
  return `${result} ${status === 'error' ? '실패' : '완료'}`;
}

function NoticeBadge({ group, notices, menuOpen, onOpen, onMore }: {
  group: string;
  notices: readonly BackgroundResultNotice[];
  menuOpen: boolean;
  onOpen(notice: BackgroundResultNotice): void;
  onMore(): void;
}) {
  if (!notices.length) return null;
  const multiple = notices.length > 1;
  const failed = notices.some((notice) => notice.status === 'error');
  const Icon = failed ? CircleAlert : Check;
  const label = multiple ? `${group} 작업 결과 ${notices.length}개 보기` : `${noticeLabel(notices[0])}: 결과 보기`;
  return <button type="button" className="reader-button reader-notice-badge" data-failed={failed || undefined}
    aria-label={label} title={label} aria-expanded={multiple ? menuOpen : undefined}
    aria-controls={multiple ? 'reader-tools-list' : undefined} onClick={() => multiple ? onMore() : onOpen(notices[0])}>
    <Icon size={14} aria-hidden="true" />{multiple ? notices.length : failed ? '실패' : '완료'}
  </button>;
}

/** Reading column share of the window, kept separately for with and without the translation pane. */
const SPLIT_KEY = 'pr.split';
const SPLIT_TR_KEY = 'pr.split.tr';
/** PDF share of the PDF + translation pair. */
const TR_SPLIT_KEY = 'pr.trSplit';
const SCAN_TEXT = '텍스트를 읽을 수 없는 PDF입니다. 이 도구를 사용하려면 텍스트가 있는 PDF가 필요합니다.';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function storedFraction(key: string, fallback: number, min: number, max: number): number {
  const value = parseFloat(localStorage.getItem(key) ?? '');
  return Number.isFinite(value) ? clamp(value, min, max) : fallback;
}

function Separator({ value, min, max, label, controls, onChange, storageKey }: {
  value: number;
  min: number;
  max: number;
  label: string;
  controls: string;
  onChange(value: number): void;
  storageKey: string;
}) {
  const drag = useRef<{ id: number; x: number; available: number; start: number; value: number } | null>(null);
  return (
    <div
      className="reader-separator"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controls}
      aria-valuemin={min * 100}
      aria-valuemax={max * 100}
      aria-valuenow={Math.round(value * 100)}
      aria-valuetext={`${Math.round(value * 100)}%`}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        const separator = event.currentTarget;
        const available = (separator.parentElement?.clientWidth ?? 0) - separator.offsetWidth;
        if (available <= 0) return;
        event.preventDefault();
        separator.focus({ preventScroll: true });
        separator.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, available, start: value, value };
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (active?.id !== event.pointerId) return;
        active.value = clamp(active.start + (event.clientX - active.x) / active.available, min, max);
        onChange(active.value);
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.id !== event.pointerId) return;
        localStorage.setItem(storageKey, String(drag.current.value));
        drag.current = null;
      }}
      onKeyDown={(event) => {
        const next = event.key === 'ArrowLeft' ? value - 0.025 : event.key === 'ArrowRight' ? value + 0.025 : event.key === 'Home' ? min : event.key === 'End' ? max : null;
        if (next === null) return;
        event.preventDefault();
        const bounded = clamp(next, min, max);
        onChange(bounded);
        localStorage.setItem(storageKey, String(bounded));
      }}
    />
  );
}

export function Workspace({ id, libraryHref = '/' }: { id: string; libraryHref?: string }) {
  const [paper, setPaper] = useState<PaperDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [edits] = useState(createPaperEdits);
  const leave = usePaperLeave();
  useLayoutEffect(() => leave.register(edits), [leave, edits]);
  // Share the opening request if effects are replayed before the initial response.
  const readerEntry = useRef<Promise<PaperDto> | true | null>(null);

  const reloadPaper = useCallback(async () => {
    const entry = readerEntry.current;
    try {
      const path = `/api/papers/${encodeURIComponent(id)}`;
      const detail = entry === true
        ? await api<PaperDto>(path)
        : await (entry ?? (readerEntry.current = api<PaperDto>(`${path}/reading-session`, { method: 'POST' })));
      readerEntry.current = true;
      setPaper(detail);
      setError(null);
    } catch (e) {
      if (entry !== true) readerEntry.current = null;
      setError((e as Error).message);
    }
  }, [id]);

  useEffect(() => {
    void reloadPaper();
  }, [reloadPaper]);

  if (!paper) {
    return (
      <div className="p-6">
        <Link href={libraryHref} className="reader-button"><ArrowLeft size={16} aria-hidden="true" />라이브러리</Link>
        <ComparisonReturnLink />
        {error ? (
          <p className="mt-4 text-danger" role="alert">
            {error} <button className="ml-2 underline" onClick={() => void reloadPaper()}>다시 시도</button>
          </p>
        ) : <p className="mt-4 text-fg-muted" role="status">논문을 불러오는 중…</p>}
      </div>
    );
  }
  return (
    <PaperEditsContext.Provider value={edits}>
      <ViewerProvider>
        <PaperProvider paper={paper} reloadPaper={reloadPaper}>
          <SyncHoverProvider>
            <WorkspaceInner libraryHref={libraryHref} reloadError={error} />
          </SyncHoverProvider>
        </PaperProvider>
      </ViewerProvider>
    </PaperEditsContext.Provider>
  );
}

function WorkspaceInner({ libraryHref, reloadError }: { libraryHref: string; reloadError: string | null }) {
  const { paper, reloadPaper, noText } = usePaper();
  const {
    tab, setTab, pdfMode, setPdfMode, showTranslation, setShowTranslation, setSidebarOpen, panelVisible,
    compact, primaryPane, readDocument, documentButtonRef, openFigure, resultFocus, requestResultFocus, takeResultFocus,
  } = useViewer();
  const [metaOpen, setMetaOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [comparison, setComparison] = useState<{ id: string; jobId?: string } | null>(null);
  const [visited, setVisited] = useState<Set<TabId>>(() => new Set());
  const [translationVisited, setTranslationVisited] = useState(false);
  const [plainSplit, setPlainSplit] = useState(() => storedFraction(SPLIT_KEY, 0.64, 0.35, 0.75));
  const [pairedSplit, setPairedSplit] = useState(() => storedFraction(SPLIT_TR_KEY, 0.7, 0.5, 0.75));
  const [trSplit, setTrSplit] = useState(() => storedFraction(TR_SPLIT_KEY, 0.5, 0.3, 0.7));
  const notesButton = useRef<HTMLButtonElement>(null);
  const readingControls = useGlassRegion('controls');
  const analysisButton = useRef<HTMLButtonElement>(null);
  const toolsButton = useRef<HTMLButtonElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  const pdfRef = useRef<HTMLDivElement | null>(null);
  const panelHeading = useRef<HTMLHeadingElement>(null);
  const panelContent = useRef<HTMLDivElement>(null);
  const focusPanel = useRef(false);

  const importJob = useJob('import', { onFinish: () => void reloadPaper() });
  const notesOpen = panelVisible && tab === 'highlights';
  const analysisOpen = panelVisible && tab === 'analysis';
  const fullPanel = !compact && panelVisible && pdfMode === 'full-panel';
  const translationUnavailable = !paper.hasPdf ? 'PDF를 추가하면 번역을 볼 수 있습니다.' : noText ? SCAN_TEXT : null;
  const translationOpen = !translationUnavailable && showTranslation;
  const translationVisible = translationOpen && !fullPanel && (!compact || primaryPane === 'translation');
  const documentVisible = !fullPanel && (!compact || (!panelVisible && !translationVisible));
  const split = translationOpen ? pairedSplit : plainSplit;
  const panelLabel = PANELS.find((panel) => panel.id === tab)!.label;
  const meta = [authorShort(paper), paper.year, paper.journal, paper.field && FIELD_LABELS[paper.field]].filter(Boolean).join(' · ');
  const notices = useBackgroundNotices(paper.id);
  const badgeNotices = useMemo(() => {
    const translation: BackgroundResultNotice[] = [];
    const analysis: BackgroundResultNotice[] = [];
    const other: BackgroundResultNotice[] = [];
    for (const notice of notices) {
      if (notice.target.kind === 'tool' && notice.target.tool === 'translation') translation.push(notice);
      else if (notice.target.kind === 'tool' && (notice.target.tool === 'analysis' || notice.target.tool === 'addons')) analysis.push(notice);
      else other.push(notice);
    }
    return { translation, analysis, other };
  }, [notices]);
  const modalOpen = metaOpen || exportOpen || comparison !== null;
  const resultTool = RESULT_TOOLS[tab];
  useBackgroundResultView({ kind: 'tool', tool: 'import' }, documentVisible && !modalOpen, paper.id);
  useBackgroundResultView({ kind: 'tool', tool: 'translation' }, translationVisible && !modalOpen, paper.id);
  useBackgroundResultView(resultTool ? { kind: 'tool', tool: resultTool } : null, panelVisible && !modalOpen, paper.id);

  useLayoutEffect(() => {
    if (!resultFocus) return;
    if (resultFocus.tool === 'import' && documentVisible) {
      pdfRef.current?.focus({ preventScroll: true });
    } else if (panelVisible && RESULT_TOOLS[tab] === resultFocus.tool && resultFocus.tool !== 'analysis' && resultFocus.tool !== 'quiz') {
      const panel = panelContent.current?.querySelector<HTMLDivElement>(`[data-tab="${tab}"]`);
      if (panel) {
        panel.scrollTop = 0;
        if (panel.firstElementChild instanceof HTMLElement) panel.firstElementChild.scrollTop = 0;
      }
      panelHeading.current?.focus({ preventScroll: true });
    } else {
      return;
    }
    takeResultFocus(resultFocus.nonce);
  }, [documentVisible, panelVisible, resultFocus, tab, takeResultFocus]);

  useLayoutEffect(() => {
    if (!panelVisible) return;
    setVisited((panels) => panels.has(tab) ? panels : new Set(panels).add(tab));
    if (focusPanel.current) {
      focusPanel.current = false;
      panelHeading.current?.focus({ preventScroll: true });
    }
  }, [tab, panelVisible]);

  useLayoutEffect(() => {
    if (translationOpen) setTranslationVisited(true);
  }, [translationOpen]);

  useEffect(() => {
    if (!toolsOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (!toolsRef.current?.contains(event.target as Node)) setToolsOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [toolsOpen]);

  const openPanel = (id: TabId, focusHeading = true) => {
    setToolsOpen(false);
    if (panelVisible && tab === id) {
      if (focusHeading) panelHeading.current?.focus({ preventScroll: true });
      return;
    }
    focusPanel.current = focusHeading;
    setTab(id);
    setSidebarOpen(true);
  };

  const closePanel = () => {
    setPdfMode('split');
    setSidebarOpen(false);
    (notesOpen ? notesButton : analysisOpen ? analysisButton : toolsButton).current?.focus({ preventScroll: true });
  };

  const openDocumentAction = (action: () => void) => {
    toolsButton.current?.focus({ preventScroll: true });
    setToolsOpen(false);
    action();
  };

  const openNotice = (notice: BackgroundResultNotice) => {
    setToolsOpen(false);
    const { target, status, jobId } = notice;
    if (target.kind === 'comparison') {
      // The reader stays mounted, and the modal can return focus to a stable control.
      toolsButton.current?.focus({ preventScroll: true });
      setComparison({ id: target.comparisonId, jobId: status === 'error' ? jobId : undefined });
    } else if (target.kind === 'figure') {
      openPanel('figures');
      openFigure(target.anchor, false, status === 'error' ? jobId : undefined);
    } else if (target.tool === 'translation') {
      if (!compact) setPdfMode('split');
      setShowTranslation(true);
      requestResultFocus(target.tool, status);
    } else if (target.tool === 'import') {
      readDocument();
      requestResultFocus(target.tool, status);
    } else {
      openPanel(RESULT_PANELS[target.tool], false);
      requestResultFocus(target.tool, status);
    }
    acknowledgeBackgroundNotice(notice);
  };

  const noticeBadgeProps = {
    menuOpen: toolsOpen,
    onOpen: openNotice,
    onMore: () => {
      toolsButton.current?.focus({ preventScroll: true });
      setToolsOpen(true);
    },
  };

  return (
    <div className="reader-workspace">
      <SearchHighlightNavigation />
      <header className="reader-header" data-compact={compact || undefined} data-feedback={!!translationUnavailable || undefined}>
        <Link href={libraryHref} className="reader-button reader-back">
          <ArrowLeft size={16} aria-hidden="true" />
          <span>라이브러리</span>
        </Link>
        <div className="reader-identity">
          <h1 title={paper.title}>{paper.title}</h1>
          {meta && <p title={meta}>{meta}</p>}
        </div>
        <div className="reader-actions">
          <ComparisonSourceNavigation />
          <div ref={readingControls} className="reader-mode-strip" role="group" aria-label="원문 읽기 도구">
            {compact && (
              <button ref={documentButtonRef} className="reader-button" aria-pressed={documentVisible} aria-controls="reader-pdf" onClick={readDocument}>
                <FileText size={16} aria-hidden="true" />원문 보기
              </button>
            )}
            <div className="reader-badged-tool">
              <button className="reader-button" aria-pressed={translationVisible} aria-controls="reader-translation"
                aria-disabled={!!translationUnavailable || undefined} aria-describedby={translationUnavailable ? 'reader-translation-reason' : undefined}
                onClick={() => {
                  if (translationUnavailable || (compact && translationVisible)) return;
                  if (!compact && !translationVisible) setPdfMode('split');
                  setShowTranslation(!translationVisible);
                }}>
                <Languages size={16} aria-hidden="true" />번역문 보기
              </button>
              <NoticeBadge group="번역" notices={badgeNotices.translation} {...noticeBadgeProps} />
            </div>
            <div className="reader-badged-tool">
              <button ref={analysisButton} className="reader-button" aria-expanded={analysisOpen} aria-controls="reader-panels" onClick={() => openPanel('analysis')}>
                <FileSearch size={16} aria-hidden="true" />심층 분석
              </button>
              <NoticeBadge group="심층 분석" notices={badgeNotices.analysis} {...noticeBadgeProps} />
            </div>
            <button ref={notesButton} className="reader-button" aria-label="하이라이트·메모" aria-expanded={notesOpen} aria-controls="reader-notes" onClick={() => notesOpen ? closePanel() : openPanel('highlights')}>
              <Highlighter size={16} aria-hidden="true" />메모
            </button>
          </div>
          <div
            className="reader-tools"
            ref={toolsRef}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setToolsOpen(false);
            }}
            onKeyDown={(event) => {
              if (!toolsOpen || event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              toolsButton.current?.focus({ preventScroll: true });
              setToolsOpen(false);
            }}
          >
            <div className="reader-badged-tool">
              <button ref={toolsButton} className="reader-button" aria-expanded={toolsOpen} aria-controls="reader-tools-list" onClick={() => setToolsOpen((open) => !open)}>
                <SlidersHorizontal size={16} aria-hidden="true" />더 보기<ChevronDown className="reader-tool-chevron" size={14} aria-hidden="true" />
              </button>
              <NoticeBadge group="읽기 도구" notices={badgeNotices.other} {...noticeBadgeProps} />
            </div>
            <div id="reader-tools-list" className="reader-tools-list" hidden={!toolsOpen}>
              {(badgeNotices.analysis.length > 1 || badgeNotices.other.length > 1) && (
                <div className="reader-tool-group" role="group" aria-label="이 논문의 작업 결과">
                  <p>이 논문의 작업 결과</p>
                  {notices.map((notice) => {
                    if (notice.target.kind === 'tool' && notice.target.tool === 'translation') return null;
                    const analysis = notice.target.kind === 'tool' && (notice.target.tool === 'analysis' || notice.target.tool === 'addons');
                    if ((analysis ? badgeNotices.analysis : badgeNotices.other).length < 2) return null;
                    const Icon = notice.status === 'error' ? CircleAlert : Check;
                    return <button key={notice.jobId} onClick={() => openNotice(notice)}>
                      <Icon size={15} aria-hidden="true" />{noticeLabel(notice)}: 결과 보기
                    </button>;
                  })}
                </div>
              )}
              <div className="reader-tool-group" role="group" aria-label="읽기 도구">
                <p>읽기 도구</p>
                {TOOLS.map(({ id, label, Icon }) => (
                  <button key={id} aria-current={panelVisible && tab === id ? 'true' : undefined} aria-controls="reader-panels" onClick={() => openPanel(id)}>
                    <Icon size={16} aria-hidden="true" />{label}
                    {panelVisible && tab === id && <Check className="reader-tool-check" size={15} aria-hidden="true" />}
                  </button>
                ))}
              </div>
              <div className="reader-tool-group" role="group" aria-label="논문 관리">
                <p>논문 관리</p>
                <button onClick={() => openDocumentAction(() => setMetaOpen(true))}><Pencil size={16} aria-hidden="true" />정보 수정</button>
                <button onClick={() => openDocumentAction(() => setExportOpen(true))}><Download size={16} aria-hidden="true" />Obsidian 노트로 내보내기</button>
              </div>
            </div>
          </div>
        </div>
        {translationUnavailable && <p id="reader-translation-reason" className="reader-translation-reason">{translationUnavailable}</p>}
        <span className="sr-only" role="status" aria-atomic="false" aria-relevant="additions">
          {notices.map((notice) => <span key={notice.jobId}>{noticeLabel(notice)}. </span>)}
        </span>
      </header>
      {reloadError && (
        <p className="border-b border-line px-4 py-2 text-danger" role="alert">
          논문 정보를 새로 불러오지 못했습니다. {reloadError} <button className="ml-2 underline" onClick={() => void reloadPaper()}>다시 시도</button>
        </p>
      )}
      {paper.field === null && <FieldConfirmBar key={paper.id} />}
      <div
        className="reader-stage"
        data-compact={compact || undefined}
        data-panel={panelVisible || undefined}
        data-translation={translationOpen || undefined}
        data-full-panel={fullPanel || undefined}
        style={{ '--reader-split': `${split * 100}fr`, '--reader-rest': `${(1 - split) * 100}fr`, '--reader-pdf-split': `${trSplit * 100}fr`, '--reader-translation-rest': `${(1 - trSplit) * 100}fr` } as CSSProperties}
      >
        <div className="reader-source" id="reader-source">
          <div className="reader-pdf" id="reader-pdf" aria-hidden={!documentVisible || undefined} tabIndex={-1}
            ref={(node) => { pdfRef.current = node; if (node) node.inert = !documentVisible; }}>
            {paper.hasPdf ? <PdfPane /> : <PdfDropZone importJob={importJob} />}
          </div>
          {!compact && translationVisible && <Separator value={trSplit} min={0.3} max={0.7} label="원문 너비" controls="reader-pdf" onChange={setTrSplit} storageKey={TR_SPLIT_KEY} />}
          <section className="reader-translation" id="reader-translation" aria-label="번역문"
            aria-hidden={!translationVisible || undefined} hidden={!compact && !translationOpen}
            ref={(node) => { if (node) node.inert = !translationVisible; }}>
            {(translationOpen || translationVisited) && <TranslationPane visible={translationVisible} />}
          </section>
        </div>
        {!compact && panelVisible && !fullPanel && (
          <Separator value={split} min={translationOpen ? 0.5 : 0.35} max={0.75} label="읽기 영역 너비" controls="reader-source" onChange={translationOpen ? setPairedSplit : setPlainSplit} storageKey={translationOpen ? SPLIT_TR_KEY : SPLIT_KEY} />
        )}
        <section className="reader-panels" id="reader-panels" aria-labelledby="reader-panel-title" hidden={!panelVisible}>
          <header className="reader-panel-header">
            <h2 id="reader-panel-title" ref={panelHeading} tabIndex={-1}>{panelLabel}</h2>
            <button className="reader-button reader-icon-button" onClick={closePanel} aria-label={`${panelLabel} 닫기`} title="패널 닫기"><X size={17} aria-hidden="true" /></button>
          </header>
          <div ref={panelContent} className="reader-panel-content">
            {PANELS.map(({ id, Panel }) => (
              <div key={id} id={id === 'highlights' ? 'reader-notes' : undefined} hidden={tab !== id} data-tab={id}>
                {((panelVisible && tab === id) || visited.has(id)) && (
                  id === 'highlights' ? <HighlightsPanel />
                  : id === 'analysis' ? <AnalysisPanel blockedReason={!paper.hasPdf ? '새 분석을 시작하려면 PDF를 추가하세요.' : noText ? SCAN_TEXT : undefined} />
                  : !paper.hasPdf ? <Blocked text="PDF를 먼저 추가해 주세요." />
                  : noText ? <Blocked text={SCAN_TEXT} />
                  : <Suspense fallback={<Spinner text="불러오는 중…" />}><Panel /></Suspense>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
      {metaOpen && <MetadataDialog paper={paper} onClose={() => setMetaOpen(false)} onSaved={() => void reloadPaper()} />}
      {exportOpen && <ExportDialog onClose={() => setExportOpen(false)} />}
      {comparison && <ComparisonDialog libraryHref={libraryHref} resumeId={comparison.id} resumeJobId={comparison.jobId} onClose={() => setComparison(null)} />}
    </div>
  );
}

function Blocked({ text }: { text: string }) {
  return <p className="reader-blocked">{text}</p>;
}

type PdfAttachFailure = { fileName: string; message: string; retryFile?: File };

function PdfDropZone({ importJob }: { importJob: JobHandle }) {
  const { paper, reloadPaper } = usePaper();
  const [over, setOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [failure, setFailure] = useState<PdfAttachFailure | null>(null);
  const uploadInFlight = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const chooseRef = useRef<HTMLButtonElement>(null);

  const upload = async (file: File | undefined) => {
    if (!file || uploadInFlight.current || uploading || importJob.running) return;
    if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
      setFailure({ fileName: file.name, message: 'PDF 파일만 붙일 수 있습니다.' });
      return;
    }
    uploadInFlight.current = true;
    setFailure(null);
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const { jobId } = await api<{ jobId: string }>(`/api/papers/${paper.id}/pdf`, { method: 'POST', body: fd });
      importJob.attach(jobId);
    } catch (error) {
      const message = error instanceof ApiError ? error.message : '서버에 연결하지 못했습니다. 연결을 확인한 뒤 다시 시도하세요.';
      const retryable = !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;
      setFailure({ fileName: file.name, message, retryFile: retryable ? file : undefined });
    } finally {
      uploadInFlight.current = false;
      setUploading(false);
    }
  };

  if (importJob.running) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8">
        <div className="text-[14px] text-fg-muted">PDF 가져오는 중…</div>
        <div className="w-full max-w-md">
          <JobBar job={importJob.job} onCancel={() => void importJob.cancel()} />
        </div>
      </div>
    );
  }

  return (
    <div
      className="reader-dropzone"
      data-over={over || undefined}
      aria-busy={uploading}
      onDragOver={(e) => {
        e.preventDefault();
        if (!uploadInFlight.current && !uploading) setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        void upload(e.dataTransfer.files[0]);
      }}
      data-testid="pdf-dropzone"
    >
      <div className="reader-empty">
        <FileText size={28} strokeWidth={1.5} aria-hidden="true" />
        <h2>PDF를 추가하세요</h2>
        <p>이 논문에 첨부할 PDF를 선택하거나 여기에 끌어다 놓으세요.</p>
        {importJob.job?.message && importJob.job.status === 'done' && <div className="text-[13px] text-warning">{importJob.job.message}</div>}
        {importJob.job?.status === 'error' && <div role="alert" className="text-[13px] text-danger">{importJob.job.error}</div>}
        <button type="button" ref={chooseRef} className={primaryBtnCls} disabled={uploading} onClick={() => fileRef.current?.click()}>
          {uploading ? '올리는 중…' : failure ? '다른 PDF 선택' : 'PDF 선택'}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/pdf"
          hidden
          onChange={(e) => {
            void upload(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        {failure && (
          <div className="grid min-w-0 max-w-md gap-2 rounded-lg bg-danger-soft p-3">
            <div role="alert" className="break-words text-[13px] text-danger">
              <strong>PDF 첨부 실패: {failure.fileName}</strong><br />{failure.message}
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {failure.retryFile && <button type="button" className="reader-button" onClick={() => void upload(failure.retryFile)}>다시 시도</button>}
              <button type="button" className="reader-button" onClick={() => {
                setFailure(null);
                chooseRef.current?.focus();
              }}>오류 닫기</button>
            </div>
          </div>
        )}
        <button className="reader-button" disabled={uploading} onClick={() => void reloadPaper()}>
          다시 확인
        </button>
      </div>
    </div>
  );
}
