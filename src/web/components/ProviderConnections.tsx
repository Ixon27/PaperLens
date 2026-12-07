import { useEffect, useId, useRef } from 'react';
import type { EngineId } from '../../shared/models';
import { providerConnectionLabel, refreshProvider, runProviderAction, useProviderStatuses, type ProviderState } from '../state/models';
import { btnCls, inputCls, smallGhostBtnCls } from './Dialog';
import { SettingsRow, SettingsSection } from './SettingsRows';

export type ProviderFocus = { engine?: EngineId };
const providers = [
  { id: 'claude', name: 'Claude Code', setup: 'https://code.claude.com/docs/en/setup', auth: 'https://code.claude.com/docs/en/authentication' },
  { id: 'codex', name: 'Codex', setup: 'https://developers.openai.com/codex/cli/', auth: 'https://developers.openai.com/codex/auth/' },
] as const;

function ProviderRow({ id, name, setup, auth, desktop, provider }: {
  id: EngineId; name: string; setup: string; auth: string; desktop: boolean; provider: ProviderState;
}) {
  const codeId = useId();
  const codeInput = useRef<HTMLInputElement>(null);
  const { status, busy, loading, error, actionErrors } = provider;
  const operation = status?.operation;
  const running = operation?.state === 'running';
  const connectLabel = !status?.installed ? 'CLI 설치 후 브라우저 로그인'
    : status.auth === 'connected' ? '브라우저에서 다시 로그인' : '브라우저에서 로그인';
  const showHelp = !status?.installed && status?.canInstall === false;
  const action = running ? 'cancel' : 'connect';
  const actionLabel = running ? '연결 작업 취소' : connectLabel;
  const actionError = actionErrors[action];
  const codeError = actionErrors.code;
  const setupLink = <a className="text-accent underline underline-offset-2" href={setup} target="_blank" rel="noreferrer">공식 설치 안내</a>;

  const sendCode = async () => {
    const input = codeInput.current;
    if (!input?.value.trim()) return;
    const code = input.value;
    if (await runProviderAction(id, 'code', code)) input.value = '';
  };
  return (
    <section data-ai-provider={id} tabIndex={-1} aria-label={name} className="rounded-md focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-focus">
      <SettingsRow label={name} aside={desktop ? <span role="status" className="text-xs text-fg-muted">{providerConnectionLabel(provider)}</span> : undefined}>
        {desktop && <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {(running || (status && (status.installed || status.canInstall))) &&
              <button type="button" className={btnCls} disabled={busy}
                aria-describedby={actionError ? `${codeId}-action-error` : undefined}
                onClick={() => void runProviderAction(id, action)}>{actionLabel}</button>}
            {(!running || error) && <button type="button" className={smallGhostBtnCls} disabled={busy || loading}
              onClick={() => void refreshProvider(id)}>연결 상태 다시 확인</button>}
          </div>
          {actionError && <p id={`${codeId}-action-error`} role="alert" className="break-words text-xs text-danger">{actionLabel} 요청에 실패했습니다. {actionError}</p>}
          {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
          {showHelp && <p className="text-xs text-fg-muted">자동 설치가 지원되지 않습니다. {setupLink}에 따라 설치한 뒤 다시 확인하세요.</p>}
          {operation?.message && !(operation.state === 'success' && status?.auth !== 'connected') &&
            <p role={operation.state === 'error' ? 'alert' : 'status'} className={`text-xs ${operation.state === 'error' ? 'text-danger' : 'text-fg-muted'}`}>{operation.message}</p>}
          {operation?.state === 'success' && status?.auth !== 'connected' &&
            <p role="status" className="text-xs text-fg-muted">로그인 완료를 확인할 수 없습니다. 연결 상태를 다시 확인하거나 로그인하세요.</p>}
          {id === 'claude' && running && operation.codeNeeded && (
            <form className="space-y-2" onSubmit={e => { e.preventDefault(); void sendCode(); }}>
              <label htmlFor={codeId} className="block text-xs text-fg-muted">브라우저 로그인 코드</label>
              <div className="flex items-center gap-2">
                <input ref={codeInput} id={codeId} type="password" autoComplete="off" required disabled={busy}
                  aria-describedby={`${codeId}-hint${codeError ? ` ${codeId}-error` : ''}`}
                  aria-invalid={!!codeError || undefined} className={`${inputCls} min-w-0 flex-1`} />
                <button type="submit" className={btnCls} disabled={busy}>코드 전달</button>
              </div>
              <p id={`${codeId}-hint`} className="text-xs text-fg-muted">브라우저가 별도 코드를 표시했을 때만 입력하세요.</p>
              {codeError && <p id={`${codeId}-error`} role="alert" className="text-xs text-danger">코드를 전달하지 못했습니다. {codeError}</p>}
            </form>
          )}
        </div>}
        <details className="mt-2 text-xs text-fg-muted">
          <summary className="cursor-pointer rounded-md">상세/고급</summary>
          <p className="mt-2 leading-relaxed">
            {!showHelp && <>{setupLink}{' · '}</>}
            <a className="text-accent underline underline-offset-2" href={auth} target="_blank" rel="noreferrer">로그인 도움말</a>
          </p>
          {desktop && <p className="mt-1">연결 작업을 취소해도 이미 로그인한 CLI 계정에서 로그아웃하지 않습니다.</p>}
        </details>
      </SettingsRow>
    </section>
  );
}

export function ProviderConnections({ desktop, focus }: { desktop: boolean; focus?: ProviderFocus }) {
  const statuses = useProviderStatuses(desktop);
  const section = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus) return;
    const group = section.current;
    const target = focus.engine ? group?.querySelector<HTMLElement>(`[data-ai-provider="${focus.engine}"]`) : group;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
  }, [focus]);
  return (
    <div ref={section} tabIndex={-1} role="region" aria-label="AI 연결" className="rounded-lg focus-visible:outline-2 focus-visible:outline-focus">
      <SettingsSection title="AI 연결" note={desktop
        ? '앱에 비밀번호나 토큰을 입력하지 않습니다.'
        : '계정 연결은 데스크톱 앱에서 할 수 있습니다. AI 없이도 PDF를 읽을 수 있습니다.'}>
        {desktop && <p className="px-4 py-3 text-xs leading-relaxed text-fg-muted">AI 연결은 선택입니다. 이미 CLI가 설치되어 있으면 브라우저 로그인만 필요합니다.</p>}
        {providers.map(p => <ProviderRow key={p.id} {...p} desktop={desktop} provider={statuses[p.id]} />)}
      </SettingsSection>
    </div>
  );
}
