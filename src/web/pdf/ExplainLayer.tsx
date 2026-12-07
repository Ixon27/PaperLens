import { Sparkles } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PDFViewer } from 'pdfjs-dist/types/web/pdf_viewer';
import { api } from '../api';
import { useToast } from '../components/Toast';
import { usePaper } from '../state/paper';
import type { BlockDto, ExplanationDto, ThreadDto } from '../types';
import { anchorId, anchorOf, captionLabel, type ExplainAnchor } from '../../shared/explain';
import { CARD_MIN, ExplainCard, ExplainConsent, type CardSize } from './ExplainCard';

interface PageView {
  div: HTMLDivElement;
  canvas?: HTMLCanvasElement | null;
}

const pageView = (viewer: PDFViewer, page: number) => viewer.getPageView(page - 1) as PageView | undefined;

const hasPageImage = (viewer: PDFViewer, anchor: ExplainAnchor) => {
  const canvas = anchor.type === 'section' ? null : pageView(viewer, anchor.page)?.canvas;
  return Boolean(canvas?.width && canvas.height);
};

const SIZE_KEY = 'pr.explainCard.size';
const DEFAULT_SIZE: CardSize = { w: 420, h: 460 };
const LAYOUT_EVENTS = ['pagesinit', 'scalechanging', 'rotationchanging'];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function readSize(): CardSize {
  try {
    const v = JSON.parse(localStorage.getItem(SIZE_KEY) ?? 'null') as Partial<CardSize> | null;
    if (v && Number.isFinite(v.w) && Number.isFinite(v.h)) return { w: Math.max(CARD_MIN.w, v.w!), h: Math.max(CARD_MIN.h, v.h!) };
  } catch {
    // fall back to the default size
  }
  return DEFAULT_SIZE;
}

