import { expect, it, vi } from 'vitest';
import { appendModels, parseCliVersion } from '../src/server/llm/models';
import type { ModelChoice } from '../src/shared/models';
import { catalogModel, cliUpdateAvailable, preferredEffort, resolveEffort } from '../src/shared/models';
import { createModelPreferences, providerConnectionLabel, type ModelPatch } from '../src/web/state/models';
import type { Settings } from '../src/web/types';

it('keeps Claude effort levels only for models that support effort', () => {
  const models: ModelChoice[] = [];
  appendModels(models, new Set(), [
    { value: 'sonnet', displayName: 'Sonnet', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
    { value: 'old', displayName: 'Old' },
  ], 'claude');
  expect(models.map((m) => m.efforts)).toEqual([['low', 'high'], []]);
});

it('reads Codex reasoning efforts, default effort and default model, skipping hidden models', () => {
  const models: ModelChoice[] = [];
  appendModels(models, new Set(), [
    {
      model: 'gpt-x',
      displayName: 'X',
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'xhigh' }],
      defaultReasoningEffort: 'low',
      isDefault: true,
    },
    { model: 'h', hidden: true },
  ], 'codex');
  expect(models).toHaveLength(1);
  expect(models[0]).toMatchObject({ value: 'gpt-x', efforts: ['low', 'xhigh'], defaultEffort: 'low', isDefault: true });
});

it('uses only advertised concrete efforts and a supported CLI default', () => {
  const models: ModelChoice[] = [];
  appendModels(models, new Set(), [
    { value: 'new', supportsEffort: true, supportedEffortLevels: ['auto', 'low', 'high', 'high'], defaultEffort: 'high' },
    { value: 'unknown-default', supportsEffort: true, supportedEffortLevels: ['low'], defaultEffort: 'max' },
    { value: 'unsupported', supportsEffort: false, supportedEffortLevels: ['high'], defaultEffort: 'high' },
  ], 'claude');
  expect(models.map(model => ({ efforts: model.efforts, defaultEffort: model.defaultEffort }))).toEqual([
    { efforts: ['low', 'high'], defaultEffort: 'high' },
    { efforts: ['low'], defaultEffort: undefined },
    { efforts: [], defaultEffort: undefined },
  ]);
  expect(resolveEffort('max', models[0])).toBe('high');
  expect(resolveEffort('high', models[1])).toBe('');
  expect(resolveEffort('high', models[2])).toBe('');
});

it('preserves explicitly supported settings and thread effort rather than normalizing their strength', () => {
  const model: ModelChoice = { value: 'any', label: 'Any', description: '', efforts: ['low', 'high', 'max'], defaultEffort: 'high' };
  expect(resolveEffort('max', model)).toBe('max');
  expect(resolveEffort('low', model)).toBe('low');
  expect(resolveEffort('auto', model)).toBe('high');
  expect(resolveEffort('high', undefined)).toBe('');
});

it('uses low/high for empty legacy profile and thread preferences', () => {
  expect(preferredEffort('', 'quick')).toBe('low');
  expect(preferredEffort('', 'heavy')).toBe('high');
  expect(preferredEffort('auto', 'quick')).toBe('low');
  expect(preferredEffort('max', 'quick')).toBe('max');
});

it('resolves Codex CLI-default support only when the CLI identifies its default model', () => {
  const model: ModelChoice = { value: 'dynamic-model', label: 'Dynamic', description: '', efforts: ['low'], defaultEffort: 'low', isDefault: true };
  expect(catalogModel('codex', [model], '')).toBe(model);
  expect(resolveEffort('high', catalogModel('codex', [model], ''))).toBe('low');
  expect(resolveEffort('high', catalogModel('codex', [{ ...model, isDefault: false }], ''))).toBe('');
  expect(catalogModel('claude', [model], 'stale-saved-model')).toBeUndefined();
});

it('exposes version tokens without account metadata or raw CLI diagnostics', () => {
  expect(parseCliVersion('codex-cli 1.2.3\\nprivate@example.com token=secret')).toBe('1.2.3');
  expect(parseCliVersion('2.1.5 (Claude Code)')).toBe('2.1.5');
  expect(parseCliVersion('private@example.com token=secret')).toBeNull();
});

it('flags a CLI update only when the published release is numerically newer', () => {
  expect(cliUpdateAvailable('0.164.0', '0.172.0')).toBe(true);
  expect(cliUpdateAvailable('0.99.0', '0.172.0')).toBe(true);
  expect(cliUpdateAvailable('2.1.306', '2.1.332')).toBe(true);
  expect(cliUpdateAvailable('2.1.332', '2.1.332')).toBe(false);
  expect(cliUpdateAvailable('2.2.0', '2.1.332')).toBe(false);
  expect(cliUpdateAvailable('2.1.306', null)).toBe(false);
  expect(cliUpdateAvailable(null, '2.1.332')).toBe(false);
  expect(cliUpdateAvailable('2.1.306-beta.1', '2.1.332')).toBe(false);
});

