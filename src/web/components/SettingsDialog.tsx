import { Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { OS_NAME } from '../labels';
import { setThemePref, useThemePref, type ThemePref } from '../state/theme';
import type { Settings, SystemInfo } from '../types';
import { btnCls, Dialog, inputCls, primaryBtnCls, solidDangerBtnCls } from './Dialog';
import { PathRow, SettingsGroup, SettingsRow, SettingsSection, VaultPicker } from './SettingsRows';
import { ProviderConnections, type ProviderFocus } from './ProviderConnections';
import { useToast } from './Toast';
import { SyncSettings } from './SyncSettings';
import { AiPicker } from './AiPicker';

const THEMES: { id: ThemePref; label: string; Icon: typeof Sun }[] = [
  { id: 'system', label: '시스템', Icon: Monitor },
  { id: 'light', label: '밝게', Icon: Sun },
  { id: 'dark', label: '어둡게', Icon: Moon },
];

function ThemeSwitch() {
  const pref = useThemePref();
  return (
    <fieldset className="inline-flex flex-wrap gap-1 rounded-lg bg-sunken p-1" aria-label="화면 모드">
      {THEMES.map(({ id, label, Icon }) => (
        <label key={id} className="cursor-pointer">
          <input
            type="radio"
            name="paperlens-theme"
            value={id}
            checked={pref === id}
            onChange={() => setThemePref(id)}
            className="peer sr-only"
          />
          <span className={`inline-flex min-h-9 items-center gap-1.5 rounded-md px-3 text-[12.5px] peer-focus-visible:outline-2 peer-focus-visible:outline-focus ${
            pref === id ? 'bg-surface font-medium text-fg' : 'text-fg-muted hover:text-fg'
          }`}>
            <Icon size={13} aria-hidden />
            {label}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

type Draft = Pick<Settings, 'readerContext' | 'vaultPath' | 'contactEmail' | 'updateCheck'>;

function draftValues({ readerContext, vaultPath, contactEmail, updateCheck }: Draft): Draft {
  return { readerContext, vaultPath: vaultPath?.trim() || null, contactEmail: contactEmail.trim(), updateCheck };
}

export function SettingsDialog({ onClose, providerFocus }: { onClose(): void; providerFocus?: ProviderFocus }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [original, setOriginal] = useState<Draft | null>(null);
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [saving, setSaving] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [discardPrompt, setDiscardPrompt] = useState(false);
  const discardAllowed = useRef(false);
  const discardTrigger = useRef<HTMLElement | null>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const toast = useToast();

  const load = async () => {
    setError(null);
    try {
      const [settings] = await Promise.all([api<Settings>('/api/settings'), api<SystemInfo>('/api/system').then(setSystem)]);
      const values = draftValues(settings);
      setOriginal(values);
      setDraft(values);
    } catch (e) {
      setError(e instanceof Error ? e.message : '설정을 불러오지 못했습니다');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (discardPrompt) keepEditing.current?.focus({ preventScroll: true });
    else if (discardTrigger.current) {
      discardTrigger.current.focus({ preventScroll: true });
      discardTrigger.current = null;
    }
  }, [discardPrompt]);

  const values = draft && draftValues(draft);
  const dirty = values !== null && original !== null && (
    values.readerContext !== original.readerContext || values.vaultPath !== original.vaultPath ||
    values.contactEmail !== original.contactEmail || values.updateCheck !== original.updateCheck
  );
  const change = (patch: Partial<Draft>) => {
    setDraft((current) => current && { ...current, ...patch });
    setSaveError(null);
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
    if (!dirty || !values || saving || choosing) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api<Settings>('/api/settings', {
        method: 'PUT',
        json: values,
      });
      toast('설정을 저장했습니다');
      onClose();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : '다시 시도해 주세요.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      title="설정"
      width={600}
      onClose={onClose}
      dismissible={!saving && !choosing}
      canClose={canClose}
      footer={(close) => (
        <>
          {saveError && <p role="alert" className="w-full text-[12px] text-danger">저장하지 못했습니다. {saveError}</p>}
          {discardPrompt && <p role="status" className="w-full text-[12px] text-fg-muted">
            저장하지 않은 입력을 버리고 닫을까요? 화면 모드, AI 및 Google Drive에서 이미 적용된 변경은 그대로 유지됩니다.
          </p>}
          <button
            className={btnCls}
            ref={keepEditing}
            disabled={saving || choosing}
            onClick={discardPrompt ? () => setDiscardPrompt(false) : close}
          >
            {discardPrompt ? '계속 편집' : '닫기'}
          </button>
          {discardPrompt ? (
            <button className={solidDangerBtnCls} onClick={() => { discardAllowed.current = true; close(); }}>입력 버리고 닫기</button>
          ) : (
            <button className={primaryBtnCls} disabled={!dirty || saving || choosing} onClick={() => void save()}>
              {saving ? '저장 중…' : '변경 저장'}
            </button>
          )}
        </>
      )}
    >
      {error && (
        <div role="alert" className="mb-3 text-[13px] text-danger">
          <p>{error}</p>
          <button className={`${btnCls} mt-2`} onClick={() => void load()}>
            다시 불러오기
          </button>
        </div>
      )}
      <SettingsGroup title="즉시 적용" note="화면 모드, AI 모델·계정, Google Drive는 변경 즉시 적용됩니다. 아래 변경 저장 버튼과는 별개입니다.">
        <SettingsSection title="화면">
          <SettingsRow label="화면 모드" description={`시스템은 ${OS_NAME} 화면 설정을 따릅니다.`}>
            <ThemeSwitch />
          </SettingsRow>
        </SettingsSection>
        <SettingsSection title="AI 모델">
          <div className="settings-models px-4 py-3"><AiPicker /></div>
        </SettingsSection>
        <div className="mt-6">
          <ProviderConnections desktop={system?.desktop ?? !!window.paperReaderDesktop} focus={providerFocus} />
        </div>
        {system && <SyncSettings />}
      </SettingsGroup>
      {!draft || !system ? (
        !error && <p role="status" className="mt-3 text-[13px] text-fg-muted">불러오는 중…</p>
      ) : (
        <>
          <SettingsGroup title="저장 후 적용" note="읽기 맞춤, Obsidian 볼트, 연락처 이메일, 새 버전 알림은 변경 저장을 눌러야 적용됩니다.">
            <SettingsSection title="읽기 맞춤">
              <SettingsRow
                label="나에 대해"
                labelFor="settings-reader"
                description="분석과 토론이 설명의 깊이·예시·강조점을 맞출 때 참고합니다. 번역에는 쓰이지 않습니다."
              >
                <textarea
                  id="settings-reader"
                  className={`${inputCls} resize-y`}
                  rows={4}
                  placeholder="예: 응집물질물리 대학원생. 2차원 소재의 전자 구조를 연구하고, 통계 방법론은 익숙하지 않음."
                  value={draft.readerContext}
                  disabled={saving}
                  onChange={(e) => change({ readerContext: e.target.value })}
                />
              </SettingsRow>
            </SettingsSection>
            <SettingsSection title="Obsidian">
              <SettingsRow label="볼트 폴더" labelFor={window.paperReaderDesktop ? undefined : 'settings-vault'} description="노트는 볼트의 04_References/Papers 폴더에 저장됩니다. 경로를 지워도 이미 내보낸 노트는 남습니다.">
                <VaultPicker
                  id="settings-vault"
                  value={draft.vaultPath}
                  home={system.home}
                  disabled={saving}
                  onBusyChange={setChoosing}
                  onChange={(vaultPath) => change({ vaultPath })}
                />
              </SettingsRow>
            </SettingsSection>
            <SettingsSection title="논문 찾기">
              <SettingsRow
                label="연락처 이메일"
                labelFor="settings-email"
                aside={<span className="text-[11px] text-fg-dim">선택</span>}
                description="입력하면 무료로 공개된 PDF를 더 잘 찾아옵니다. Crossref·OpenAlex·Unpaywall에 연락처로만 전달됩니다."
              >
                <input
                  id="settings-email"
                  type="email"
                  className={inputCls}
                  placeholder="name@example.com"
                  value={draft.contactEmail}
                  disabled={saving}
                  onChange={(e) => change({ contactEmail: e.target.value })}
                />
              </SettingsRow>
            </SettingsSection>
            <SettingsSection title="업데이트">
              <SettingsRow
                label="새 버전 알림"
                labelFor="settings-update"
                aside={
                  <input id="settings-update" type="checkbox" checked={draft.updateCheck} disabled={saving} onChange={(e) => change({ updateCheck: e.target.checked })} />
                }
                description="하루에 한 번 GitHub에서 최신 버전 번호만 확인합니다. 논문 내용은 보내지 않습니다."
              />
            </SettingsSection>
          </SettingsGroup>
          <SettingsGroup title="이 기기의 파일" note="위치 확인은 설정을 변경하지 않습니다.">
            <SettingsSection title="저장 위치">
              <PathRow label="논문 데이터" path={system.dataDir} home={system.home} target="data" />
              <PathRow label="PDF·그림" path={system.filesPath} home={system.home} target="files" />
            </SettingsSection>
          </SettingsGroup>
        </>
      )}
    </Dialog>
  );
}
