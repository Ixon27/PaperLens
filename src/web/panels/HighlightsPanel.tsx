import { useMemo, useState, type CSSProperties } from 'react';
import { useToast } from '../components/Toast';
import { toAppHighlight } from '../pdf/PdfPane';
import { usePaper } from '../state/paper';
import { useViewer } from '../state/viewer';
import { HIGHLIGHT_COLORS, HIGHLIGHT_NAMES, type HighlightColor, type HighlightDto } from '../types';

export function HighlightsPanel() {
  const { paper, highlights } = usePaper();
  const sorted = useMemo(
    () =>
      [...highlights].sort(
        (a, b) => a.position.boundingRect.pageNumber - b.position.boundingRect.pageNumber || a.position.boundingRect.y1 / a.position.boundingRect.height - b.position.boundingRect.y1 / b.position.boundingRect.height,
      ),
    [highlights],
  );
  const groups = useMemo(() => {
    const map = new Map<number, HighlightDto[]>();
    for (const h of sorted) {
      const p = h.position.boundingRect.pageNumber;
      const list = map.get(p);
      if (list) list.push(h);
      else map.set(p, [h]);
    }
    return [...map.entries()];
  }, [sorted]);

  if (!highlights.length) {
    return <p className="reader-blocked">{paper.hasPdf ? 'PDF에서 글을 선택하거나 ‘영역 선택’을 켜고 드래그하세요. 색을 고르면 하이라이트가 저장됩니다.' : '저장된 메모가 없습니다. PDF를 추가하면 하이라이트와 메모를 남길 수 있습니다.'}</p>;
  }
  return (
    <div className="p-3">
      {groups.map(([page, list]) => (
        <section key={page} className="mb-4">
          <h3 className="mb-1.5 text-[12px] font-medium tabular-nums text-fg-muted">{page}쪽</h3>
          <ul className="flex flex-col gap-2">
            {list.map((h) => (
              <HighlightItem key={h.id} h={h} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function HighlightItem({ h }: { h: HighlightDto }) {
  const { paper, updateHighlight, deleteHighlight } = usePaper();
  const { utilsRef, numPages } = useViewer();
  const [note, setNote] = useState(h.note ?? '');
  const toast = useToast();
  const fail = (e: unknown) => toast((e as Error).message, { tone: 'error' });

  return (
    <li className="border-b border-line py-3 last:border-0">
      <button className="flex w-full items-start gap-2 rounded-md text-left" disabled={!paper.hasPdf || h.position.boundingRect.pageNumber > numPages} onClick={() => utilsRef.current?.scrollToHighlight(toAppHighlight(h))} title="PDF에서 보기">
        <span className="mt-1 h-3 w-3 shrink-0 rounded-full ring-1 ring-fg/15" style={{ background: HIGHLIGHT_COLORS[h.color] }} />
        {h.type === 'area' && h.imageUrl ? (
          <img src={h.imageUrl} alt="영역 하이라이트" className="max-h-40 max-w-full rounded border border-line" />
        ) : (
          <span className="line-clamp-4 text-[13px] leading-snug text-fg">{h.text}</span>
        )}
      </button>
      <textarea
        className="pr-input mt-1.5 resize-y text-[12.5px]"
        rows={2}
        aria-label={`${h.position.boundingRect.pageNumber}쪽 하이라이트 메모`}
        placeholder="메모 추가…"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onBlur={() => {
          if ((h.note ?? '') !== note.trim()) void updateHighlight(h.id, { note: note.trim() || null }).catch(fail);
        }}
      />
      <div className="mt-1 flex items-center gap-1">
        {(Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]).map((c) => (
          <button
            key={c}
            aria-label={HIGHLIGHT_NAMES[c]}
            aria-pressed={h.color === c}
            className="reader-note-color"
            style={{ '--reader-highlight-color': HIGHLIGHT_COLORS[c] } as CSSProperties}
            onClick={() => void updateHighlight(h.id, { color: c }).catch(fail)}
          />
        ))}
        <button
          className="ml-auto rounded px-1.5 text-[12px] text-fg-dim hover:bg-danger-soft hover:text-danger"
          onClick={() => {
            if (confirm('이 하이라이트를 지울까요?')) void deleteHighlight(h.id).catch(fail);
          }}
        >
          삭제
        </button>
      </div>
    </li>
  );
}
