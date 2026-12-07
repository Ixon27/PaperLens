import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { PdfHighlighter, type Highlight, type PdfHighlighterUtils, type PdfScaleValue } from 'react-pdf-highlighter-extended';
import { Check, ChevronLeft, ChevronRight, Minus, Plus, Scan } from 'lucide-react';
import type { PDFViewer } from 'pdfjs-dist/types/web/pdf_viewer';
import { PAREN_CITATION_FIELDS, resolveField } from '../../shared/fields';
import { usePaper } from '../state/paper';
import { useSyncHover } from '../state/syncHover';
import { useViewer } from '../state/viewer';
import { entryReadingPage, flushReadingPage, readingPage, rememberReadingPage } from '../state/readingPosition';
import type { BlockDto, HighlightDto, HighlightPosition } from '../types';
import { HighlightContainer, type AppHighlight } from './HighlightContainer';
import { SelectionTip } from './SelectionTip';
import { detectBareNumber, detectCitation, type CiteHit } from './citation';
import { CitationPopover, type PopoverPos } from './CitationPopover';
import { ExplainLayer } from './ExplainLayer';
import { hitTest, rangesFor, showSync } from './syncHighlight';
import { usePdfDocument } from './usePdfDocument';
import { ALT_KEY } from '../labels';
import './reading.css';

/** Nearest sibling text-layer span (pdf.js interleaves `<br>`s between lines). */
function siblingSpan(el: Element, dir: 'prev' | 'next'): HTMLElement | null {
  let s = dir === 'prev' ? el.previousElementSibling : el.nextElementSibling;
  while (s && s.tagName !== 'SPAN') s = dir === 'prev' ? s.previousElementSibling : s.nextElementSibling;
  return s instanceof HTMLElement ? s : null;
}

/** Index of the character of `span` drawn under (x, y), measured glyph by glyph. */
function charIndexAt(span: HTMLElement, x: number, y: number): number | null {
  const text = span.firstChild;
  if (!text || text.nodeType !== Node.TEXT_NODE) return null;
  const range = document.createRange();
  const len = text.textContent?.length ?? 0;
  for (let i = 0; i < len; i++) {
    range.setStart(text, i);
    range.setEnd(text, i + 1);
    const r = range.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return i;
  }
  return null;
}

