import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { primaryBtnCls, smallBtnCls, smallDangerBtnCls } from '../components/Dialog';
import { toAppHighlight } from '../pdf/PdfPane';
import { usePaper } from '../state/paper';
import { changedNote, type NoteDraft } from '../state/paperEdits';
import { usePaperEdits } from '../state/paperLeave';
import { useViewer } from '../state/viewer';
import { HIGHLIGHT_COLORS, HIGHLIGHT_NAMES, type HighlightColor, type HighlightDto } from '../types';

export function HighlightsPanel() {
  const { paper, highlights } = usePaper();
  const [editingId, setEditingId] = useState<string | null>(null);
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
            {list.map((h, index) => (
              <HighlightItem key={h.id} h={h} label={`${page}쪽 ${index + 1}번째 하이라이트`} editing={editingId === h.id}
                onEdit={() => setEditingId(h.id)} onClose={() => setEditingId((current) => current === h.id ? null : current)} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function HighlightItem({ h, label, editing, onEdit, onClose }: { h: HighlightDto; label: string; editing: boolean; onEdit(): void; onClose(): void }) {
  const { paper, updateHighlight, deleteHighlight } = usePaper();
  const { viewHighlight, numPages } = useViewer();
  const edits = usePaperEdits();
  const [draft, setDraft] = useState<NoteDraft | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operation = useRef<Promise<void> | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const editorRegion = useRef<HTMLDivElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const activeEditor = useRef(false);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    activeEditor.current = editing;
    if (editing) editor.current?.focus();
    else if (restoreFocus.current) editButton.current?.focus({ preventScroll: true });
    restoreFocus.current = false;
  }, [editing]);

  const patch = changedNote(h, draft);
  const dirty = patch !== null;
  const canJump = paper.hasPdf && h.position.boundingRect.pageNumber <= numPages;

  function closeEditor() {
    restoreFocus.current = activeEditor.current && !!editorRegion.current?.contains(document.activeElement);
    setDraft(null);
    edits.clearNote(h.id);
    setError(null);
    onClose();
  }

  function save() {
    if (operation.current) return operation.current;
    if (!patch) return Promise.resolve();
    setPending(true);
    setError(null);
    return (operation.current = updateHighlight(h.id, patch).then(closeEditor, (e: unknown) => {
      setError(`메모를 저장하지 못했습니다: ${(e as Error).message}`);
      throw e;
    }).finally(() => {
      operation.current = null;
      setPending(false);
    }));
  }

  useLayoutEffect(() => {
    if (!dirty) return;
    return edits.registerNote(h.id, {
      save,
      async discard() {
        // A manual save already sent to the server cannot be undone by this decision.
        await operation.current?.catch(() => {});
        closeEditor();
      },
    });
  });

  function remove() {
    if (operation.current || !confirm('이 하이라이트와 메모를 삭제할까요?')) return;
    setPending(true);
    setError(null);
    operation.current = deleteHighlight(h.id).then(closeEditor, (e: unknown) => {
      setError(`하이라이트를 삭제하지 못했습니다: ${(e as Error).message}`);
      throw e;
    }).finally(() => {
      operation.current = null;
      setPending(false);
    });
    void operation.current.catch(() => {});
  }

  return (
    <li className="space-y-2 rounded-xl border border-line bg-surface p-3">
      <div className="flex items-start gap-2">
        <span aria-label={HIGHLIGHT_NAMES[h.color]} role="img" className="mt-1 h-3 w-3 shrink-0 rounded-full ring-1 ring-fg/15" style={{ background: HIGHLIGHT_COLORS[h.color] }} />
        {h.type === 'area' && h.imageUrl ? <img src={h.imageUrl} alt="영역 하이라이트" className="min-w-0 max-h-40 rounded border border-line object-contain" />
          : h.text ? <HighlightQuote text={h.text} />
          : <span className="text-[13px] text-fg-muted">영역 하이라이트</span>}
      </div>
      {h.note && <p className="whitespace-pre-wrap break-words border-l-2 border-line-strong pl-3 text-[13px] leading-relaxed text-fg"><span className="sr-only">저장된 메모: </span>{h.note}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={smallBtnCls} disabled={!canJump} onClick={() => viewHighlight(toAppHighlight(h))}>PDF 원문 보기</button>
        {!editing && <button type="button" ref={editButton} className={smallBtnCls} aria-label={`${label} 메모 편집`} onClick={() => {
          if (!draft) setDraft({});
          onEdit();
        }}>메모 편집</button>}
        {!editing && (pending || dirty) && <span role="status" className="text-[12px] text-fg-muted">{pending ? '저장 작업 중…' : '저장하지 않은 변경 있음'}</span>}
      </div>
      {editing && draft && <div ref={editorRegion} className="space-y-2 border-t border-line pt-2">
        <textarea ref={editor} className="pr-input resize-y text-[13px]" rows={3} aria-label={`${label} 메모`} placeholder="메모 추가…" value={draft.note ?? h.note ?? ''}
          readOnly={pending} onChange={(e) => { setDraft({ ...draft, note: e.target.value }); setError(null); }} />
        <div role="group" aria-label="하이라이트 색" className="flex flex-wrap items-center gap-2">
          {(Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]).map((color) => (
            <button type="button" key={color} aria-label={HIGHLIGHT_NAMES[color]} aria-pressed={(draft.color ?? h.color) === color} aria-disabled={pending}
              className="reader-note-color aria-disabled:opacity-50" style={{ '--reader-highlight-color': HIGHLIGHT_COLORS[color] } as CSSProperties}
              onClick={() => { if (!pending) setDraft({ ...draft, color }); }} />
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={`${primaryBtnCls} aria-disabled:opacity-50`} aria-disabled={!dirty || pending} onClick={() => void save().catch(() => {})}>{pending ? '저장 작업 중…' : '변경 사항 저장'}</button>
          <button type="button" className={`${smallBtnCls} aria-disabled:opacity-50`} aria-disabled={pending} onClick={() => { if (!pending) closeEditor(); }}>{dirty ? '변경 취소' : '편집 닫기'}</button>
          <button type="button" className={`${smallDangerBtnCls} ml-auto aria-disabled:opacity-50`} aria-disabled={pending} onClick={remove}>하이라이트 삭제</button>
        </div>
      </div>}
      {error && <p role="alert" className="break-words text-[13px] text-danger">{error}</p>}
    </li>
  );
}

function HighlightQuote({ text }: { text: string }) {
  const quote = 'whitespace-pre-wrap break-words text-[13px] leading-relaxed text-fg';
  if (text.length <= 220 && text.split('\n', 5).length < 5) return <blockquote className={`min-w-0 ${quote}`}>{text}</blockquote>;
  return <details className="group min-w-0 flex-1">
    <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
      <span className={`line-clamp-3 group-open:hidden ${quote}`}>{text.slice(0, 220)}{text.length > 220 && '…'}</span>
      <span className="text-[12px] font-medium text-accent"><span className="group-open:hidden">인용문 전체 보기</span><span className="hidden group-open:inline">인용문 접기</span></span>
    </summary>
    <blockquote className={`mt-1 ${quote}`}>{text}</blockquote>
  </details>;
}
