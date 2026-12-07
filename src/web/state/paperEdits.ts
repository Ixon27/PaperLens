import type { HighlightPatch } from './paper';
import type { HighlightColor } from '../types';

type NoteFields = { note: string | null; color: HighlightColor };
export type NoteDraft = { note?: string; color?: HighlightColor };

export function changedNote(saved: NoteFields, draft: NoteDraft | null): HighlightPatch | null {
  if (!draft) return null;
  const note = draft.note?.trim() || null;
  const changeNote = draft.note !== undefined && note !== saved.note;
  const changeColor = draft.color !== undefined && draft.color !== saved.color;
  if (!changeNote && !changeColor) return null;
  return { ...(changeNote ? { note } : {}), ...(changeColor ? { color: draft.color } : {}) };
}

type NoteEdit = { save(): Promise<void>; discard(): Promise<void> };
type LayoutEdit = { hasWork(): boolean; flush(): Promise<void> };

export interface PaperEdits {
  registerNote(id: string, edit: NoteEdit): () => void;
  clearNote(id: string): void;
  registerLayout(edit: LayoutEdit): () => void;
  readonly noteCount: number;
  readonly hasWork: boolean;
  flushLayout(): Promise<void> | undefined;
  settleNotes(action: 'save' | 'discard'): Promise<number>;
}

export function createPaperEdits(): PaperEdits {
  const notes = new Map<string, NoteEdit>();
  let layout: LayoutEdit | null = null;
  return {
    registerNote(id: string, edit: NoteEdit) {
      notes.set(id, edit);
      return () => { if (notes.get(id) === edit) notes.delete(id); };
    },
    clearNote(id: string) { notes.delete(id); },
    registerLayout(edit: LayoutEdit) {
      layout = edit;
      return () => { if (layout === edit) layout = null; };
    },
    get noteCount() { return notes.size; },
    get hasWork() { return notes.size > 0 || !!layout?.hasWork(); },
    flushLayout() { return layout?.hasWork() ? layout.flush() : undefined; },
    async settleNotes(action: 'save' | 'discard') {
      const results = await Promise.allSettled(Array.from(notes.values(), (edit) => edit[action]()));
      return results.reduce((count, result) => count + Number(result.status === 'rejected'), 0);
    },
  };
}