/** Character offset of the click inside `span`'s text, or null when the caret is not in it. */
function caretOffsetIn(span: HTMLElement, x: number, y: number): number | null {
  let node: Node | null = null;
  let offset = 0;
  if (typeof document.caretPositionFromPoint === 'function') {
    const p = document.caretPositionFromPoint(x, y);
    if (p) {
      node = p.offsetNode;
      offset = p.offset;
    }
  } else if (typeof document.caretRangeFromPoint === 'function') {
    const r = document.caretRangeFromPoint(x, y);
    if (r) {
      node = r.startContainer;
      offset = r.startOffset;
    }
  }
  // A pdf.js link (annotation layer) over the citation swallows the caret hit test.
  if (!node || !span.contains(node)) return charIndexAt(span, x, y);
  const range = document.createRange();
  range.setStart(span, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}

/** Text-layer span under the click — also when a pdf.js link annotation sits on top of it. */
function textSpanAt(e: React.MouseEvent): HTMLElement | null {
  const direct = e.target instanceof Element ? e.target.closest('.textLayer span') : null;
  if (direct instanceof HTMLElement) return direct;
  if (!(e.target instanceof Element) || !e.target.closest('.annotationLayer')) return null;
  const under = document.elementsFromPoint(e.clientX, e.clientY).find((el) => el.matches('.textLayer span'));
  return under instanceof HTMLElement ? under : null;
}

/** Citation under a plain click on the PDF text layer (plan step 10 "Click handling"). */
function citationAtClick(e: React.MouseEvent, parens: boolean): CiteHit | null {
  const span = textSpanAt(e);
  if (!span) return null;
  const prev = siblingSpan(span, 'prev');
  const next = siblingSpan(span, 'next');
  const prevText = prev?.textContent ?? '';
  const offset = caretOffsetIn(span, e.clientX, e.clientY);
  if (offset !== null) {
    const hit = detectCitation(prevText + (span.textContent ?? '') + (next?.textContent ?? ''), prevText.length + offset, { parens });
    if (hit) return hit;
  }
  if (prev) {
    const r = span.getBoundingClientRect(), p = prev.getBoundingClientRect();
    if (r.height < 0.8 * p.height && r.bottom < p.bottom - 0.15 * p.height) {
      const keys = detectBareNumber(span.textContent ?? '');
      if (keys) return { kind: 'numeric', keys };
    }
  }
  return null;
}

/** Saved highlight → the lib's Highlight shape, carrying our fields along. */
export function toAppHighlight(h: HighlightDto): AppHighlight {
  return { id: h.id, type: h.type, position: h.position, color: h.color, note: h.note, text: h.text };
}

const clampScale = (s: number) => Math.min(3, Math.max(0.5, Math.round(s * 100) / 100));

/** Keep sentence hover separate from the PDF viewer; never replace missing alignment with a whole-block highlight. */
function SyncHoverBridge({ paneRef, enabled }: { paneRef: RefObject<HTMLDivElement | null>; enabled: boolean }) {
  const { blocks } = usePaper();
  const { hover, setHover, clearHover, current } = useSyncHover();

  const itemIndex = useMemo(() => {
    const map = new Map<string, { block: BlockDto; start: number; end: number }>();
    for (const b of blocks ?? []) {
      if (!b.ko || !b.koSentences?.length) continue;
      for (const [page, item, start, end] of b.spans) map.set(`${page}:${item}`, { block: b, start, end });
    }
    return map;
  }, [blocks]);

  useEffect(() => {
    const pane = paneRef.current;
    if (!pane || !enabled) return;
    let raf = 0;
    let point: { x: number; y: number } | null = null;
    const clearPdfHover = () => clearHover('pdf');
    const resolve = () => {
      raf = 0;
      const hit = point && hitTest(point.x, point.y);
      const entry = hit && itemIndex.get(`${hit.page}:${hit.item}`);
      if (!hit || !entry) return clearPdfHover();
      const { block, start, end } = entry;
      const offset = Math.abs(hit.length - (end - start)) > 1 ? (hit.offset * (end - start)) / hit.length : hit.offset;
      const pos = start + offset;
      const list = block.koSentences;
      if (!list?.length) return clearPdfHover();
      const inside = list.findIndex((s) => s.start <= pos && pos < s.end);
      const before = list.findLastIndex((s) => s.start <= pos);
      const sentence = inside >= 0 ? inside : before;
      if (sentence < 0) return clearPdfHover();
      const cur = current();
      if (cur?.from === 'pdf' && cur.block === block.idx && cur.sentence === sentence) return;
      setHover({ block: block.idx, sentence, from: 'pdf' });
    };
    const onMove = (e: MouseEvent) => {
      point = { x: e.clientX, y: e.clientY };
      raf ||= requestAnimationFrame(resolve);
    };
    const onLeave = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      clearPdfHover();
    };
    pane.addEventListener('mousemove', onMove);
    pane.addEventListener('mouseleave', onLeave);
    return () => {
      pane.removeEventListener('mousemove', onMove);
      pane.removeEventListener('mouseleave', onLeave);
      cancelAnimationFrame(raf);
      clearPdfHover();
    };
  }, [paneRef, enabled, itemIndex, setHover, clearHover, current]);

  useEffect(() => {
    const block = hover && blocks?.find((b) => b.idx === hover.block);
    const sentence = block && hover ? block.koSentences?.[hover.sentence] : undefined;
    showSync(enabled && block?.spans.length && sentence ? rangesFor(block, sentence.start, sentence.end) : []);
  }, [hover, blocks, enabled]);

  useEffect(() => () => showSync([]), []);
  return null;
}

