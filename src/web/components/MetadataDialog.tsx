import { useEffect, useRef, useState } from 'react';
import { FIELDS, FIELD_LABELS, isFieldId } from '../../shared/fields';
import { api } from '../api';
import type { Author, PaperDto } from '../types';
import { btnCls, Dialog, Field, inputCls, primaryBtnCls, solidDangerBtnCls } from './Dialog';
import { useToast } from './Toast';

const authorsToText = (authors: Author[]) => authors.map((a) => (a.given ? `${a.family}, ${a.given}` : a.family)).join('\n');

function textToAuthors(text: string): Author[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [family, ...rest] = l.split(',');
      const given = rest.join(',').trim();
      return given ? { family: family.trim(), given } : { family: family.trim() };
    });
}

export function MetadataDialog({ paper, onClose, onSaved }: { paper: PaperDto; onClose(): void; onSaved(): void }) {
  const [original] = useState(() => ({
    title: paper.title,
    authors: authorsToText(paper.authors),
    field: paper.field ?? '',
    year: paper.year?.toString() ?? '',
    journal: paper.journal ?? '',
    volume: paper.volume ?? '',
    issue: paper.issue ?? '',
    pages: paper.pages ?? '',
    doi: paper.doi ?? '',
  }));
  const [f, setF] = useState(original);
  const [saving, setSaving] = useState(false);
  const [discardPrompt, setDiscardPrompt] = useState(false);
  const discardAllowed = useRef(false);
  const discardTrigger = useRef<HTMLElement | null>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const changed = (k: keyof typeof f) => f[k] !== original[k];
  const dirty = (Object.keys(f) as (keyof typeof f)[]).some(changed);
  const yearInput = f.year.trim();
  const yearError = changed('year') && !!yearInput && (!/^\d{1,4}$/.test(yearInput) || Number(yearInput) < 1);
  const cannotSave = !dirty || saving || yearError || (changed('title') && !f.title.trim());

  useEffect(() => {
    if (discardPrompt) keepEditing.current?.focus({ preventScroll: true });
    else if (discardTrigger.current) {
      discardTrigger.current.focus({ preventScroll: true });
      discardTrigger.current = null;
    }
  }, [discardPrompt]);

  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => {
    setF({ ...f, [k]: e.target.value });
    setError(null);
    discardTrigger.current = null;
    setDiscardPrompt(false);
  };

  const canClose = () => {
    if (!dirty || discardAllowed.current) return true;
    if (!discardPrompt && document.activeElement instanceof HTMLElement) discardTrigger.current = document.activeElement;
    setDiscardPrompt(!discardPrompt);
    return false;
  };

  const save = async () => {
    if (cannotSave) return;
    setSaving(true);
    setError(null);
    try {
      await api(`/api/papers/${paper.id}`, {
        method: 'PATCH',
        json: {
          title: changed('title') ? f.title : undefined,
          authors: changed('authors') ? textToAuthors(f.authors) : undefined,
          field: changed('field') && isFieldId(f.field) ? f.field : undefined,
          year: changed('year') ? (yearInput ? Number(yearInput) : null) : undefined,
          journal: changed('journal') ? f.journal : undefined,
          volume: changed('volume') ? f.volume : undefined,
          issue: changed('issue') ? f.issue : undefined,
          pages: changed('pages') ? f.pages : undefined,
          doi: changed('doi') ? f.doi.trim() || null : undefined,
        },
      });
      toast('논문 정보를 저장했습니다');
      onSaved();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      title="논문 정보 수정"
      onClose={onClose}
      width={600}
      dismissible={!saving}
      canClose={canClose}
      footer={(close) => (
        <>
          {discardPrompt && <p role="status" className="w-full text-[12px] text-fg-muted">저장하지 않은 변경을 버리고 닫을까요?</p>}
          <button className={btnCls} ref={keepEditing} disabled={saving} onClick={discardPrompt ? () => setDiscardPrompt(false) : close}>
            {discardPrompt ? '계속 편집' : '취소'}
          </button>
          {discardPrompt ? (
            <button className={solidDangerBtnCls} onClick={() => { discardAllowed.current = true; close(); }}>변경 버리고 닫기</button>
          ) : (
            <button className={primaryBtnCls} disabled={cannotSave} onClick={() => void save()}>
              {saving ? '저장 중…' : '저장'}
            </button>
          )}
        </>
      )}
    >
      <fieldset disabled={saving} className="min-w-0">
        <Field label="제목">
          <textarea className={`${inputCls} h-16 resize-y`} value={f.title} onChange={set('title')} />
        </Field>
        <Field label="저자" hint="한 줄에 한 명씩 '성, 이름' 순서로 적어 주세요.">
          <textarea className={`${inputCls} h-28 resize-y`} value={f.authors} onChange={set('authors')} placeholder={'Jo, Young Jae\nShin, Jae-Ho'} />
        </Field>
        <Field label="분야" hint={!paper.field && paper.fieldSuggested ? `추천: ${FIELD_LABELS[paper.fieldSuggested]} · 직접 선택하고 저장하면 분야가 확인됩니다.` : undefined}>
          <select className={inputCls} value={f.field} onChange={set('field')}>
            <option value="" disabled={!!original.field}>분야 미정</option>
            {FIELDS.map((field) => <option key={field} value={field}>{FIELD_LABELS[field]}</option>)}
          </select>
        </Field>
        <div className="grid grid-cols-[100px_1fr] gap-3">
          <Field label="연도" hint={yearError ? '연도는 1~9999의 숫자로 입력하거나 비워 두세요.' : undefined}>
            <input className={inputCls} value={f.year} onChange={set('year')} inputMode="numeric" aria-invalid={yearError || undefined} />
          </Field>
          <Field label="저널">
            <input className={inputCls} value={f.journal} onChange={set('journal')} />
          </Field>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <Field label="권">
            <input className={inputCls} value={f.volume} onChange={set('volume')} />
          </Field>
          <Field label="호">
            <input className={inputCls} value={f.issue} onChange={set('issue')} />
          </Field>
          <Field label="쪽">
            <input className={inputCls} value={f.pages} onChange={set('pages')} />
          </Field>
        </div>
        <Field label="DOI" hint="DOI를 바꿔도 제목, 저자 등은 자동으로 변경되지 않습니다.">
          <input className={inputCls} value={f.doi} onChange={set('doi')} placeholder="예: 10.1038/s41586-020-2649-2" />
        </Field>
      </fieldset>
      {error && <div role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</div>}
    </Dialog>
  );
}
