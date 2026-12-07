import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type Dispatch, type MutableRefObject, type ReactNode } from 'react';
import type { Highlight, PdfHighlighterUtils } from 'react-pdf-highlighter-extended';
import { rangesFor, showSource } from '../pdf/syncHighlight';
import type { AskInput, BlockDto } from '../types';
import type { BackgroundResultNotice, ReaderResultTool } from './backgroundNotices';
import { discussionRequests, initialDiscussion, type DiscussionAction, type DiscussionRequests } from './discussionRequests';

export type TabId = 'overview' | 'analysis' | 'figures' | 'mindmap' | 'lineage' | 'citations' | 'highlights' | 'quiz' | 'presentation';
export type PdfMode = 'split' | 'full-panel';
export type ReaderPane = 'document' | 'translation' | 'panel';

export interface ViewerState {
  utilsRef: MutableRefObject<PdfHighlighterUtils | null>;
  /** Scroll the PDF to page n (switches back to split view first if the PDF is hidden). */
  jumpToPage(n: number): void;
  viewHighlight(highlight: Highlight): void;
  scrollToBlock(b: BlockDto): void;
  revealSource(block: BlockDto, start: number, end: number): void;
  /** Updated by PdfPane from the viewer eventBus 'pagechanging' event. */
  currentPage: number;
  setCurrentPage(n: number): void;
  numPages: number;
  setNumPages(n: number): void;
  /** Open 요약·토론 and send `input` to 토론. */
  requestAsk(input: AskInput): void;
  discussion: DiscussionRequests;
  dispatchDiscussion: Dispatch<DiscussionAction>;
  figureFocus: { anchor: string; autoStart: boolean; nonce: number; jobId?: string } | null;
  openFigure(anchor: string, autoStart: boolean, jobId?: string): void;
  takeFigureFocus(nonce: number): void;
  resultFocus: { tool: ReaderResultTool; nonce: number; status: BackgroundResultNotice['status'] } | null;
  requestResultFocus(tool: ReaderResultTool, status: BackgroundResultNotice['status']): void;
  takeResultFocus(nonce: number): void;
  compact: boolean;
  primaryPane: ReaderPane;
  readDocument(): void;
  documentButtonRef: MutableRefObject<HTMLButtonElement | null>;
  tab: TabId;
  setTab(t: TabId): void;
  pdfMode: PdfMode;
  setPdfMode(m: PdfMode): void;
  /** Translation pane right of the PDF. */
  showTranslation: boolean;
  setShowTranslation(on: boolean): void;
  /** Whether a reader tool is open in the wide layout. */
  sidebarOpen: boolean;
  setSidebarOpen(on: boolean): void;
  /** Whether that tool occupies reading space at the current window width. */
  panelVisible: boolean;
  /** Open 요약·토론 and bring its 키워드 사전 into view. */
  showKeywords(): void;
  /** Bumped by showKeywords. */
  keywordsFocus: number;
  /** Bumped whenever a term is saved, so the 키워드 사전 reloads. */
  termsVersion: number;
  bumpTerms(): void;
}

const ViewerContext = createContext<ViewerState | null>(null);

export const BLOCK_HIGHLIGHT_ID = '__block';

/**
 * Highlight covering a block's lines. Top-left PDF points are already the lib's `Scaled` space.
 * A paragraph continued on the next page carries that page on its later lines.
 */
export function blockHighlight(b: BlockDto): Highlight {
  const rects = b.lines.map(([x1, y1, x2, y2, page]) => ({ x1, y1, x2, y2, width: b.pageW, height: b.pageH, pageNumber: page ?? b.page }));
  const first = rects.filter((r) => r.pageNumber === b.page);
  const boundingRect = {
    x1: Math.min(...first.map((r) => r.x1)),
    y1: Math.min(...first.map((r) => r.y1)),
    x2: Math.max(...first.map((r) => r.x2)),
    y2: Math.max(...first.map((r) => r.y2)),
    width: b.pageW,
    height: b.pageH,
    pageNumber: b.page,
  };
  return { id: BLOCK_HIGHLIGHT_ID, type: 'text', position: { boundingRect, rects } };
}

