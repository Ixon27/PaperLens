import type { ExportNaming, ExportSuggestion } from '../../shared/obsidian-export';

type SuggestionState =
  | { status: 'idle' | 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; result: ExportSuggestion };

interface ExportDraft {
  filename: string;
  tags: string;
  suggestion: SuggestionState;
}

type DraftAction =
  | { type: 'load'; naming: ExportNaming }
  | { type: 'rename' | 'retag'; value: string }
  | { type: 'suggest'; suggestion: SuggestionState }
  | { type: 'apply' };

export const emptyExportDraft: ExportDraft = { filename: '', tags: '', suggestion: { status: 'idle' } };

export function exportDraftReducer(draft: ExportDraft, action: DraftAction): ExportDraft {
  switch (action.type) {
    case 'load': return { ...emptyExportDraft, filename: action.naming.filename, tags: action.naming.tags.join(', ') };
    case 'rename': return { ...draft, filename: action.value };
    case 'retag': return { ...draft, tags: action.value };
    case 'suggest': return { ...draft, suggestion: action.suggestion };
    case 'apply': {
      if (draft.suggestion.status !== 'ready') return draft;
      const { filename, tags } = draft.suggestion.result;
      return { filename, tags: tags.join(', '), suggestion: { status: 'idle' } };
    }
  }
}

export function editedExportNaming(draft: ExportDraft): ExportNaming {
  return { filename: draft.filename.trim(), tags: draft.tags.split(',').map((tag) => tag.trim()).filter(Boolean) };
}
