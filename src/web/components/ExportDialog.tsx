import { useEffect, useReducer, useRef, useState } from 'react';
import { EXPORT_FILENAME_HINT, validExportFilename, type ExportPreview, type ExportSuggestion, type ExportTarget, type OverwriteConsent } from '../../shared/obsidian-export';
import { api } from '../api';
import { engineLabel } from '../labels';
import { editedExportNaming, emptyExportDraft, exportDraftReducer } from '../state/obsidianExport';
import { usePaper } from '../state/paper';
import { btnCls, Dialog, Field, inputCls, primaryBtnCls } from './Dialog';
import { useToast } from './Toast';

type TargetRead =
  | { status: 'idle' | 'checking' }
  | { status: 'error'; message: string }
  | { status: 'ready'; target: ExportTarget };

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export function ExportDialog({ onClose }: { onClose(): void }) {
  const { paper } = usePaper();
  return paper ? <PaperExportDialog key={paper.id} paperId={paper.id} onClose={onClose} /> : null;
}

function PaperExportDialog({ paperId, onClose }: { paperId: string; onClose(): void }) {
  const toast = useToast();
  const path = `/api/papers/${paperId}/export`;
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [draft, dispatch] = useReducer(exportDraftReducer, emptyExportDraft);
  const [previewRetry, setPreviewRetry] = useState(0);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [extra, setExtra] = useState('');
  const [target, setTarget] = useState<TargetRead>({ status: 'idle' });
  const [targetRequest, setTargetRequest] = useState<{ filename: string; debounce: boolean } | null>(null);
  const [consent, setConsent] = useState<OverwriteConsent | null>(null);
  const suggestionRequest = useRef<AbortController | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    setPreviewError(null);
    api<ExportPreview>(`${path}/preview`, { method: 'POST', signal: ac.signal })
      .then((p) => {
        if (ac.signal.aborted) return;
        setPreview(p);
        dispatch({ type: 'load', naming: p });
        setTarget({ status: 'ready', target: p.target });
        setChecked(p.relatedSuggestions);
      })
      .catch((e: unknown) => {
        if (!ac.signal.aborted) setPreviewError(messageOf(e));
      });
    return () => ac.abort();
  }, [path, previewRetry]);

  useEffect(() => {
    if (!targetRequest) return;
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      api<ExportTarget>(`${path}/target?filename=${encodeURIComponent(targetRequest.filename)}`, { signal: ac.signal })
        .then((result) => {
          if (!ac.signal.aborted) setTarget({ status: 'ready', target: result });
        })
        .catch((e: unknown) => {
          if (!ac.signal.aborted) setTarget({ status: 'error', message: messageOf(e) });
        });
    }, targetRequest.debounce ? 180 : 0);
    return () => { clearTimeout(timer); ac.abort(); };
  }, [path, targetRequest]);

  useEffect(() => () => suggestionRequest.current?.abort(), []);

  function checkTarget(value: string, debounce = false) {
    setConsent(null);
    const filename = value.trim();
    const valid = validExportFilename(filename);
    setTarget(valid ? { status: 'checking' } : { status: 'idle' });
    setTargetRequest(valid ? { filename, debounce } : null);
  }

  async function suggest() {
    if (!preview || suggestionRequest.current) return;
    const ac = new AbortController();
    suggestionRequest.current = ac;
    dispatch({ type: 'suggest', suggestion: { status: 'loading' } });
    try {
      const result = await api<ExportSuggestion>(`${path}/suggest`, { method: 'POST', json: { model: preview.model }, signal: ac.signal });
      if (!ac.signal.aborted) dispatch({ type: 'suggest', suggestion: { status: 'ready', result } });
    } catch (e) {
      if (!ac.signal.aborted) dispatch({ type: 'suggest', suggestion: { status: 'error', message: messageOf(e) } });
    } finally {
      suggestionRequest.current = null;
    }
  }

  const filename = draft.filename.trim();
  const exactTarget = target.status === 'ready' && target.target.filename === filename ? target.target : null;
  const existingTarget = exactTarget?.kind === 'exists' ? exactTarget : null;
  const authorized = existingTarget !== null && consent !== null && consent.filename === filename && consent.revision === existingTarget.revision;
  const canSave = !saving && (exactTarget?.kind === 'new' || authorized);

  async function submit() {
    if (!canSave) return;
    setSaving(true);
    setSaveError(null);
    try {
      const relatedNotes = [...checked, ...extra.split(',').map((s) => s.trim().replace(/^\[\[|\]\]$/g, ''))].filter(Boolean);
      const res = await api<{ path: string }>(path, {
        method: 'POST',
        json: {
          ...editedExportNaming(draft),
          relatedNotes: [...new Set(relatedNotes)],
          ...(authorized ? { overwriteConsent: consent } : {}),
        },
      });
      toast('Obsidian에 내보냈습니다', { link: { label: 'Obsidian에서 열기', href: `obsidian://open?path=${encodeURIComponent(res.path)}` } });
      onClose();
    } catch (e) {
      setSaveError(messageOf(e));
      checkTarget(filename);
    } finally {
      setSaving(false);
    }
  }

  const footer = (close: () => void) => (
    <>
      <button className={btnCls} onClick={close} disabled={saving}>
        취소
      </button>
      <button className={primaryBtnCls} disabled={!canSave} onClick={() => void submit()}>
        {saving ? '내보내는 중…' : 'Obsidian 노트 내보내기'}
      </button>
    </>
  );

  return (
    <Dialog title="Obsidian 노트 내보내기" onClose={onClose} footer={footer} width={560} dismissible={!saving}>
      {!preview ? (
        previewError ? (
          <div className="space-y-2">
            <p role="alert" className="text-[13px] text-danger">내보내기 미리보기: {previewError}</p>
            <button className={btnCls} onClick={() => setPreviewRetry((attempt) => attempt + 1)}>미리보기 다시 불러오기</button>
          </div>
        ) : (
          <p role="status" className="flex items-center gap-2 text-[13px] text-fg-muted">
            <span aria-hidden="true" className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-line-strong border-t-fg-muted" />
            파일 이름·태그 준비 중…
          </p>
        )
      ) : (
        <>
          {!preview.hasAnalysis && (
            <p className="mb-3 rounded-lg bg-warning-soft px-3 py-2 text-[12.5px] text-warning">분석 없이 하이라이트만 내보냅니다</p>
          )}
          <Field label="파일 이름" hint="Obsidian 볼트의 04_References/Papers 폴더에 Markdown 노트로 저장됩니다">
            <input className={inputCls} value={draft.filename} disabled={saving} onChange={(e) => {
              dispatch({ type: 'rename', value: e.target.value });
              setSaveError(null);
              checkTarget(e.target.value, true);
            }} />
          </Field>
          {!validExportFilename(filename) && <p className="-mt-1 mb-3 text-[12px] text-danger">{EXPORT_FILENAME_HINT}</p>}
          {target.status === 'checking' && <p role="status" className="-mt-1 mb-3 text-[12px] text-fg-muted">저장 대상 확인 중…</p>}
          {target.status === 'error' && (
            <div className="-mt-1 mb-3 space-y-2">
              <p role="alert" className="text-[12px] text-danger">저장 대상 확인: {target.message}</p>
              <button className={btnCls} onClick={() => checkTarget(filename)}>저장 대상 다시 확인</button>
            </div>
          )}
          {exactTarget?.kind === 'blocked' && <p role="alert" className="-mt-1 mb-3 text-[12px] text-danger">{exactTarget.message}</p>}
          {existingTarget && (
            <label className="-mt-1 mb-3 flex items-start gap-2 text-[13px]">
              <input
                className="mt-0.5"
                type="checkbox"
                checked={authorized}
                disabled={saving}
                onChange={(e) => setConsent(e.target.checked ? { filename, revision: existingTarget.revision } : null)}
              />
              <span className="min-w-0 break-words">기존 노트 덮어쓰기: {filename}</span>
            </label>
          )}
          <Field label="태그 (쉼표로 구분)">
            <input className={inputCls} value={draft.tags} disabled={saving} onChange={(e) => dispatch({ type: 'retag', value: e.target.value })} />
          </Field>
          <aside aria-label="AI 실행 안내" className="mb-3 space-y-2 rounded-lg border border-line bg-sunken/50 px-3 py-2 text-[12px] leading-relaxed text-fg-muted">
            <div>
              <p className="font-medium text-fg">빠른 작업 · {engineLabel(preview.model.engine)} · {preview.model.model || 'CLI 기본 모델'}</p>
              <p>버튼을 누를 때만 논문 제목과 초록(있는 경우)을 AI에 보냅니다. 분석·하이라이트·메모·볼트 노트 내용은 보내지 않습니다.</p>
            </div>
            <button className={btnCls} disabled={saving || draft.suggestion.status === 'loading'} onClick={() => void suggest()}>
              {draft.suggestion.status === 'loading' ? 'AI 추천 중…' : draft.suggestion.status === 'error' ? 'AI 추천 다시 시도' : 'AI로 이름·태그 추천'}
            </button>
            {draft.suggestion.status === 'loading' && <span role="status" className="sr-only">이름·태그를 추천하는 중입니다</span>}
            {draft.suggestion.status === 'error' && <p role="alert" className="text-danger">{draft.suggestion.message}</p>}
            {draft.suggestion.status === 'ready' && (
              <div className="space-y-1 border-t border-line pt-2">
                <p role="status" className="font-medium text-fg">{engineLabel(draft.suggestion.result.by.engine)} · {draft.suggestion.result.by.model || 'CLI 기본 모델'}의 추천</p>
                <p className="break-words">{draft.suggestion.result.filename}</p>
                <p className="break-words">{draft.suggestion.result.tags.join(', ')}</p>
                <button className={btnCls} disabled={saving} onClick={() => {
                  if (draft.suggestion.status !== 'ready') return;
                  checkTarget(draft.suggestion.result.filename);
                  dispatch({ type: 'apply' });
                  setSaveError(null);
                }}>추천 적용</button>
              </div>
            )}
          </aside>
          <div className="mb-3">
            <span className="mb-1 block text-[12.5px] font-medium text-fg">관련 노트</span>
            {preview.relatedSuggestions.length === 0 && <p className="mb-1 text-[12px] text-fg-dim">추천 없음</p>}
            {preview.relatedSuggestions.map((n) => (
              <label key={n} className="flex items-center gap-2 py-0.5 text-[13px]">
                <input
                  type="checkbox"
                  checked={checked.includes(n)}
                  onChange={(e) => setChecked((c) => (e.target.checked ? [...c, n] : c.filter((x) => x !== n)))}
                  disabled={saving}
                />
                [[{n}]]
              </label>
            ))}
            <input className={`${inputCls} mt-1`} aria-label="관련 노트 직접 추가" placeholder="직접 추가 (쉼표로 구분)" value={extra} disabled={saving} onChange={(e) => setExtra(e.target.value)} />
          </div>
          {saveError && <p role="alert" className="text-[13px] text-danger">내보내기 실패: {saveError}</p>}
        </>
      )}
    </Dialog>
  );
}
