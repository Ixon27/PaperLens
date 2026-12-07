import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { FieldSuggestion } from '../../shared/field-suggestion';
import { FIELDS, FIELD_LABELS, type FieldId } from '../../shared/fields';
import type { EngineId } from '../../shared/models';
import { api } from '../api';
import { engineLabel } from '../labels';
import { usePaper } from '../state/paper';
import type { Settings } from '../types';
import { smallBtnCls } from './Dialog';
import { useToast } from './Toast';

type Attempt =
  | { status: 'running'; engine: EngineId }
  | { status: 'failed'; error: string; alternate?: EngineId | null };

const UNAVAILABLE = { usage: '사용량 한도에 도달했습니다', auth: '로그인이 필요합니다', missing: '설치되어 있지 않습니다' } as const;

export function FieldConfirmBar() {
  const { paper, reloadPaper } = usePaper();
  const toast = useToast();
  const [manualChoice, setManualChoice] = useState<FieldId | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [engine, setEngine] = useState<EngineId | 'unavailable' | null>(null);
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const canDetect = !!paper.abstract?.trim() || paper.status.blockCount > 0;

  const choice = manualChoice ?? paper.fieldSuggested ?? '';
  const canRequest = canDetect && !paper.fieldSuggested;
  const detecting = attempt?.status === 'running';
  const failed = attempt?.status === 'failed' ? attempt : null;
  const alternate = failed?.alternate;

  useEffect(() => {
    if (!canRequest) return;
    let active = true;
    // Snapshot the service for this view so a settings change cannot retarget this button.
    void api<Settings>('/api/settings').then(
      (settings) => { if (active) setEngine(settings.engine); },
      () => { if (active) setEngine('unavailable'); },
    );
    return () => { active = false; };
  }, [canRequest]);

  const suggest = async (service: EngineId, isAlternate = false) => {
    setAttempt({ status: 'running', engine: service });
    const name = engineLabel(service);
    try {
      const result = await api<FieldSuggestion>(`/api/papers/${paper.id}/field/suggest`, {
        method: 'POST', json: { engine: service },
      });
      if (result.status === 'unavailable') {
        setAttempt({ status: 'failed', error: `${name}: ${UNAVAILABLE[result.reason]}.`, alternate: isAlternate ? null : result.alternate });
      } else if (result.status === 'unrecognized') {
        setAttempt({ status: 'failed', error: `${name}에서 분야를 판별하지 못했습니다.` });
      } else {
        await reloadPaper();
        setAttempt(null);
      }
    } catch (e) {
      setAttempt({ status: 'failed', error: `${name}: ${(e as Error).message}` });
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

  const status = detecting ? `${engineLabel(attempt.engine)} 분야 추천 중…`
    : failed ? '분야 추천 실패'
    : paper.fieldSuggested ? `추천 분야: ${FIELD_LABELS[paper.fieldSuggested]}`
    : '분야 미정';

  return (
    <div className="reader-field flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-4 py-1.5 text-[12px]">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-medium text-fg" role="status">{status}</span>
        <select aria-label="분야 선택" className="pr-input" value={choice} onChange={(e) => setManualChoice(e.target.value as FieldId)}>
          <option value="" disabled>분야 선택</option>
          {FIELDS.map((field) => <option key={field} value={field}>{FIELD_LABELS[field]}</option>)}
        </select>
        <button className={smallBtnCls} disabled={!choice || saving} aria-describedby="reader-field-ai" onClick={() => void confirm()}>
          {saving ? '저장 중…' : '분야 확인'}
        </button>
        {canRequest && engine && engine !== 'unavailable' && (
          <button className="reader-button" aria-describedby="reader-field-send" disabled={detecting || saving} onClick={() => void suggest(engine)}>
            {engineLabel(engine)}로 분야 추천{failed ? ' 다시 시도' : ''}
          </button>
        )}
        {canRequest && alternate && (
          <button className="reader-button" aria-describedby="reader-field-send" disabled={saving} onClick={() => void suggest(alternate, true)}>
            대신 {engineLabel(alternate)}로 분야 추천
          </button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-1">
        <p id="reader-field-ai" className="text-fg-muted">분야를 고르지 않아도 읽을 수 있습니다. 확인은 분야만 저장합니다.</p>
        <button
          className="reader-button"
          aria-expanded={detailsOpen}
          aria-controls="reader-field-details"
          onClick={() => setDetailsOpen((open) => !open)}
        >
          분야·AI 안내
          <ChevronDown size={14} aria-hidden="true" className={detailsOpen ? 'rotate-180' : undefined} />
        </button>
      </div>
      {canRequest && engine !== 'unavailable' && (
        <p id="reader-field-send" className="basis-full text-fg-muted">추천 버튼을 누르면 버튼에 표시된 서비스에만 논문 제목과 초록(없으면 첫 쪽 텍스트)을 보냅니다.</p>
      )}
      {canRequest && engine === 'unavailable' && (
        <p role="alert" className="basis-full text-danger">AI 서비스 설정을 확인하지 못했습니다. 분야를 직접 고를 수 있습니다.</p>
      )}
      {canRequest && failed && (
        <p role="alert" className="basis-full text-danger">{failed.error} 분야를 직접 고를 수 있습니다.</p>
      )}
      {saveError && <p role="alert" className="basis-full text-danger">분야를 저장하지 못했습니다. {saveError}</p>}
      <div id="reader-field-details" className="basis-full space-y-2 border-t border-line py-2 text-fg-muted" hidden={!detailsOpen}>
        {detailsOpen && (
          <>
            {!canDetect && <p>초록이나 본문이 있으면 AI 추천을 요청할 수 있습니다.</p>}
            <p>분야에 따라 번역 용어, 핵심 용어, 심층 분석 작성 틀, 그림 위젯 추천이 달라집니다.</p>
            <p>분야 추천은 버튼에 표시된 서비스의 빠른 작업 모델로 1회 요청합니다. 다른 서비스로 자동 전환하지 않습니다.</p>
          </>
        )}
      </div>
    </div>
  );
}
