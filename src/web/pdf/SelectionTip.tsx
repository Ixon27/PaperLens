import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { usePdfHighlighterContext, type GhostHighlight, type PdfSelection } from 'react-pdf-highlighter-extended';
import { postSse } from '../api';
import { ModelBadge } from '../components/ModelBadge';
import { TermCard } from '../components/TermCard';
import { usePaper } from '../state/paper';
import { useViewer } from '../state/viewer';
import { HIGHLIGHT_COLORS, HIGHLIGHT_NAMES, type HighlightColor, type HighlightPosition } from '../types';
import type { MadeBy } from '../../shared/models';
import { readingPosition } from './readingPosition';

type Mode = 'menu' | 'translate' | 'term' | 'ask' | 'memo';

/** Longest selection offered as a vocabulary term. */
const TERM_MAX = 80;

const btn = 'shrink-0 rounded-lg px-2 py-1 text-[12.5px] font-medium text-fg transition-colors hover:bg-hover disabled:opacity-45';

/** Tip shown for a fresh text or area selection. Mounted anew for each selection. */
export function SelectionTip() {
  const { getCurrentSelection, getViewer, removeGhostHighlight, setTip } = usePdfHighlighterContext();
  const { paper, noText, createHighlight } = usePaper();
  const { requestAsk } = useViewer();
  // The lib clears its selection once a ghost highlight is made, so capture it at mount.
  const [selection] = useState<PdfSelection | null>(() => getCurrentSelection());
  const ghostRef = useRef<GhostHighlight | null>(null);
  const [mode, setMode] = useState<Mode>('menu');
  const [translation, setTranslation] = useState('');
  const [translating, setTranslating] = useState(false);
  const [translatedBy, setTranslatedBy] = useState<MadeBy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [question, setQuestion] = useState('');
  const [note, setNote] = useState('');
  const [memoColor, setMemoColor] = useState<HighlightColor>('yellow');
  const abortRef = useRef<AbortController | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const placeRef = useRef<(() => void) | null>(null);
  const askRef = useRef<HTMLInputElement>(null);
  const memoRef = useRef<HTMLTextAreaElement>(null);
  const scanHint = useId();
  const sendsToAi = useId();
  const sendsTranslation = useId();
  const [saving, setSaving] = useState(false);
  const viewer = getViewer();
  const isArea = selection?.type === 'area';

  useLayoutEffect(() => {
    // A locked area drag would otherwise finish again on mouseup inside the menu.
    if (isArea && selection && !ghostRef.current) ghostRef.current = selection.makeGhostHighlight();
  }, [isArea, selection]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    const tip = box?.parentElement;
    if (!box || !tip || !viewer || !selection) return;
    const pane = viewer.container;
    const anchor = selection.position.boundingRect;
    const page = viewer.getPageView(anchor.pageNumber - 1)?.div;
    if (!page) return;

    const place = () => {
      const { clientWidth: width, clientHeight: height, scrollLeft, scrollTop } = pane;
      tip.style.setProperty('--pr-selection-width', `${Math.max(0, width - 16)}px`);
      tip.style.setProperty('--pr-selection-height', `${Math.max(0, height - 16)}px`);
      const pageLeft = page.offsetLeft - scrollLeft;
      const pageTop = page.offsetTop - scrollTop;
      const sx = page.clientWidth / anchor.width;
      const sy = page.clientHeight / anchor.height;
      const { left, top } = readingPosition(
        { width, height },
        { x: pageLeft + ((anchor.x1 + anchor.x2) / 2) * sx, top: pageTop + anchor.y1 * sy, bottom: pageTop + anchor.y2 * sy },
        { width: box.offsetWidth, height: box.offsetHeight },
      );
      tip.style.setProperty('--pr-selection-left', `${left + scrollLeft}px`);
      tip.style.setProperty('--pr-selection-top', `${top + scrollTop}px`);
    };
    let frame = 0;
    const schedule = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        place();
      });
    };
    const ro = new ResizeObserver(place);
    ro.observe(box);
    ro.observe(pane);
    ro.observe(page);
    pane.addEventListener('scroll', schedule, { passive: true });
    viewer.eventBus.on('scalechanging', schedule);
    placeRef.current = place;
    place();
    return () => {
      placeRef.current = null;
      ro.disconnect();
      pane.removeEventListener('scroll', schedule);
      viewer.eventBus.off('scalechanging', schedule);
      cancelAnimationFrame(frame);
      for (const name of ['left', 'top', 'width', 'height']) tip.style.removeProperty(`--pr-selection-${name}`);
    };
  }, [selection, viewer]);

  useLayoutEffect(() => {
    // Measure the new card before focusing form controls or painting a larger mode at the menu's old position.
    if (mode === 'menu') return;
    placeRef.current?.();
    if (mode === 'ask') askRef.current?.focus({ preventScroll: true });
    else if (mode === 'memo') memoRef.current?.focus({ preventScroll: true });
    else boxRef.current?.focus({ preventScroll: true });
  }, [mode]);

  useEffect(() => () => abortRef.current?.abort(), []);

  if (!selection) return null;
  const scanBlocked = isArea && noText;
  const text = selection.content.text ?? '';
  const page = selection.position.boundingRect.pageNumber;
  const term = text.trim();
  const canLookup = !isArea && term.length > 0 && term.length <= TERM_MAX;

  const ghost = () => {
    if (!ghostRef.current) ghostRef.current = selection.makeGhostHighlight();
    return ghostRef.current;
  };
  const close = () => {
    if (boxRef.current?.contains(document.activeElement)) viewer?.container.focus({ preventScroll: true });
    if (!ghostRef.current) window.getSelection()?.removeAllRanges();
    abortRef.current?.abort();
    removeGhostHighlight();
    setTip(null);
  };

  const saveHighlight = async (color: HighlightColor, withNote?: string) => {
    if (saving) return;
    const g = ghost();
    setError(null);
    setSaving(true);
    try {
      await createHighlight({
        type: isArea ? 'area' : 'text',
        color,
        position: g.position as HighlightPosition,
        text: isArea ? null : text,
        imageDataUrl: isArea ? (g.content.image ?? null) : null,
        note: withNote ?? null,
      });
      close();
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  };

  const translate = async () => {
    ghost();
    setMode('translate');
    setTranslation('');
    setTranslatedBy(null);
    setError(null);
    setTranslating(true);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      await postSse(
        `/api/papers/${paper.id}/translate-selection`,
        { text, page },
        {
          signal: ac.signal,
          onEvent: (event, data) => {
            if (event === 'delta') setTranslation((t) => t + (data as { text: string }).text);
            else if (event === 'done') {
              const done = data as { text: string; by: MadeBy };
              setTranslation(done.text);
              setTranslatedBy(done.by);
            } else if (event === 'error') setError((data as { message: string }).message);
          },
        },
      );
    } catch (e) {
      if (!ac.signal.aborted) setError((e as Error).message);
    } finally {
      if (!ac.signal.aborted) setTranslating(false);
    }
  };

  const explain = () => {
    if (scanBlocked) return;
    ghost();
    close();
    if (isArea) requestAsk({ action: 'figure', imageDataUrl: selection.content.image, page });
    else requestAsk({ action: 'explain', quote: text, page });
  };

  const ask = () => {
    if (!question.trim()) return;
    close();
    requestAsk({ action: 'ask', quote: text, page, question: question.trim() });
  };

  const edit = (next: 'term' | 'ask' | 'memo') => {
    ghost();
    setMode(next);
  };

  const colorDots = (onPick: (c: HighlightColor) => void, active?: HighlightColor) => (
    <div className="flex flex-wrap items-center gap-0.5" role="group" aria-label="하이라이트 색상">
      {(Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]).map((c) => (
        <button
          key={c}
          title={`${HIGHLIGHT_NAMES[c]} 하이라이트`}
          aria-label={`${HIGHLIGHT_NAMES[c]} 하이라이트`}
          aria-pressed={active === undefined ? undefined : active === c}
          disabled={saving}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-md hover:bg-hover disabled:opacity-45"
          onClick={() => onPick(c)}
        >
          <span className={`h-4 w-4 rounded-full ring-1 ring-fg/15 ${active === c ? 'ring-2 ring-fg' : ''}`} style={{ background: HIGHLIGHT_COLORS[c] }} />
        </button>
      ))}
    </div>
  );

  return (
    <div
      ref={boxRef}
      className="pr-selection-tip pr-tip rounded-xl border border-line bg-raised p-1 shadow-pop"
      role={mode === 'menu' ? 'group' : 'dialog'}
      aria-label={mode === 'menu' ? 'PDF 선택 작업' : mode === 'translate' ? '선택 구절 번역' : mode === 'ask' ? '선택 부분 질문' : mode === 'memo' ? '선택 부분 메모' : '저장된 용어 찾기'}
      tabIndex={-1}
      onPointerUp={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        close();
      }}
    >
      {mode === 'menu' && (
        <>
          <div className="pr-selection-actions" role="group" aria-label="AI 없이 읽기">
            <p>표시·메모{canLookup && '·용어'} <span>· AI 없이 {canLookup ? '저장·찾기' : '저장'}</span></p>
            <div className="pr-selection-actions__buttons">
              {colorDots((c) => void saveHighlight(c))}
              <button className={btn} onClick={() => edit('memo')}>메모</button>
              {canLookup && <button className={btn} onClick={() => edit('term')}>저장된 용어 찾기</button>}
            </div>
          </div>
          <div className="pr-selection-actions" role="group" aria-label="AI로 읽기">
            <p>AI로 읽기</p>
            <div className="pr-selection-actions__buttons">
              {!isArea && <button className={btn} onClick={() => void translate()} aria-describedby={sendsTranslation}>선택 구절 번역</button>}
              <button className={btn} onClick={explain} disabled={scanBlocked} aria-describedby={scanBlocked ? scanHint : sendsToAi}>
                {isArea ? 'AI로 영역 설명' : 'AI로 설명'}
              </button>
              {!isArea && <button className={btn} onClick={() => edit('ask')}>질문</button>}
            </div>
            {scanBlocked
              ? <p id={scanHint}>텍스트 레이어가 없는 스캔본에서는 영역 설명을 사용할 수 없습니다. 하이라이트와 메모는 저장할 수 있습니다.</p>
              : <p id={sendsToAi}>설명에는 선택한 {isArea ? '영역 이미지와' : '구절과'} PDF에서 추출한 논문 텍스트, 설정의 ‘나에 대해’와 이전 대화(있는 경우)를 AI로 보냅니다.</p>}
            {!isArea && <p id={sendsTranslation}>번역에는 선택 구절, 논문 제목과 초록(없으면 첫 페이지 원문), 찾을 수 있는 주변 문단을 AI로 보냅니다.</p>}
          </div>
        </>
      )}

      {mode === 'translate' && (
        <div className="pr-selection-body w-[400px] p-2">
          <div className="max-h-[260px] overflow-y-auto overscroll-contain whitespace-pre-wrap text-[13px] leading-relaxed text-fg" aria-busy={translating}>
            {translation || (translating ? <span className="text-fg-dim">번역 중…</span> : null)}
          </div>
          {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
          <div className="mt-2 flex flex-wrap items-center justify-end gap-1">
            <span className="mr-auto min-w-0">
              <ModelBadge by={translatedBy} />
            </span>
            <button className={btn} disabled={!translation} onClick={() => void navigator.clipboard.writeText(translation)}>
              복사
            </button>
            <button className={btn} onClick={close}>
              닫기
            </button>
          </div>
        </div>
      )}

      {mode === 'term' && (
        <div className="pr-selection-body pr-reading-term w-[340px]">
          <TermCard paperId={paper.id} term={term} page={page} />
          <div className="flex justify-end px-2 pb-1"><button className={btn} onClick={close}>닫기</button></div>
        </div>
      )}

      {mode === 'ask' && (
        <form className="pr-selection-body w-[380px] p-1.5" onSubmit={(e) => { e.preventDefault(); ask(); }}>
          <input
            ref={askRef}
            aria-label="선택한 부분에 대해 질문"
            className="pr-input"
            placeholder="이 부분에 대해 질문… (Enter)"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault();
            }}
          />
          <p id={sendsToAi} className="mt-1 px-1 text-[12px] leading-snug text-fg-muted">
            질문과 선택 구절, PDF에서 추출한 논문 텍스트, 설정의 ‘나에 대해’와 이전 대화(있는 경우)를 AI로 보냅니다.
          </p>
          <div className="mt-1 flex flex-wrap justify-end gap-1">
            <button type="button" className={btn} onClick={close}>취소</button>
            <button type="submit" className={btn} disabled={!question.trim()} aria-describedby={sendsToAi}>질문 보내기</button>
          </div>
        </form>
      )}

      {mode === 'memo' && (
        <div className="pr-selection-body w-[340px] p-1.5">
          <textarea
            ref={memoRef}
            aria-label="메모"
            className="pr-input h-20 resize-none"
            placeholder="메모"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="mt-1 flex flex-wrap items-center justify-between gap-1">
            {colorDots(setMemoColor, memoColor)}
            <div className="flex gap-1">
              <button className={btn} onClick={close}>
                취소
              </button>
              <button className="rounded-lg bg-accent px-2.5 py-1 text-[12.5px] font-medium text-accent-fg transition-colors hover:opacity-90 disabled:opacity-45" disabled={saving} onClick={() => void saveHighlight(memoColor, note.trim() || undefined)}>
                저장
              </button>
            </div>
          </div>
          {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
        </div>
      )}
      {mode === 'menu' && error && <div role="alert" className="px-2 pb-1 text-[12px] text-danger">{error}</div>}
    </div>
  );
}
