import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { FIELDS, FIELD_LABELS, type FieldId } from '../../shared/fields';
import type { EngineId } from '../../shared/models';
import { api } from '../api';
import { engineLabel } from '../labels';
import { usePaper } from '../state/paper';
import { AiUsageNotice } from './AiUsageNotice';
import { smallBtnCls } from './Dialog';
import { useToast } from './Toast';

interface FieldSuggestion {
  suggested: FieldId | null;
  engine: EngineId | null;
  skipped: { engine: EngineId; reason: 'usage' | 'auth' | 'missing' }[];
}

const SKIP_REASONS = { usage: '사용량이 없어', auth: '로그인이 필요해', missing: '설치되어 있지 않아' } as const;

export function FieldConfirmBar() {
  const { paper, reloadPaper } = usePaper();
  const toast = useToast();
  const [choice, setChoice] = useState<FieldId | ''>(paper.fieldSuggested ?? '');
  const [state, setState] = useState<'idle' | 'detecting' | 'failed'>('idle');
  const [error, setError] = useState('');
  /** Which engine stood in for the one that could not answer. */
  const [fallbackNote, setFallbackNote] = useState('');
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const canDetect = !!paper.abstract?.trim() || paper.status.blockCount > 0;

  useEffect(() => {
    setChoice(paper.fieldSuggested ?? '');
  }, [paper.id, paper.fieldSuggested]);

  const suggest = async () => {
    setState('detecting');
    setError('');
    setFallbackNote('');
    try {
      const result = await api<FieldSuggestion>(`/api/papers/${paper.id}/field/suggest`, { method: 'POST' });
      const skip = result.skipped[0];
      if (skip && result.engine) setFallbackNote(`${engineLabel(skip.engine)}는 ${SKIP_REASONS[skip.reason]} ${engineLabel(result.engine)}로 판별했습니다.`);
      await reloadPaper();
      if (result.suggested === null) {
        setError('분야를 판별하지 못했습니다');
        setState('failed');
      } else setState('idle');
    } catch (e) {
      setError((e as Error).message);
      setState('failed');
    }
  };

  const confirm = async () => {
    if (!choice) return;
    setSaving(true);
    setSaveError('');
    try {
      await api(`/api/papers/${paper.id}/field`, { method: 'PUT', json: { field: choice } });
      await reloadPaper();
      toast(`분야를 「${FIELD_LABELS[choice]}」로 정했습니다`);
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const status = state === 'detecting' ? '분야 추천 중…'
    : state === 'failed' ? '분야 추천 실패'
    : paper.fieldSuggested ? '추천 분야 확인'
    : '분야 미정';

  return (
    <div className="reader-field flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-4 py-1.5 text-[12px]">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-medium text-fg" role="status">{status}</span>
        <select aria-label="분야 선택" className="pr-input" value={choice} onChange={(e) => setChoice(e.target.value as FieldId)}>
          <option value="" disabled>분야 선택</option>
          {FIELDS.map((field) => <option key={field} value={field}>{FIELD_LABELS[field]}</option>)}
        </select>
        <button className={smallBtnCls} disabled={!choice || saving} aria-describedby="reader-field-ai" onClick={() => void confirm()}>
          {saving ? '저장 중…' : '분야 확인'}
        </button>
        {!paper.fieldSuggested && canDetect && <button className="reader-button" disabled={state === 'detecting' || saving} onClick={() => void suggest()}>
          {state === 'failed' ? 'AI 추천 다시 시도' : 'AI로 분야 추천'}
        </button>}
      </div>
      <div className="flex flex-wrap items-center gap-x-1">
        <p id="reader-field-ai" className="text-fg-muted">분야를 고르지 않아도 읽을 수 있습니다. 확인은 분야만 저장합니다.</p>
        <button
          className="reader-button"
          aria-expanded={detailsOpen}
          aria-controls="reader-field-details"
          onClick={() => setDetailsOpen((open) => !open)}
        >
          {state === 'failed' ? '판별 오류·AI 안내' : '분야·AI 안내'}
          <ChevronDown size={14} aria-hidden="true" className={detailsOpen ? 'rotate-180' : undefined} />
        </button>
      </div>
      {saveError && <p role="alert" className="basis-full text-danger">분야를 저장하지 못했습니다. {saveError}</p>}
      <div id="reader-field-details" className="basis-full space-y-2 border-t border-line py-2 text-fg-muted" hidden={!detailsOpen}>
        {detailsOpen && (
          <>
            {state === 'failed' && (
              <>
                <p className="text-danger">{error}</p>
                <p>분야를 직접 고르거나 AI 추천을 다시 시도할 수 있습니다.</p>
              </>
            )}
            {!canDetect && <p>초록이나 본문이 있으면 AI 추천을 요청할 수 있습니다.</p>}
            {fallbackNote && <p>{fallbackNote}</p>}
            <p>분야에 따라 번역 용어, 핵심 용어, 심층 분석 작성 틀, 그림 위젯 추천이 달라집니다.</p>
            <AiUsageNotice profile="quick" detail="AI 분야 추천을 요청할 때 사용량이 듭니다. 요약과 핵심 용어는 요약·토론에서 각각 AI 버튼을 눌러 만듭니다." />
          </>
        )}
      </div>
    </div>
  );
}