export function PdfPane() {
  const { paper, highlights, updateHighlight } = usePaper();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const pdf = usePdfDocument(paper.id, loadAttempt);
  const viewer = useViewer();
  const { utilsRef, currentPage, numPages, setCurrentPage, setNumPages, jumpToPage, showTranslation } = viewer;
  const paneRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState<PdfScaleValue>('page-width');
  const [areaMode, setAreaMode] = useState(false);
  const [pageInput, setPageInput] = useState<string | null>(null);
  const areaModeRef = useRef(areaMode);
  areaModeRef.current = areaMode;
  const paperRef = useRef(paper);
  paperRef.current = paper;
  const latestUtils = useRef<PdfHighlighterUtils | null>(null);
  const registration = useRef<{ viewer: PDFViewer; ready: boolean; dispose(): void } | null>(null);
  /** The viewer and the node in its scroll container that holds the explain markers and cards. */
  const [explain, setExplain] = useState<{ viewer: PDFViewer; host: HTMLDivElement } | null>(null);
  const [cite, setCite] = useState<{ hit: CiteHit; pos: PopoverPos } | null>(null);
  const closeCite = useCallback(() => setCite(null), []);
  const citationOpen = cite !== null;
  const citeViewer = explain?.viewer;

  useLayoutEffect(() => () => {
    registration.current?.dispose();
    registration.current = null;
    utilsRef.current = null;
    flushReadingPage(paper.id);
  }, [paper.id, utilsRef]);

  useLayoutEffect(() => {
    if (!citationOpen || !citeViewer) return;
    const viewport = citeViewer.container;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    const resize = new ResizeObserver(() => {
      if (viewport.clientWidth !== width || viewport.clientHeight !== height) closeCite();
    });
    resize.observe(viewport);
    viewport.addEventListener('scroll', closeCite, { passive: true });
    citeViewer.eventBus.on('scalechanging', closeCite);
    citeViewer.eventBus.on('rotationchanging', closeCite);
    return () => {
      resize.disconnect();
      viewport.removeEventListener('scroll', closeCite);
      citeViewer.eventBus.off('scalechanging', closeCite);
      citeViewer.eventBus.off('rotationchanging', closeCite);
    };
  }, [citationOpen, citeViewer, closeCite]);

  // Capture phase: a citation that is also a pdf.js internal link must open the popover instead of jumping.
  const onPaneClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (areaMode || !window.getSelection()?.isCollapsed) return;
    if (e.target instanceof Element && e.target.closest('.PdfHighlighter__tip-container, .pr-tip, [aria-haspopup="dialog"], dialog')) return;
    const hit = citationAtClick(e, PAREN_CITATION_FIELDS.has(resolveField(paper.field, paper.fieldSuggested)));
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    const box = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - box.left;
    const y = e.clientY - box.top;
    const left = Math.max(8, x - 16);
    // Lower half of the pane: open upward so the popover stays visible.
    const pos: PopoverPos = y > box.height * 0.55 ? { left, bottom: box.height - y + 12 } : { left, top: y + 14 };
    setCite({ hit, pos });
  };

  // MouseSelection only re-reads this callback after a drag, so read the toggle through a ref.
  const enableAreaSelection = useCallback((e: MouseEvent) => e.altKey || areaModeRef.current, []);

  const onUtils = useCallback(
    (utils: PdfHighlighterUtils) => {
      latestUtils.current = utils;
      const v = utils.getViewer();
      if (!v) return;
      if (registration.current?.viewer === v) {
        if (registration.current.ready) utilsRef.current = utils;
        return;
      }
      registration.current?.dispose();
      v.container.tabIndex = 0;
      v.container.setAttribute('role', 'region');
      v.container.setAttribute('aria-label', 'PDF 본문');
      // Explain markers are placed in the same scroll coordinate space as the PDF pages.
      const host = document.createElement('div');
      host.className = 'pr-explain-host';
      v.container.appendChild(host);
      const onPage = ({ pageNumber }: { pageNumber: number }) => {
        if (!active.ready) return;
        setCurrentPage(pageNumber);
        rememberReadingPage(paperRef.current, pageNumber);
      };
      const initialize = () => {
        if (active.ready || !v.getPageView(0)) return;
        // Let PDF.js finish its own first-page layout/visibility update before restoring a page.
        // Publish the viewer only after restoration so a source/quote jump cannot be overwritten.
        queueMicrotask(() => {
          if (registration.current !== active || active.ready) return;
          const total = v.pagesCount;
          const entry = entryReadingPage(window.location.hash, total);
          v.currentPageNumber = entry ?? Math.min(readingPage(paperRef.current), total);
          active.ready = true;
          utilsRef.current = latestUtils.current;
          setCurrentPage(v.currentPageNumber);
          setNumPages(total);
          if (entry !== undefined) rememberReadingPage(paperRef.current, entry);
        });
      };
      // utilsRef itself runs during PdfHighlighter's render. If pagesinit already fired,
      // defer React updates until the end of that render.
      const setup = setTimeout(() => {
        initialize();
        setExplain({ viewer: v, host });
      }, 0);
      const active = {
        viewer: v,
        ready: false,
        dispose() {
          clearTimeout(setup);
          v.eventBus.off('pagechanging', onPage);
          v.eventBus.off('pagesinit', initialize);
          host.remove();
        },
      };
      registration.current = active;
      v.eventBus.on('pagechanging', onPage);
      v.eventBus.on('pagesinit', initialize);
    },
    [utilsRef, setCurrentPage, setNumPages],
  );

  const updateRef = useRef(updateHighlight);
  updateRef.current = updateHighlight;
  const onAreaChange = useCallback((id: string, position: HighlightPosition, imageDataUrl: string) => {
    void updateRef.current(id, { position, imageDataUrl });
  }, []);

  const libHighlights = useMemo<Highlight[]>(() => highlights.map(toAppHighlight), [highlights]);

  const selectionTip = useMemo(() => <SelectionTip />, []);
  const container = useMemo(() => <HighlightContainer onAreaChange={onAreaChange} />, [onAreaChange]);

  const zoom = (delta: number) => {
    setScale((previous) => {
      const current = typeof previous === 'number' ? previous : (utilsRef.current?.getViewer()?.currentScale ?? 1);
      return clampScale(current + delta);
    });
  };

  // Cancel browser zoom only over the document, never over the app's toolbars or sidebar.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const onWheel = (event: WheelEvent) => {
      if ((!event.ctrlKey && !event.metaKey) || event.deltaY === 0 || !(event.target instanceof Element && event.target.closest('.PdfHighlighter'))) return;
      event.preventDefault();
      event.stopPropagation();
      const delta = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? pane.clientHeight : 1);
      setScale((previous) => {
        const current = typeof previous === 'number' ? previous : (utilsRef.current?.getViewer()?.currentScale ?? 1);
        return clampScale(current * Math.exp(-delta * 0.002));
      });
    };
    pane.addEventListener('wheel', onWheel, { passive: false, capture: true });
    return () => pane.removeEventListener('wheel', onWheel, true);
  }, [utilsRef]);

  const turnTo = (page: number) => {
    if (!Number.isInteger(page) || page < 1 || page > numPages) return;
    jumpToPage(page);
    rememberReadingPage(paper, page);
  };

  return (
    <div className="flex h-full flex-col">
      <div className="reader-pdf-toolbar">
        <form
          aria-label="쪽 이동"
          onSubmit={(event) => {
            event.preventDefault();
            if (pageInput === null) return;
            turnTo(Number(pageInput));
            setPageInput(null);
          }}
        >
          <button type="button" className="reader-button reader-icon-button" aria-label="이전 쪽" title="이전 쪽" aria-disabled={!numPages || currentPage <= 1} onClick={() => {
            turnTo(currentPage - 1);
          }}>
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <input
            className="pr-input reader-page-number"
            type="number"
            inputMode="numeric"
            min={1}
            max={numPages || undefined}
            step={1}
            required
            disabled={!numPages}
            value={pageInput ?? currentPage}
            onChange={(event) => setPageInput(event.target.value)}
            onBlur={() => setPageInput(null)}
            aria-label="이동할 쪽"
            aria-describedby="reader-page-total"
          />
          <span id="reader-page-total" className="reader-page-total" data-testid="page-indicator">
            <span aria-hidden="true">/ </span><span className="sr-only">전체 쪽 수: </span>{numPages || paper.pageCount || '–'}
          </span>
          <button type="button" className="reader-button reader-icon-button" aria-label="다음 쪽" title="다음 쪽" aria-disabled={!numPages || currentPage >= numPages} onClick={() => {
            turnTo(currentPage + 1);
          }}>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </form>
        <div role="group" aria-label="PDF 확대">
          <button className="reader-button reader-icon-button" onClick={() => zoom(-0.1)} title="축소" aria-label="축소"><Minus size={15} aria-hidden="true" /></button>
          <button className="reader-button" onClick={() => setScale('page-width')} aria-pressed={scale === 'page-width'} title="폭 맞춤">
            {typeof scale === 'number' ? <>{Math.round(scale * 100)}%<span className="sr-only"> · 폭 맞춤</span></> : '폭 맞춤'}
          </button>
          <button className="reader-button reader-icon-button" onClick={() => zoom(0.1)} title="확대" aria-label="확대"><Plus size={15} aria-hidden="true" /></button>
        </div>
        <button className="reader-button reader-area-button" onClick={() => setAreaMode((mode) => !mode)} aria-label="영역 선택" aria-pressed={areaMode} title={`영역 선택 (${ALT_KEY} + 드래그)`}>
          {areaMode ? <Check size={15} aria-hidden="true" /> : <Scan size={15} aria-hidden="true" />}
          {areaMode ? '영역 선택 중' : '영역 선택'}
        </button>
      </div>
      <div ref={paneRef} tabIndex={-1} className="pdf-pane relative min-h-0 flex-1" onClickCapture={onPaneClick}>
        <SyncHoverBridge paneRef={paneRef} enabled={showTranslation} />
        {pdf instanceof Error
          ? <div className="space-y-2 p-6 text-[13px]">
              <p role="alert" className="text-danger">PDF를 열지 못했습니다: {pdf.message}</p>
              <button className="reader-button border border-line-strong" onClick={() => {
                paneRef.current?.focus({ preventScroll: true });
                setLoadAttempt((attempt) => attempt + 1);
              }}>PDF 다시 열기</button>
            </div>
          : pdf ? (
            <PdfHighlighter
              pdfDocument={pdf}
              highlights={libHighlights}
              enableAreaSelection={enableAreaSelection}
              selectionTip={selectionTip}
              pdfScaleValue={scale}
              utilsRef={onUtils}
              textSelectionColor="rgba(35,178,255,0.3)"
            >
              {container}
            </PdfHighlighter>
          ) : <div role="status" className="p-6 text-[13px] text-fg-muted">PDF 불러오는 중…</div>}
        {cite && <CitationPopover paperId={paper.id} hit={cite.hit} pos={cite.pos} onClose={closeCite} />}
        {explain && <ExplainLayer viewer={explain.viewer} host={explain.host} />}
      </div>
    </div>
  );
}