const stored: Settings = {
  engine: 'claude',
  claude: { quickModel: 'saved-model', quickEffort: 'low', heavyModel: 'saved-deep', heavyEffort: 'high' },
  codex: { quickModel: '', quickEffort: 'low', heavyModel: '', heavyEffort: 'high' },
  readerContext: '', vaultPath: null, contactEmail: '', onboardingDone: true, updateCheck: false, dismissedUpdate: '',
};

it('recovers a failed quick profile across picker closes without rewriting a newer deep profile', async () => {
  const attempted = { claude: { quickModel: 'new-quick', quickEffort: 'high' } };
  const deep = { claude: { heavyModel: 'new-deep', heavyEffort: 'low' } };
  const afterDeep = { ...stored, claude: { ...stored.claude, ...deep.claude } };
  const afterRetry = { ...afterDeep, claude: { ...afterDeep.claude, ...attempted.claude } };
  const read = vi.fn(async () => afterDeep).mockResolvedValueOnce(stored);
  const write = vi.fn(async (_patch: ModelPatch) => afterRetry)
    .mockRejectedValueOnce(new Error('Disk unavailable')).mockResolvedValueOnce(afterDeep);
  const preferences = createModelPreferences(read, write, vi.fn());
  await preferences.load();
  const close = preferences.subscribe(vi.fn());
  const saving = preferences.change('claude:quick', attempted);
  expect(preferences.getSnapshot().settings?.claude.quickModel).toBe('new-quick');
  close();
  await saving;
  await preferences.change('claude:heavy', deep);

  await preferences.load();
  expect(preferences.getSnapshot().settings?.claude).toEqual(afterDeep.claude);
  expect(preferences.getSnapshot().failures.get('claude:quick')?.message).toBe('Disk unavailable');

  await Promise.all([preferences.retry('claude:quick'), preferences.retry('claude:quick')]);
  expect(write.mock.calls).toEqual([[attempted], [deep], [attempted]]);
  expect(preferences.getSnapshot().settings?.claude).toEqual(afterRetry.claude);
  expect(preferences.getSnapshot().failures.has('claude:quick')).toBe(false);
});

it('does not offer a failed deep-profile save after a newer selection in the same profile', async () => {
  const older = { claude: { heavyModel: 'older' } };
  const newer = { claude: { heavyModel: 'newer' } };
  const write = vi.fn(async (_patch: ModelPatch) => ({ ...stored, claude: { ...stored.claude, ...newer.claude } }))
    .mockRejectedValueOnce(new Error('First write failed'));
  const preferences = createModelPreferences(async () => stored, write, vi.fn());
  await preferences.load();
  void preferences.change('claude:heavy', older);
  await preferences.change('claude:heavy', newer);
  await preferences.retry('claude:heavy');
  expect(write.mock.calls).toEqual([[older], [newer]]);
  expect(preferences.getSnapshot().settings?.claude.heavyModel).toBe('newer');
  expect(preferences.getSnapshot().failures.has('claude:heavy')).toBe(false);
});

it('waits for the refreshed engine before replaying a failed provider selection', async () => {
  const newer: Settings = { ...stored, engine: 'codex' };
  const read = vi.fn(async () => newer).mockResolvedValueOnce(stored);
  const write = vi.fn(async (_patch: ModelPatch) => stored).mockRejectedValueOnce(new Error('Save failed'));
  const preferences = createModelPreferences(read, write, vi.fn());
  await preferences.load();
  await preferences.change('engine', { engine: 'codex' });
  const reopening = preferences.load();
  const retrying = preferences.retry('engine');
  await Promise.all([reopening, retrying]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(preferences.getSnapshot().settings?.engine).toBe('codex');
  expect(preferences.getSnapshot().failures.has('engine')).toBe(false);
});

it('distinguishes an installed CLI and stale or unknown status from an authenticated account', () => {
  const status = { installed: true, canInstall: true, operation: null };
  const base = { error: null, actionErrors: {}, busy: false, loading: false };
  expect(providerConnectionLabel({ ...base, status: { ...status, auth: 'disconnected' } })).toBe('CLI 설치됨 · 로그인 필요');
  expect(providerConnectionLabel({ ...base, status: { ...status, auth: 'unknown' } })).toBe('CLI 설치됨 · 로그인 확인 불가');
  expect(providerConnectionLabel({ ...base, status: { ...status, auth: 'connected' } })).toBe('CLI 설치됨 · 로그인 확인됨');
  expect(providerConnectionLabel({ ...base, status: { ...status, auth: 'connected' }, error: 'Offline' })).toBe('연결 상태 확인 실패');
});
