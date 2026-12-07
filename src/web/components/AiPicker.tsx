import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { api } from '../api';
import type { Settings } from '../types';
import type { EngineId, ModelCatalog, ModelChoice } from '../../shared/models';
import { resolveEffort } from '../../shared/models';
import { engineLabel } from '../labels';
import { refreshCatalog, refreshCatalogAfterProviderChange, useModelCatalog } from '../state/models';
import { iconBtnCls } from './Dialog';
import { EffortControl, EngineTabs, ModelList, choicesFor, effortAfterModelChange, effortStatus, modelLabel } from './ModelChooser';
import { useToast } from './Toast';

type Profile = 'quick' | 'heavy';
type Patch = { engine?: EngineId; claude?: Partial<Settings['claude']>; codex?: Partial<Settings['codex']> };

const PROFILES: { id: Profile; title: string; subtitle: string }[] = [
  { id: 'quick', title: '빠른 작업', subtitle: '번역 · 요약 · 핵심 용어 · 용어 설명 · 대화 · 참고문헌 추출 · 분야 판별 · 내보내기 이름' },
  { id: 'heavy', title: '깊은 작업', subtitle: '심층 분석 · 추가 분석 · 마인드맵 · 퀴즈 생성 · 인터랙티브 그림 · 연구 계보 · 논문 비교 · 발표 준비' },
];

function applyPatch(s: Settings, p: Patch): Settings {
  return { ...s, engine: p.engine ?? s.engine, claude: { ...s.claude, ...p.claude }, codex: { ...s.codex, ...p.codex } };
}

const modelKey = (p: Profile) => (p === 'quick' ? 'quickModel' : 'heavyModel');
const effortKey = (p: Profile) => (p === 'quick' ? 'quickEffort' : 'heavyEffort');

function ProfileRow({
  title,
  subtitle,
  engine,
  catalog,
  loading,
  error,
  model,
  effort,
  expanded,
  onToggle,
  onModel,
  onEffort,
}: {
  title: string;
  subtitle: string;
  engine: EngineId;
  catalog: ModelCatalog | null;
  loading: boolean;
  error: string | null;
  model: string;
  effort: string;
  expanded: boolean;
  onToggle(): void;
  onModel(m: ModelChoice): void;
  onEffort(v: string): void;
}) {
  const choice = choicesFor(engine, catalog, model).find((m) => m.value === model);
  const levels = choice?.efforts ?? [];
  const effectiveEffort = resolveEffort(effort, choice);
  return (
    <div>
      <div className="flex items-center gap-1 rounded-xl px-2">
        <EffortControl label={title} value={effectiveEffort} levels={levels} onChange={onEffort} />
        <button
          className="flex min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-2.5 text-left transition-colors duration-150 hover:bg-hover"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-medium text-fg">{title}</span>
            <span className="block text-[11.5px] text-fg-dim">{subtitle}</span>
          </span>
          <span className="min-w-0 max-w-[45%] truncate text-[12.5px] text-fg">{modelLabel(engine, catalog, model)}</span>
          <ChevronDown size={14} className={`shrink-0 text-fg-muted transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`} />
        </button>
      </div>
      <div className="pr-accordion" data-open={expanded || undefined}>
        <div
          ref={(el) => {
            if (el) el.inert = !expanded;
          }}
        >
          <ModelList
            label={title}
            engine={engine}
            catalog={catalog}
            loading={loading}
            error={error}
            model={model}
            onModel={onModel}
          />
          <p className="px-2 pb-2 text-[11px] text-fg-dim">{effortStatus(effort, choice)}</p>
        </div>
      </div>
    </div>
  );
}

