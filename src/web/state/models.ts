import { useEffect, useSyncExternalStore } from 'react';
import { api } from '../api';
import type { EngineId, ModelCatalog } from '../../shared/models';
import type { Settings } from '../types';

interface CatalogState {
  catalog: ModelCatalog | null;
  loading: boolean;
  error: string | null;
}

/** Shared metadata snapshot; every picker reopen and provider change explicitly refreshes it. */
let state: CatalogState = { catalog: null, loading: true, error: null };
let requested = false;
let inFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

const set = (patch: Partial<CatalogState>) => {
  state = { ...state, ...patch };
  for (const l of listeners) l();
};

export function refreshCatalog(): Promise<void> {
  requested = true;
  inFlight ??= (async () => {
    set({ loading: true, error: null });
    try {
      set({ catalog: await api<ModelCatalog>('/api/models'), loading: false });
    } catch (e) {
      set({ catalog: null, loading: false, error: e instanceof Error ? e.message : '모델 목록을 불러오지 못했습니다' });
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Re-discover after any request that began before a provider changed. */
export async function refreshCatalogAfterProviderChange(): Promise<void> {
  if (inFlight) await inFlight;
  await refreshCatalog();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const snapshot = () => state;

export function useModelCatalog(autoLoad = true): CatalogState & { refresh(): Promise<void> } {
  const s = useSyncExternalStore(subscribe, snapshot);
  useEffect(() => {
    if (autoLoad && !requested) void refreshCatalog();
  }, [autoLoad]);
  return { ...s, refresh: refreshCatalog };
}

export type ModelPatch = { engine?: EngineId } & Partial<Record<EngineId, Partial<Settings['claude']>>>;
export type ModelSlot = 'engine' | `${EngineId}:${'quick' | 'heavy'}`;
export type ModelFailure = { patch: ModelPatch; message: string };
type Write = { slot: ModelSlot; patch: ModelPatch };

function applyPatch(s: Settings, p: ModelPatch): Settings {
  return { ...s, ...p, claude: p.claude ? { ...s.claude, ...p.claude } : s.claude, codex: p.codex ? { ...s.codex, ...p.codex } : s.codex };
}

function sameChoice(a: Settings, b: Settings, slot: ModelSlot): boolean {
  if (slot === 'engine') return a.engine === b.engine;
  const [engine, profile] = slot.split(':') as [EngineId, 'quick' | 'heavy'];
  return a[engine][`${profile}Model`] === b[engine][`${profile}Model`] &&
    a[engine][`${profile}Effort`] === b[engine][`${profile}Effort`];
}

/** One optimistic queue per app, independent of the picker and settings dialog lifetimes. */
export function createModelPreferences(read: () => Promise<Settings>, write: (patch: ModelPatch) => Promise<Settings>, onChange: (settings: Settings) => void) {
  let saved: Settings | null = null;
  let loadError = '';
  let revision = 0;
  let reading: { revision: number; done: Promise<void> } | undefined;
  let writing: Promise<void> | undefined;
  const queue: Write[] = [];
  const failures = new Map<ModelSlot, ModelFailure & { baseline: Settings }>();
  const listeners = new Set<() => void>();
  const snapshot = () => ({
    settings: saved && queue.reduce((s, { patch }) => applyPatch(s, patch), saved),
    loadError,
    pending: new Set(queue.map(({ slot }) => slot)),
    failures: new Map<ModelSlot, ModelFailure>(failures),
  });
  let view = snapshot();
  const publish = () => {
    const before = view.settings;
    view = snapshot();
    if (view.settings && view.settings !== before) onChange(view.settings);
    for (const listener of listeners) listener();
  };
  const accept = (s: Settings) => {
    saved = s;
    loadError = '';
    for (const [slot, failure] of failures) {
      if (!sameChoice(failure.baseline, s, slot)) failures.delete(slot);
    }
  };
  const load = (): Promise<void> => {
    if (writing) return writing.then(load);
    if (reading?.revision === revision) return reading.done;
    const started = revision;
    const done = read().then(s => {
      if (started !== revision) return;
      accept(s);
      publish();
    }, e => {
      if (started !== revision) return;
      loadError = e instanceof Error ? e.message : '모델 설정을 불러오지 못했습니다.';
      publish();
    }).finally(() => {
      if (reading?.done === done) reading = undefined;
    });
    reading = { revision: started, done };
    return done;
  };
  const change = (slot: ModelSlot, patch: ModelPatch) => {
    if (!view.settings || sameChoice(view.settings, applyPatch(view.settings, patch), slot)) return writing;
    ++revision;
    failures.delete(slot);
    queue.push({ slot, patch });
    publish();
    writing ??= (async () => {
      while (queue.length) {
        const next = queue[0];
        const baseline = saved!;
        try {
          accept(await write(next.patch));
        } catch (e) {
          if (!queue.some(({ slot }, index) => index > 0 && slot === next.slot)) {
            failures.set(next.slot, { patch: next.patch, baseline, message: e instanceof Error ? e.message : '다시 선택하거나 저장을 다시 시도하세요.' });
          }
        }
        queue.shift();
        publish();
      }
    })().finally(() => { writing = undefined; });
    return writing;
  };
  return {
    load,
    change,
    async retry(slot: ModelSlot) {
      const failure = failures.get(slot);
      if (!failure) return;
      if (reading?.revision === revision) await reading.done;
      if (failures.get(slot) === failure) return change(slot, failure.patch);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => view,
  };
}

const preferences = createModelPreferences(
  () => api<Settings>('/api/settings'),
  patch => api<Settings>('/api/settings', { method: 'PUT', json: patch }),
  settings => window.dispatchEvent(new CustomEvent('paperlens-model-settings', { detail: settings })),
);

export function useModelPreferences() {
  return { ...useSyncExternalStore(preferences.subscribe, preferences.getSnapshot), load: preferences.load, change: preferences.change, retry: preferences.retry };
}

type ProviderStatus = {
  installed: boolean;
  auth: 'connected' | 'disconnected' | 'unknown';
  canInstall: boolean;
  operation: { phase: 'install' | 'login'; state: 'running' | 'success' | 'error' | 'cancelled'; message: string; codeNeeded: boolean } | null;
};
type ProviderAction = 'connect' | 'cancel' | 'code';
export type ProviderState = { status: ProviderStatus | null; error: string | null; actionErrors: Partial<Record<ProviderAction, string>>; loading: boolean; busy: boolean };
const providerIds = ['claude', 'codex'] as const;
const initialProvider: ProviderState = { status: null, error: null, actionErrors: {}, loading: false, busy: false };
let providers: Record<EngineId, ProviderState> = { claude: initialProvider, codex: initialProvider };
const providerListeners = new Set<() => void>();
const providerReads: Partial<Record<EngineId, Promise<void>>> = {};
const providerTimers: Partial<Record<EngineId, number>> = {};

function setProvider(engine: EngineId, patch: Partial<ProviderState>) {
  providers = { ...providers, [engine]: { ...providers[engine], ...patch } };
  for (const listener of providerListeners) listener();
}

export function providerConnectionLabel({ status, error }: ProviderState): string {
  if (error) return '연결 상태 확인 실패';
  if (!status) return '연결 상태 확인 중…';
  if (status.operation?.state === 'running') return status.operation.phase === 'install' ? 'CLI 설치 중' : '브라우저 로그인 중';
  if (!status.installed) return 'CLI 설치 필요';
  if (status.auth === 'connected') return 'CLI 설치됨 · 로그인 확인됨';
  if (status.auth === 'disconnected') return 'CLI 설치됨 · 로그인 필요';
  return 'CLI 설치됨 · 로그인 확인 불가';
}

export function refreshProvider(engine: EngineId): Promise<void> {
  if (providerReads[engine]) return providerReads[engine];
  window.clearTimeout(providerTimers[engine]);
  const before = providers[engine].status;
  setProvider(engine, { loading: true });
  return providerReads[engine] = api<ProviderStatus>(`/api/providers/${engine}`).then(status => {
    const actionErrors = { ...providers[engine].actionErrors };
    const running = status.operation?.state === 'running';
    if (running) delete actionErrors.connect;
    else delete actionErrors.cancel;
    if (!running || !status.operation?.codeNeeded) delete actionErrors.code;
    setProvider(engine, { status, error: null, loading: false, actionErrors });
    if ((!running && before && (status.installed !== before.installed || status.auth !== before.auth || before.operation?.state === 'running')) ||
      (status.operation?.state === 'success' && before?.operation?.state !== 'success')) {
      void preferences.load();
      void refreshCatalogAfterProviderChange();
    }
  }, e => {
    setProvider(engine, { error: e instanceof Error ? e.message : '연결 상태를 확인하지 못했습니다.', loading: false });
  }).finally(() => {
    delete providerReads[engine];
    if (providers[engine].status?.operation?.state === 'running') {
      providerTimers[engine] = window.setTimeout(() => void refreshProvider(engine), 2000);
    }
  });
}

export async function runProviderAction(engine: EngineId, action: ProviderAction, code?: string): Promise<boolean> {
  if (providers[engine].busy) return false;
  setProvider(engine, { busy: true });
  try {
    await api(`/api/providers/${engine}/${action}`, { method: 'POST', json: code === undefined ? undefined : { code } });
    const actionErrors = { ...providers[engine].actionErrors };
    delete actionErrors[action];
    setProvider(engine, { actionErrors });
    await providerReads[engine];
    await refreshProvider(engine);
    return true;
  } catch (e) {
    setProvider(engine, { actionErrors: { ...providers[engine].actionErrors, [action]: e instanceof Error ? e.message : '요청을 처리하지 못했습니다.' } });
    return false;
  } finally {
    setProvider(engine, { busy: false });
  }
}

const subscribeProviders = (listener: () => void) => {
  providerListeners.add(listener);
  return () => { providerListeners.delete(listener); };
};
const getProviders = () => providers;

export function useProviderStatuses(refresh: boolean) {
  useEffect(() => {
    if (refresh) for (const id of providerIds) void refreshProvider(id);
  }, [refresh]);
  return useSyncExternalStore(subscribeProviders, getProviders);
}