/** The drawn page as a PNG data URL (at most 1600 px on its long side), or null before it is drawn. */
function capturePage(viewer: PDFViewer, page: number): string | null {
  const canvas = pageView(viewer, page)?.canvas;
  if (!canvas?.width || !canvas.height) return null;
  const r = Math.min(1, 1600 / Math.max(canvas.width, canvas.height));
  const out = document.createElement('canvas');
  out.width = Math.round(canvas.width * r);
  out.height = Math.round(canvas.height * r);
  const ctx = out.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(canvas, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

interface Marker {
  id: string;
  anchor: ExplainAnchor;
  block: BlockDto;
}

/** A marker's spot in the PDF scroll content, and its page width. */
interface Spot {
  left: number;
  top: number;
  pageWidth: number;
}

export function explanationMarkerLabel(anchor: ExplainAnchor, action: string) {
  const text = anchor.key.replace(/\s+/g, ' ').trim();
  const identity = anchor.type === 'section' ? `섹션 ${text}` : captionLabel(text)?.label ?? text;
  return `${identity} · ${anchor.page}쪽 · ${action}`;
}

/**
 * Explain markers beside section headings and figure/table captions, and their cards. Rendered into
 * `host`, a node inside the viewer's scroll container, so everything scrolls with the pages.
 */
export function ExplainLayer({ viewer, host }: { viewer: PDFViewer; host: HTMLElement }) {
  const { paper, blocks } = usePaper();
  return <PaperExplainLayer key={paper.id} paperId={paper.id} blocks={blocks} viewer={viewer} host={host} />;
}

function PaperExplainLayer({ paperId, blocks, viewer, host }: { paperId: string; blocks: BlockDto[] | null; viewer: PDFViewer; host: HTMLElement }) {
  const toast = useToast();
  /** By anchorId. */
  const [explanations, setExplanations] = useState<Map<string, ExplanationDto>>(() => new Map());
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [consent, setConsent] = useState<{ marker: Marker; withImage: boolean } | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  /** Cards opened this session; minimized ones stay mounted (hidden) so an answer keeps streaming. */
  const [mounted, setMounted] = useState<string[]>([]);
  const [creating, setCreating] = useState<Set<string>>(() => new Set());
  const creatingNow = useRef(new Map<string, AbortController>());
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const [size, setSize] = useState(readSize);
  const [tick, setTick] = useState(0);
  const markerButtons = useRef(new Map<string, HTMLButtonElement>());
  const origin = useRef<{ id: string; marker: string } | null>(null);
  const requestedMarker = useRef<string | null>(null);
  const [horizontalScroll, setHorizontalScroll] = useState(0);
  /** Page images for cards created this session whose explanation is still to be written (null: no image). */
  const autoStart = useRef(new Map<string, string | null>());

  const markers = useMemo(() => {
    const out: Marker[] = [];
    for (let i = 0; i < (blocks?.length ?? 0); i++) {
      const a = anchorOf(blocks!, i);
      if (a) out.push({ id: anchorId(a), anchor: a, block: blocks![i] });
    }
    return out;
  }, [blocks]);

  useEffect(() => {
    const controller = new AbortController();
    api<ExplanationDto[]>(`/api/papers/${paperId}/explanations`, { signal: controller.signal }).then((list) => {
      if (controller.signal.aborted) return;
      setExplanations(new Map(list.map((e) => [anchorId(e.anchor), e])));
      setListState('ready');
    }, (error: Error) => {
      if (controller.signal.aborted) return;
      setListState('error');
      toast(error.message, { tone: 'error' });
    });
    return () => controller.abort();
  }, [paperId, loadAttempt, toast]);

  useEffect(() => () => {
    for (const controller of creatingNow.current.values()) controller.abort();
    creatingNow.current.clear();
  }, []);

  // Page boxes move when pages appear, on zoom or rotation, and when the pane resizes.
  useEffect(() => {
    let raf = 0;
    const bump = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setTick((t) => t + 1));
    };
    for (const name of LAYOUT_EVENTS) viewer.eventBus.on(name, bump);
    const ro = new ResizeObserver(bump);
    if (viewer.viewer) ro.observe(viewer.viewer);
    ro.observe(viewer.container);
    bump();
    return () => {
      for (const name of LAYOUT_EVENTS) viewer.eventBus.off(name, bump);
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [viewer]);

  const spots = useMemo(() => {
    const out = new Map<string, Spot>();
    for (const m of markers) {
      const d = pageView(viewer, m.anchor.page)?.div;
      if (!d?.clientWidth) continue;
      const sx = d.clientWidth / m.block.pageW;
      const sy = d.clientHeight / m.block.pageH;
      const [x1, y1, x2, y2] = m.block.lines[0];
      let left: number;
      let top: number;
      if (m.anchor.type === 'section') {
        left = d.offsetLeft + x2 * sx + 6;
        top = d.offsetTop + ((y1 + y2) / 2) * sy - 12;
        if (left > d.offsetLeft + d.clientWidth - 28) left = d.offsetLeft + x1 * sx - 30;
      } else {
        // Left margin, just above the caption: a figure sits above its caption and a table below.
        left = Math.max(d.offsetLeft + 2, d.offsetLeft + x1 * sx - 30);
        top = d.offsetTop + y1 * sy - 26;
      }
      out.set(m.id, { left, top, pageWidth: d.clientWidth });
    }
    return out;
    // `tick` stands for the page layout read here.
  }, [markers, viewer, tick]);

  const byId = useMemo(() => new Map([...explanations.values()].map((e) => [e.id, e])), [explanations]);

  const show = useCallback((id: string, marker: string) => {
    origin.current = { id, marker };
    setHorizontalScroll(viewer.container.scrollLeft);
    setOpenId(id);
    setMounted((list) => (list.includes(id) ? list : [...list, id]));
  }, [viewer]);

  const close = useCallback((id: string) => {
    const from = origin.current;
    if (from?.id !== id) return;
    requestedMarker.current = null;
    origin.current = null;
    setOpenId(null);
    const pane = viewer.container;
    const marker = markerButtons.current.get(from.marker);
    (marker ?? pane).focus({ preventScroll: true });
    if (!marker) return;
    // Restore a visible focus target, moving only the PDF scroll container as needed.
    const view = pane.getBoundingClientRect();
    const rect = marker.getBoundingClientRect();
    if (rect.top < view.top) pane.scrollTop += rect.top - view.top - 4;
    else if (rect.bottom > view.top + pane.clientHeight) pane.scrollTop += rect.bottom - view.top - pane.clientHeight + 4;
    if (rect.left < view.left) pane.scrollLeft += rect.left - view.left - 4;
    else if (rect.right > view.left + pane.clientWidth) pane.scrollLeft += rect.right - view.left - pane.clientWidth + 4;
  }, [viewer]);

  useLayoutEffect(() => {
    if (openId === null) return;
    const pane = viewer.container;
    const onScroll = () => setHorizontalScroll(pane.scrollLeft);
    pane.addEventListener('scroll', onScroll, { passive: true });
    return () => pane.removeEventListener('scroll', onScroll);
  }, [openId, viewer]);

  const open = (m: Marker) => {
    if (listState === 'error') {
      setListState('loading');
      setLoadAttempt((attempt) => attempt + 1);
      return;
    }
    if (listState !== 'ready' || creatingNow.current.has(m.id)) return;
    requestedMarker.current = m.id;
    const existing = explanations.get(m.id);
    if (existing && (existing.answered || mounted.includes(existing.id))) {
      if (openId === existing.id) close(existing.id);
      else show(existing.id, m.id);
      return;
    }
    setConsent({ marker: m, withImage: hasPageImage(viewer, m.anchor) });
  };

  const approve = async () => {
    if (!consent) return;
    const { marker: m, withImage } = consent;
    if (creatingNow.current.has(m.id)) return;
    const image = withImage ? capturePage(viewer, m.anchor.page) : null;
    if (withImage && !image) {
      setConsent({ marker: m, withImage: false });
      return;
    }
    setConsent(null);
    const controller = new AbortController();
    creatingNow.current.set(m.id, controller);
    setCreating((s) => new Set(s).add(m.id));
    try {
      const existing = explanations.get(m.id);
      const e = existing ?? await api<ExplanationDto>(`/api/papers/${paperId}/explanations`, {
        method: 'POST', json: { anchor: m.anchor }, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!e.answered) autoStart.current.set(e.id, image);
      if (e !== existing) setExplanations((map) => new Map(map).set(anchorId(e.anchor), e));
      if (requestedMarker.current === m.id) show(e.id, m.id);
      else if (!e.answered) setMounted((list) => list.includes(e.id) ? list : [...list, e.id]);
    } catch (err) {
      if (!controller.signal.aborted) toast((err as Error).message, { tone: 'error' });
    } finally {
      creatingNow.current.delete(m.id);
      if (!controller.signal.aborted) setCreating((s) => {
        const next = new Set(s);
        next.delete(m.id);
        return next;
      });
    }
  };

  const takeStartImage = useCallback((id: string) => {
    const image = autoStart.current.get(id);
    autoStart.current.delete(id);
    return image;
  }, []);

  const onThread = useCallback((t: ThreadDto, answered: boolean) => {
    setExplanations((map) => {
      for (const [key, e] of map) {
        if (e.id === t.id) return new Map(map).set(key, { ...e, ...t, answered: e.answered || answered });
      }
      return map;
    });
  }, []);

  const onDeleted = useCallback((id: string) => {
    close(id);
    autoStart.current.delete(id);
    setExplanations((map) => new Map([...map].filter(([, e]) => e.id !== id)));
    setMounted((list) => list.filter((x) => x !== id));
    setBusy((s) => {
      const next = new Set(s);
      next.delete(id);
      return next;
    });
  }, [close]);

  const setCardBusy = useCallback((id: string, on: boolean) => {
    setBusy((s) => {
      if (s.has(id) === on) return s;
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const onResize = useCallback((next: CardSize) => {
    setSize(next);
    localStorage.setItem(SIZE_KEY, JSON.stringify(next));
  }, []);

  const cardBox = (e: ExplanationDto) => {
    const spot = spots.get(anchorId(e.anchor));
    if (!spot) return null;
    const maxWidth = Math.max(0, Math.min(spot.pageWidth, viewer.container.clientWidth) - 16);
    const w = Math.min(size.w, maxWidth);
    const minLeft = horizontalScroll + 8;
    const maxLeft = horizontalScroll + viewer.container.clientWidth - w - 8;
    return { left: clamp(spot.left - 12, minLeft, Math.max(minLeft, maxLeft)), top: spot.top + 32, maxWidth };
  };

  // Bring a card that just opened into view inside the PDF (not by scrolling the window's panes).
  const openExplanation = openId ? byId.get(openId) : undefined;
  const openTop = openExplanation ? cardBox(openExplanation)?.top : undefined;
  useLayoutEffect(() => {
    if (openTop === undefined) return;
    const c = viewer.container;
    const top = openTop - 8;
    const bottom = openTop + Math.min(size.h, c.clientHeight - 16) + 8;
    if (bottom > c.scrollTop + c.clientHeight) c.scrollTop = Math.min(top, bottom - c.clientHeight);
    else if (top < c.scrollTop) c.scrollTop = top;
    // Only when a card opens, not while it streams or the layout shifts.
  }, [openId]);

  return createPortal(
    <>
      {markers.map((m) => {
        const spot = spots.get(m.id);
        if (!spot) return null;
        const e = explanations.get(m.id);
        const spinning = creating.has(m.id) || (e !== undefined && busy.has(e.id));
        const label = explanationMarkerLabel(m.anchor, listState === 'error' ? '설명 다시 불러오기' : e?.answered ? '저장된 설명 열기' : '설명');
        return (
          <button
            key={m.id}
            ref={(button) => {
              if (button) markerButtons.current.set(m.id, button);
              else markerButtons.current.delete(m.id);
            }}
            className={`absolute grid h-6 w-6 place-items-center rounded-md border shadow-sm transition-colors duration-150 ${
              e?.answered ? 'border-accent/60 bg-accent-soft text-accent' : 'border-line bg-surface/90 text-fg-muted hover:text-fg'
            }`}
            style={{ left: spot.left, top: spot.top }}
            aria-label={label}
            disabled={listState === 'loading' || creating.has(m.id)}
            aria-haspopup="dialog"
            aria-expanded={consent?.marker.id === m.id || (e !== undefined && openId === e.id)}
            aria-controls={e && mounted.includes(e.id) ? `pdf-explanation-${e.id}` : undefined}
            title={label}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              open(m);
            }}
          >
            {spinning ? (
              <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
            ) : (
              <Sparkles size={13} />
            )}
          </button>
        );
      })}
      {consent && (
        <ExplainConsent anchor={consent.marker.anchor} withImage={consent.withImage} onClose={() => setConsent(null)} onConfirm={() => void approve()} />
      )}
      {mounted.map((id) => {
        const e = byId.get(id);
        const box = e && cardBox(e);
        if (!e || !box) return null;
        return (
          <ExplainCard
            key={id}
            explanation={e}
            hidden={openId !== id}
            style={{ left: box.left, top: box.top }}
            size={size}
            maxWidth={box.maxWidth}
            viewport={viewer.container}
            onResize={onResize}
            onMinimize={() => close(id)}
            onDeleted={onDeleted}
            onThread={onThread}
            onBusyChange={(on) => setCardBusy(id, on)}
            takeStartImage={takeStartImage}
            hasPageImage={() => hasPageImage(viewer, e.anchor)}
            captureImage={() => (e.anchor.type === 'section' ? null : capturePage(viewer, e.anchor.page))}
          />
        );
      })}
    </>,
    host,
  );
}