/** Top-bar model · effort picker. Changes save immediately; the catalog is CLI metadata only. */
export function AiPicker() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [settingsError, setSettingsError] = useState('');
  const [engines, setEngines] = useState<Record<EngineId, boolean>>({ claude: true, codex: true });
  const { catalog, loading: catalogLoading, error: catalogError, refresh } = useModelCatalog();
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<Profile | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const savedRef = useRef<Settings | null>(null);
  const pendingRef = useRef<Patch[]>([]);
  const savingRef = useRef(false);
  const toast = useToast();

  const loadSettings = useCallback(() => {
    setSettingsError('');
    Promise.all([api<Settings>('/api/settings'), api<Record<EngineId, boolean>>('/api/engines')])
      .then(([s, e]) => {
        savedRef.current = s;
        setSettings(s);
        setEngines(e);
      })
      .catch((e: unknown) => setSettingsError(e instanceof Error ? e.message : 'AI 설정을 불러오지 못했습니다'));
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    let disposed = false;
    const watchers = new Map<EngineId, number>();
    const onProviderChanged = () => {
      void api<Record<EngineId, boolean>>('/api/engines').then(setEngines).catch(() => {});
      void api<Settings>('/api/settings').then((s) => {
        if (savingRef.current) return;
        savedRef.current = s;
        setSettings(s);
        window.dispatchEvent(new CustomEvent('paperlens-model-settings', { detail: s }));
      }).catch(() => {});
      void refreshCatalogAfterProviderChange();
    };
    const watchProvider = async (engine: EngineId) => {
      try {
        const status = await api<{ operation: { state: string } | null }>(`/api/providers/${engine}`);
        if (disposed) return;
        if (status.operation?.state === 'running') {
          watchers.set(engine, window.setTimeout(() => void watchProvider(engine), 2000));
          return;
        }
      } catch { /* Reopening AI 연결 can refresh a failed status check. */ }
      watchers.delete(engine);
      if (!disposed) onProviderChanged();
    };
    const onProviderStarted = (event: Event) => {
      const engine = (event as CustomEvent<EngineId>).detail;
      if ((engine !== 'claude' && engine !== 'codex') || watchers.has(engine)) return;
      watchers.set(engine, 0);
      void watchProvider(engine);
    };
    window.addEventListener('paperlens-provider-changed', onProviderChanged);
    window.addEventListener('paperlens-provider-started', onProviderStarted);
    return () => {
      disposed = true;
      for (const timer of watchers.values()) clearTimeout(timer);
      window.removeEventListener('paperlens-provider-changed', onProviderChanged);
      window.removeEventListener('paperlens-provider-started', onProviderStarted);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    void refreshCatalog();
    void api<Record<EngineId, boolean>>('/api/engines')
      .then(setEngines)
      .catch(() => {});
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  const patch = (p: Patch) => {
    pendingRef.current.push(p);
    const update = () => {
      if (savedRef.current) {
        const current = pendingRef.current.reduce(applyPatch, savedRef.current);
        setSettings(current);
        window.dispatchEvent(new CustomEvent('paperlens-model-settings', { detail: current }));
      }
    };
    update();
    if (savingRef.current) return;
    savingRef.current = true;
    void (async () => {
      while (pendingRef.current.length) {
        const next = pendingRef.current[0];
        try {
          savedRef.current = await api<Settings>('/api/settings', { method: 'PUT', json: next });
        } catch (e) {
          toast(e instanceof Error ? e.message : '설정을 저장하지 못했습니다', { tone: 'error' });
        }
        pendingRef.current.shift();
        update();
      }
      savingRef.current = false;
    })();
  };

  const engine = settings?.engine;
  const profiles = settings && settings[settings.engine];
  const engineError = catalogError ?? (engine ? catalog?.[engine].error ?? null : null);
  const status = catalogLoading ? '모델 목록 불러오는 중…' : engineError ?? 'CLI에서 불러온 목록';

  return (
    <div
      ref={wrapRef}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }}
    >
      <button
        ref={triggerRef}
        className="library-quiet"
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        title={engine ? `${engineLabel(engine)} 모델 설정` : 'AI 모델 설정'}
        onClick={() => setOpen((current) => !current)}
      >
        <SlidersHorizontal size={16} aria-hidden />
        AI 모델
      </button>
      {open && (
        <section
          id={panelId}
          aria-label="AI 모델 설정"
          className="paper-ai-panel no-drag rounded-xl border border-line bg-raised p-2 shadow-pop"
        >
          {engine && profiles ? (
            <>
              <EngineTabs value={engine} engines={engines} onChange={(e) => void patch({ engine: e })} />
              <div className="mt-1">
                {PROFILES.map((profile) => (
                  <ProfileRow
                    key={profile.id}
                    title={profile.title}
                    subtitle={profile.subtitle}
                    engine={engine}
                    catalog={catalog}
                    loading={catalogLoading && !catalog}
                    error={engineError}
                    model={profiles[modelKey(profile.id)]}
                    effort={profiles[effortKey(profile.id)]}
                    expanded={expanded === profile.id}
                    onToggle={() => setExpanded((current) => current === profile.id ? null : profile.id)}
                    onModel={(model) => void patch({
                      [engine]: {
                        [modelKey(profile.id)]: model.value,
                        [effortKey(profile.id)]: effortAfterModelChange(profiles[effortKey(profile.id)], model),
                      },
                    })}
                    onEffort={(value) => void patch({ [engine]: { [effortKey(profile.id)]: value } })}
                  />
                ))}
                <p className="px-3 pt-1 text-[12px] text-fg-muted">대화·설명 카드는 기본적으로 빠른 작업 모델을 사용하며, 대화에서 별도로 선택한 모델이 있으면 그 설정을 따릅니다.</p>
                <p className="px-3 pt-1 text-[12px] text-fg-muted">퀴즈의 새 문제 생성은 깊은 작업 모델을 사용합니다. 보기 선택·정답 확인·다시 풀기와 논문 목록 내보내기는 AI를 호출하지 않습니다.</p>
              </div>
              <div className="mt-2 flex items-center justify-between gap-2 border-t border-line px-2 pt-2">
                <span className="min-w-0 text-[12px] text-fg-muted">{status}</span>
                <button className={iconBtnCls} aria-label="모델 목록 새로고침" disabled={catalogLoading} onClick={refresh}>
                  <RefreshCw size={14} aria-hidden />
                </button>
              </div>
            </>
          ) : settingsError ? (
            <div className="p-2">
              <p role="alert" className="text-danger">{settingsError}</p>
              <button className="library-quiet" onClick={loadSettings}>다시 시도</button>
            </div>
          ) : <p role="status" className="p-2 text-fg-muted">AI 설정을 불러오는 중…</p>}
        </section>
      )}
    </div>
  );
}
