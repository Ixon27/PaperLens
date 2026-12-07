import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Copy } from 'lucide-react';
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
const TOC_GAP = 12;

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

/** `####` sections as collapsible cards, with an optional sticky table of contents. */
export function SectionedMarkdown({ text, nav }: { text: string; nav?: boolean }) {
  const sections = useMemo(() => splitSections(text), [text]);
  const [closed, setClosed] = useState<Set<number>>(() => new Set());
  const cardRefs = useRef<(HTMLElement | null)[]>([]);
  const contentRef = useRef<HTMLDivElement>(null);
  const tocRef = useRef<HTMLElement>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const edgeSelection = useRef<{ index: number; scrollTop: number } | null>(null);
  const [current, setCurrent] = useState<number | null>(null);
  const copy = useCopy();

  useEffect(() => {
    const content = contentRef.current;
    const toc = tocRef.current;
    if (!content || !toc) return;
    let scroller = content.parentElement;
    while (scroller && !/^(auto|scroll|overlay)$/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    scrollerRef.current = scroller;
    const scrollTarget = scroller ?? window;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (!toc.getClientRects().length) return;
      const scrollTop = scroller?.scrollTop ?? window.scrollY;
      const tocBottom = toc.getBoundingClientRect().bottom;
      const selected = edgeSelection.current;
      if (selected && Math.abs(scrollTop - selected.scrollTop) < 1) {
        const card = cardRefs.current[selected.index]?.getBoundingClientRect();
        const viewportBottom = scroller?.getBoundingClientRect().bottom ?? window.innerHeight;
        if (card && card.bottom > tocBottom && card.top < viewportBottom) {
          setCurrent(selected.index);
          return;
        }
      }
      edgeSelection.current = null;
      const top = tocBottom + TOC_GAP + 1;
      const atEnd = scroller && scrollTop > 0 && scroller.scrollHeight - scroller.clientHeight - scrollTop < 2;
      let active = cardRefs.current.findIndex(Boolean);
      for (const [i, card] of cardRefs.current.entries()) {
        if (!card) continue;
        if (atEnd || card.getBoundingClientRect().top <= top) active = i;
        else break;
      }
      setCurrent(active);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(content);
    if (scroller) resize.observe(scroller);
    scrollTarget.addEventListener('scroll', schedule, { passive: true });
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      scrollTarget.removeEventListener('scroll', schedule);
      scrollerRef.current = null;
      edgeSelection.current = null;
    };
  }, [nav, sections]);

  useEffect(() => {
    const toc = tocRef.current;
    const chip = toc?.querySelector('[aria-current="location"]');
    if (!toc || !chip) return;
    const bounds = toc.getBoundingClientRect();
    const rect = chip.getBoundingClientRect();
    if (rect.left < bounds.left) toc.scrollLeft += rect.left - bounds.left - 4;
    else if (rect.right > bounds.right) toc.scrollLeft += rect.right - bounds.right + 4;
  }, [current, sections]);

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
      {nav && sections.some((s) => s.title) && (
        <nav ref={tocRef} aria-label="분석 목차" className="sticky top-0 z-10 -mx-1 flex gap-1.5 overflow-x-auto bg-surface/95 px-1 py-2 backdrop-blur-md">
          {sections.map((s, i) =>
            s.title ? (
              <button
                key={i}
                type="button"
                aria-current={current === i ? 'location' : undefined}
                className={`min-h-7 shrink-0 rounded-full border px-2.5 text-[12px] transition-colors duration-150 ${
                  current === i ? 'border-accent/40 bg-accent-soft font-medium text-accent' : 'border-line text-fg-muted hover:bg-hover hover:text-fg'
                }`}
                onClick={() => {
                  const toc = tocRef.current;
                  const card = cardRefs.current[i];
                  const root = scrollerRef.current;
                  const viewport = root ?? document.scrollingElement;
                  if (!toc || !card || !viewport) return;
                  setOpen(i, true);
                  const viewportTop = root ? root.getBoundingClientRect().top + root.clientTop : 0;
                  const target = viewport.scrollTop + card.getBoundingClientRect().top -
                    (viewportTop + toc.getBoundingClientRect().height + TOC_GAP);
                  const max = viewport.scrollHeight - viewport.clientHeight;
                  const top = Math.max(0, Math.min(target, max));
                  const atEdge = top <= 1 || top >= max - 1;
                  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                  viewport.scrollTo({ top, behavior: atEdge || reduced ? 'instant' : 'smooth' });
                  if (atEdge) {
                    // Several short sections can share the last attainable scroll position.
                    edgeSelection.current = { index: i, scrollTop: viewport.scrollTop };
                    setCurrent(i);
                  } else edgeSelection.current = null;
                }}
              >
                {s.title}
              </button>
            ) : null,
          )}
        </nav>
      )}
      {sections.map((s, i) => {
        if (s.title === null) return <Markdown key={i} text={s.body} />;
        const title = s.title;
        const open = !closed.has(i);
        return (
          <section
            key={i}
            ref={(el) => {
              cardRefs.current[i] = el;
            }}
            className="min-w-0 rounded-xl border border-line bg-surface"
          >
            <div className="flex items-center gap-1 pr-2">
              <button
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
            <div className="pr-accordion" data-open={open || undefined}>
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