const TAB_KEY = 'pr.tab';
const TABS: TabId[] = ['overview', 'analysis', 'figures', 'mindmap', 'lineage', 'citations', 'highlights', 'quiz', 'presentation'];

function storedTab(): TabId {
  const saved = localStorage.getItem(TAB_KEY);
  // 채팅 was its own tab before 요약·토론 took it in.
  if (saved === 'chat') return 'overview';
  return TABS.find((t) => t === saved) ?? 'overview';
}

/** A boolean kept in localStorage across papers and launches. */
function useStoredFlag(key: string, fallback: boolean, entryOverride?: boolean): [boolean, (on: boolean) => void] {
  const [value, setValue] = useState(() => {
    if (entryOverride !== undefined) return entryOverride;
    const saved = localStorage.getItem(key);
    return saved === null ? fallback : saved === '1';
  });
  const set = useCallback(
    (on: boolean) => {
      localStorage.setItem(key, on ? '1' : '0');
      setValue(on);
    },
    [key],
  );
  return [value, set];
}

const COMPACT_READER = '(max-width: 48rem)';
const isCompactReader = () => window.matchMedia(COMPACT_READER).matches;
function subscribeCompactReader(onChange: () => void) {
  const media = window.matchMedia(COMPACT_READER);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

export function ViewerProvider({ children }: { children: ReactNode }) {
  const [entry] = useState(() => new URLSearchParams(window.location.search).get('view'));
  const compact = useSyncExternalStore(subscribeCompactReader, isCompactReader);
  const [primaryPane, setPrimaryPane] = useState<ReaderPane>(() => entry === 'analysis' ? 'panel' : 'document');
  const documentButtonRef = useRef<HTMLButtonElement | null>(null);
  const utilsRef = useRef<PdfHighlighterUtils | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [discussion, dispatchDiscussion] = useReducer(discussionRequests, initialDiscussion);
  const askNonce = useRef(0);
  const [figureFocus, setFigureFocus] = useState<ViewerState['figureFocus']>(null);
  const [resultFocus, setResultFocus] = useState<ViewerState['resultFocus']>(null);
  const resultNonce = useRef(0);
  const [pdfMode, setPdfMode] = useState<PdfMode>('split');
  const [showTranslation, storeShowTranslation] = useStoredFlag('pr.showTranslation', false, entry === 'read' ? false : undefined);
  const [sidebarOpen, storeSidebarOpen] = useStoredFlag('pr.sidebarOpen', false, entry === 'analysis' ? true : entry === 'read' ? false : undefined);
  const panelVisible = sidebarOpen && (!compact || primaryPane === 'panel');
  const setShowTranslation = useCallback((on: boolean) => {
    storeShowTranslation(on);
    setPrimaryPane(on ? 'translation' : (pane) => pane === 'translation' ? 'document' : pane);
  }, [storeShowTranslation]);
  const setSidebarOpen = useCallback((on: boolean) => {
    storeSidebarOpen(on);
    setPrimaryPane(on ? 'panel' : (pane) => pane === 'panel' ? 'document' : pane);
  }, [storeSidebarOpen]);
  const [keywordsFocus, setKeywordsFocus] = useState(0);
  const [termsVersion, setTermsVersion] = useState(0);
  const bumpTerms = useCallback(() => setTermsVersion((v) => v + 1), []);
  const [tab, setTabState] = useState<TabId>(() => entry === 'analysis' ? 'analysis' : storedTab());
  const tabRef = useRef(tab);
  const paneRef = useRef({ compact, primaryPane, pdfMode });
  paneRef.current = { compact, primaryPane, pdfMode };
  const pendingHighlight = useRef<Highlight | null>(null);
  const sourceCleanup = useRef<(() => void) | null>(null);
  const sourceTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    sourceCleanup.current?.();
    clearTimeout(sourceTimer.current);
    showSource([]);
  }, []);

  const setTab = useCallback((t: TabId) => {
    if (t !== tabRef.current) {
      tabRef.current = t;
      setPdfMode('split');
    }
    localStorage.setItem(TAB_KEY, t);
    setTabState(t);
  }, []);

  const readDocument = useCallback(() => {
    const pane = paneRef.current;
    if (pane.compact && pane.primaryPane !== 'document') documentButtonRef.current?.focus({ preventScroll: true });
    setPrimaryPane('document');
    if (!pane.compact && pane.pdfMode === 'full-panel') setPdfMode('split');
  }, []);

  const jumpToPage = useCallback((n: number) => {
    readDocument();
    const viewer = utilsRef.current?.getViewer();
    if (viewer && n >= 1 && n <= viewer.pagesCount) viewer.currentPageNumber = n;
  }, [readDocument]);

  const scrollToSavedHighlight = useCallback((highlight: Highlight, focus: boolean) => {
    const utils = utilsRef.current;
    const viewer = utils?.getViewer();
    if (!utils || !viewer?.getPageView(highlight.position.boundingRect.pageNumber - 1)?.viewport) return;
    if (focus) viewer.container.focus({ preventScroll: true });
    utils.scrollToHighlight(highlight);
  }, []);

  const viewHighlight = useCallback((highlight: Highlight) => {
    const pane = paneRef.current;
    if (pane.compact ? pane.primaryPane !== 'document' : pane.pdfMode === 'full-panel') {
      pendingHighlight.current = highlight;
      readDocument();
    } else {
      scrollToSavedHighlight(highlight, false);
    }
  }, [readDocument, scrollToSavedHighlight]);

  useLayoutEffect(() => {
    const highlight = pendingHighlight.current;
    if (!highlight || (compact ? primaryPane !== 'document' : pdfMode === 'full-panel')) return;
    // Wait until the PDF is visible and no longer inert before transferring focus and scrolling.
    pendingHighlight.current = null;
    scrollToSavedHighlight(highlight, true);
  }, [compact, primaryPane, pdfMode, scrollToSavedHighlight]);

  const scrollToBlock = useCallback((b: BlockDto) => {
    readDocument();
    const utils = utilsRef.current;
    if (!utils?.getViewer()?.getPageView(b.page - 1)?.viewport) return;
    utils.scrollToHighlight(blockHighlight(b));
  }, [readDocument]);

  const revealSource = useCallback((block: BlockDto, start: number, end: number) => {
    const pane = paneRef.current;
    const wasHidden = pane.compact ? pane.primaryPane !== 'document' : pane.pdfMode === 'full-panel';
    readDocument();
    sourceCleanup.current?.();
    clearTimeout(sourceTimer.current);
    showSource([]);
    const page = block.spans.find(([, , from, to]) => from < end && to > start)?.[0] ?? block.page;
    const deadline = Date.now() + 5000;
    const go = () => {
      // A saved quiz can load before PdfHighlighter has constructed its page views.
      const viewer = utilsRef.current?.getViewer();
      if (!viewer?.getPageView(page - 1)?.viewport) {
        if (Date.now() < deadline) {
          const frame = requestAnimationFrame(go);
          sourceCleanup.current = () => cancelAnimationFrame(frame);
        }
        return;
      }
      sourceCleanup.current = null;
      if (!block.spans.length) {
        scrollToBlock(block);
        return;
      }
      const pane = viewer.container;
      const paint = () => {
        const ranges = rangesFor(block, start, end);
        const first = ranges.find((range) => range.startContainer.parentElement?.closest('.page')?.getAttribute('data-page-number') === String(page));
        const target = first?.getBoundingClientRect();
        if (!target?.height) return false;
        const viewport = pane.getBoundingClientRect();
        const x = target.left - viewport.left;
        const y = target.top - viewport.top;
        if (viewer.currentPageNumber !== page || y < 16 || y + target.height > pane.clientHeight - 16) pane.scrollTop += y - 24;
        if (x < 12 || x + target.width > pane.clientWidth - 12) pane.scrollLeft += x - 16;
        showSource(ranges);
        sourceTimer.current = window.setTimeout(() => {
          showSource([]);
          sourceTimer.current = undefined;
        }, 6000);
        return true;
      };
      if (paint()) return;
      const cleanup = () => {
        viewer.eventBus.off('textlayerrendered', onRendered);
        pane.removeEventListener('wheel', cleanup, true);
        pane.removeEventListener('pointerdown', cleanup, true);
        pane.removeEventListener('keydown', cleanup, true);
        clearTimeout(timeout);
        if (sourceCleanup.current === cleanup) sourceCleanup.current = null;
      };
      const onRendered = (e: { pageNumber: number }) => {
        if (e.pageNumber === page && paint()) cleanup();
      };
      const timeout = setTimeout(cleanup, 5000);
      viewer.eventBus.on('textlayerrendered', onRendered);
      pane.addEventListener('wheel', cleanup, { capture: true, passive: true });
      pane.addEventListener('pointerdown', cleanup, true);
      pane.addEventListener('keydown', cleanup, true);
      sourceCleanup.current = cleanup;
      if (page === block.page) scrollToBlock(block);
      else viewer.currentPageNumber = page;
      if (paint()) cleanup();
    };
    if (wasHidden) {
      const frame = requestAnimationFrame(go);
      sourceCleanup.current = () => cancelAnimationFrame(frame);
    } else go();
  }, [readDocument, scrollToBlock]);

  const requestAsk = useCallback(
    (input: AskInput) => {
      dispatchDiscussion({ type: 'enqueue', nonce: ++askNonce.current, ask: input });
      setTab('overview');
      setSidebarOpen(true);
    },
    [setTab, setSidebarOpen],
  );

  const showKeywords = useCallback(() => {
    setTab('overview');
    setSidebarOpen(true);
    setKeywordsFocus((n) => n + 1);
  }, [setTab, setSidebarOpen]);

  const openFigure = useCallback((anchor: string, autoStart: boolean, jobId?: string) => {
    setFigureFocus({ anchor, autoStart, nonce: Date.now() + Math.random(), jobId });
    setTab('figures');
    setSidebarOpen(true);
  }, [setTab, setSidebarOpen]);
  const takeFigureFocus = useCallback((nonce: number) => {
    setFigureFocus((focus) => focus?.nonce === nonce ? null : focus);
  }, []);

  const requestResultFocus = useCallback((tool: ReaderResultTool, status: BackgroundResultNotice['status']) => {
    setResultFocus({ tool, status, nonce: ++resultNonce.current });
  }, []);
  const takeResultFocus = useCallback((nonce: number) => {
    setResultFocus((focus) => focus?.nonce === nonce ? null : focus);
  }, []);

  const value = useMemo<ViewerState>(
    () => ({
      utilsRef,
      jumpToPage,
      viewHighlight,
      scrollToBlock,
      revealSource,
      currentPage,
      setCurrentPage,
      numPages,
      setNumPages,
      requestAsk,
      discussion,
      dispatchDiscussion,
      figureFocus,
      openFigure,
      takeFigureFocus,
      resultFocus,
      requestResultFocus,
      takeResultFocus,
      compact,
      primaryPane,
      readDocument,
      documentButtonRef,
      tab,
      setTab,
      pdfMode,
      setPdfMode,
      showTranslation,
      setShowTranslation,
      sidebarOpen,
      setSidebarOpen,
      panelVisible,
      showKeywords,
      keywordsFocus,
      termsVersion,
      bumpTerms,
    }),
    [
      jumpToPage,
      viewHighlight,
      scrollToBlock,
      revealSource,
      currentPage,
      numPages,
      requestAsk,
      discussion,
      figureFocus,
      openFigure,
      takeFigureFocus,
      resultFocus,
      requestResultFocus,
      takeResultFocus,
      compact,
      primaryPane,
      readDocument,
      tab,
      setTab,
      pdfMode,
      showTranslation,
      setShowTranslation,
      sidebarOpen,
      setSidebarOpen,
      panelVisible,
      showKeywords,
      keywordsFocus,
      termsVersion,
      bumpTerms,
    ],
  );
  return <ViewerContext.Provider value={value}>{children}</ViewerContext.Provider>;
}

export function useViewer(): ViewerState {
  const v = useContext(ViewerContext);
  if (!v) throw new Error('useViewer must be used inside ViewerProvider');
  return v;
}
