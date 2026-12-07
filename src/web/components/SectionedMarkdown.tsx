import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Copy } from 'lucide-react';
import { useGlassRegion } from '../state/glass';
import { iconBtnCls } from './Dialog';
import { Markdown } from './Markdown';
import { useCopy } from './Toast';

export interface Section {
  /** null: text before the first `####` heading. */
  title: string | null;
  body: string;
}

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^####\s+(.+)$/;
const SECTION_GAP = 12;

/** Split markdown at `####` headings outside code fences. */
export function splitSections(md: string): Section[] {
  const sections: Section[] = [];
  let title: string | null = null;
  let body: string[] = [];
  let fence = false;
  const flush = () => {
    const text = body.join('\n').trim();
    if (title !== null || text) sections.push({ title, body: text });
  };
  for (const line of md.split('\n')) {
    if (FENCE.test(line)) fence = !fence;
    const m = fence ? null : HEADING.exec(line);
    if (m) {
      flush();
      title = m[1].replace(/\s+#+\s*$/, '').replace(/[*_`]/g, '').trim();
      body = [];
    } else body.push(line);
  }
  flush();
  return sections;
}

export interface SectionNavigation {
  host: HTMLDivElement | null;
  scroller: HTMLDivElement | null;
  flow: RefObject<HTMLDivElement>;
  active: boolean;
}

function revealChip(rail: HTMLElement, chip: HTMLElement) {
  const bounds = rail.getBoundingClientRect();
  const rect = chip.getBoundingClientRect();
  if (rect.left < bounds.left || rect.width > bounds.width) rail.scrollLeft += rect.left - bounds.left;
  else if (rect.right > bounds.right) rail.scrollLeft += rect.right - bounds.right;
}

/** `####` sections as collapsible cards, with an optional out-of-scroll outline. */
export function SectionedMarkdown({ text, navigation }: { text: string; navigation?: SectionNavigation }) {
  const sections = useMemo(() => splitSections(text), [text]);
  const hasNavigation = navigation !== undefined;
  const outline = useMemo(() => hasNavigation
    ? sections.flatMap(({ title, body }, index) => title && body ? [{ title, index }] : [])
    : [], [hasNavigation, sections]);
  const { host, scroller, flow, active } = navigation ?? {};
  const showOutline = !!(active && host && scroller && outline.length);
  const navRef = useGlassRegion('navigation');
  const id = useId();
  const [closed, setClosed] = useState<Set<number>>(() => new Set());
  const cardRefs = useRef<(HTMLElement | null)[]>([]);
  const headingRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const chipRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const contentRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const edgeSelection = useRef<{ index: number; scrollTop: number; sections: Section[] } | null>(null);
  const [openingForJump, setOpeningForJump] = useState<{ index: number; focus: boolean } | null>(null);
  const [current, setCurrent] = useState<number | null>(null);
  const copy = useCopy();

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!showOutline || !scroller || !content) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const height = scroller.clientHeight;
      if (!height) return;
      const scrollTop = scroller.scrollTop;
      const max = scroller.scrollHeight - height;
      const viewportTop = scroller.getBoundingClientRect().top + scroller.clientTop;
      const selected = edgeSelection.current;
      if (selected?.sections === sections && Math.abs(scrollTop - selected.scrollTop) < 1 &&
          (scrollTop <= 1 || scrollTop >= max - 1)) {
        const card = cardRefs.current[selected.index]?.getBoundingClientRect();
        if (card && card.bottom > viewportTop && card.top < viewportTop + height) {
          setCurrent(selected.index);
          return;
        }
      }
      edgeSelection.current = null;
      if (max > 1 && scrollTop >= max - 1) {
        setCurrent(outline[outline.length - 1].index);
        return;
      }
      // Find the last heading above the reading line without measuring every card.
      const top = viewportTop + SECTION_GAP + 1;
      let lo = 1;
      let hi = outline.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const card = cardRefs.current[outline[mid].index];
        if (card && card.getBoundingClientRect().top <= top) lo = mid + 1;
        else hi = mid;
      }
      setCurrent(outline[lo - 1].index);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(scroller);
    resize.observe(content);
    if (flow?.current) resize.observe(flow.current);
    scroller.addEventListener('scroll', schedule, { passive: true });
    update();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      scroller.removeEventListener('scroll', schedule);
    };
  }, [flow, outline, scroller, sections, showOutline]);

  useLayoutEffect(() => {
    const rail = railRef.current;
    const chip = current === null ? null : chipRefs.current[current];
    if (!showOutline || !rail || !chip) return;
    const focused = rail.ownerDocument.activeElement;
    if (focused !== chip && rail.contains(focused)) return;
    revealChip(rail, chip);
  }, [current, outline, showOutline]);

  const jumpTo = useCallback((index: number, focus: boolean) => {
    const card = cardRefs.current[index];
    if (!showOutline || !scroller || !card) return;
    const viewportTop = scroller.getBoundingClientRect().top + scroller.clientTop;
    const target = scroller.scrollTop + card.getBoundingClientRect().top - viewportTop - SECTION_GAP;
    const max = scroller.scrollHeight - scroller.clientHeight;
    scroller.scrollTo({ top: Math.max(0, Math.min(target, max)), behavior: 'instant' });
    // Several short cards can share the same last attainable scroll position.
    const scrollTop = scroller.scrollTop;
    edgeSelection.current = scrollTop <= 1 || scrollTop >= max - 1 ? { index, scrollTop, sections } : null;
    setCurrent(index);
    if (focus) headingRefs.current[index]?.focus({ preventScroll: true });
  }, [scroller, sections, showOutline]);

  useLayoutEffect(() => {
    if (!openingForJump) return;
    // Read the new scroll range after an accordion opened, not while it is still collapsed.
    jumpTo(openingForJump.index, openingForJump.focus);
    setOpeningForJump(null);
  }, [jumpTo, openingForJump]);

  const setOpen = (i: number, open: boolean) =>
    setClosed((s) => {
      if (s.has(i) !== open) return s;
      const next = new Set(s);
      if (open) next.delete(i);
      else next.add(i);
      return next;
    });

  return (
    <div ref={contentRef} className="flex min-w-0 flex-col gap-3">
      {showOutline && host && createPortal(
        <nav ref={navRef} aria-label="분석 목차" className="reader-analysis-outline">
          <span className="reader-analysis-outline-label" aria-hidden="true">목차</span>
          <div ref={railRef} className="reader-analysis-outline-items">
            {outline.map(({ title, index }) => (
              <button
                key={index}
                ref={(el) => { chipRefs.current[index] = el; }}
                type="button"
                className="reader-analysis-outline-chip"
                aria-controls={`${id}-${index}`}
                aria-current={current === index ? 'location' : undefined}
                onFocus={(event) => {
                  if (railRef.current) revealChip(railRef.current, event.currentTarget);
                }}
                onClick={(event) => {
                  const focus = event.detail === 0;
                  if (closed.has(index)) {
                    setOpen(index, true);
                    setOpeningForJump({ index, focus });
                  } else jumpTo(index, focus);
                }}
              >
                {title}
              </button>
            ))}
          </div>
        </nav>,
        host,
      )}
      {sections.map((s, i) => {
        if (s.title === null) return <Markdown key={i} text={s.body} />;
        const title = s.title;
        const open = !closed.has(i);
        return (
          <section
            key={i}
            id={hasNavigation ? `${id}-${i}` : undefined}
            ref={hasNavigation ? (el) => { cardRefs.current[i] = el; } : undefined}
            className="min-w-0 rounded-xl border border-line bg-surface"
          >
            <div className="flex items-center gap-1 pr-2">
              <button
                ref={hasNavigation ? (el) => { headingRefs.current[i] = el; } : undefined}
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 px-4 py-3 text-left"
                aria-expanded={open}
                onClick={() => setOpen(i, !open)}
              >
                <ChevronDown size={14} className={`shrink-0 text-fg-muted transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
                <span className="text-[14.5px] font-semibold text-fg">{title}</span>
              </button>
              <button className={iconBtnCls} aria-label={`${title} 복사`} title="복사" onClick={() => copy(s.body)}>
                <Copy size={14} />
              </button>
            </div>
            <div className="pr-accordion" data-open={open || undefined} data-jump-open={openingForJump?.index === i || undefined}>
              <div
                ref={(el) => {
                  if (el) el.inert = !open;
                }}
              >
                <div className="px-4 pb-4">
                  <Markdown text={s.body} />
                </div>
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}
