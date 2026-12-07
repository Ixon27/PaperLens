import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, RefreshCw, SlidersHorizontal } from 'lucide-react';
import type { EngineId, ModelCatalog, ModelChoice } from '../../shared/models';
import { catalogModel, resolveEffort } from '../../shared/models';
import { engineLabel } from '../labels';
import { providerConnectionLabel, refreshProvider, useModelCatalog, useModelPreferences, useProviderStatuses, type ModelFailure } from '../state/models';
import { iconBtnCls, smallBtnCls } from './Dialog';
import { CliDetails, EffortControl, EngineTabs, ModelList, effortAfterModelChange, effortStatus, modelLabel } from './ModelChooser';

type Profile = 'quick' | 'heavy';
const emptyModels: ModelChoice[] = [];

const PROFILES: { id: Profile; title: string; subtitle: string }[] = [
  { id: 'quick', title: '빠른 작업', subtitle: '번역·요약 등' },
  { id: 'heavy', title: '깊은 작업', subtitle: '심층 분석·논문 비교 등' },
];

const modelKey = (p: Profile) => (p === 'quick' ? 'quickModel' : 'heavyModel');
const effortKey = (p: Profile) => (p === 'quick' ? 'quickEffort' : 'heavyEffort');

function SaveFailure({ failure, label, attempted, onRetry }: { failure?: ModelFailure; label: string; attempted?: string; onRetry(): void }) {
  if (!failure) return null;
  return <div className="space-y-1.5 px-2 py-1.5 text-xs text-danger">
    <p role="alert" className="break-words">{label}{attempted && ` · ${attempted}`}: 저장하지 못했습니다. {failure.message}</p>
    <button type="button" className={smallBtnCls} aria-label={`${label} 저장 다시 시도`} onClick={onRetry}>저장 다시 시도</button>
  </div>;
}

function ProfileRow({
  title,
  subtitle,
  engine,
  catalog,
  loading,
  pending,
  failure,
  attempted,
  onRetry,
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
  pending: boolean;
  failure?: ModelFailure;
  attempted?: string;
  onRetry(): void;
  model: string;
  effort: string;
  expanded: boolean;
  onToggle(): void;
  onModel(m: ModelChoice): void;
  onEffort(v: string): void;
}) {
  const models = catalog?.[engine].models ?? emptyModels;
  const choice = catalogModel(engine, models, model);
  const levels = choice?.efforts ?? emptyEfforts;
  const effectiveEffort = resolveEffort(effort, choice);
  const storedModel = modelLabel(engine, catalog, model);
  const actual = model === '' ? choice?.label : choice?.resolvedModel;
  const selection = actual && actual !== storedModel ? `${storedModel} · ${actual}` : storedModel;
  const isSavedOnly = model !== '' && !loading && !choice;
  const panelId = useId();
  return (
    <div>
      <div className="flex items-center gap-1 rounded-xl px-2">
        <EffortControl label={title} value={effectiveEffort} levels={levels} disabled={pending} onChange={onEffort} />
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors duration-150 hover:bg-hover focus-visible:outline-2 focus-visible:outline-focus"
          aria-expanded={expanded} aria-controls={expanded ? panelId : undefined}
          onClick={onToggle}
        >
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-medium text-fg">{title}</span>
            <span className="block text-xs text-fg-muted">{subtitle}</span>
          </span>
          <span className="min-w-0 max-w-[55%] break-words text-right text-xs text-fg">
            {selection}
            {isSavedOnly && <span className="block text-fg-muted">{catalog && !catalog[engine].error ? '저장됨 · 목록에 없음' : '저장됨 · 목록 확인 불가'}</span>}
          </span>
          <ChevronDown size={14} aria-hidden className={`shrink-0 text-fg-muted transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`} />
        </button>
      </div>
      <SaveFailure failure={failure} label={title} attempted={attempted} onRetry={onRetry} />
      {expanded && <div id={panelId}>
        <ModelList label={title} engine={engine} catalog={catalog} loading={loading}
          error={null} model={model} onModel={onModel} showDetails={false} />
        <p className="px-2 pb-2 text-xs text-fg-muted">{effortStatus(effort, choice)}</p>
      </div>}
    </div>
  );
}

const emptyEfforts: string[] = [];

export function AiPicker() {
  const { settings, loadError, load, change, retry, pending, failures } = useModelPreferences();
  const { catalog, loading: catalogLoading, error: catalogError, refresh } = useModelCatalog(false);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<Profile | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const desktop = !!window.paperReaderDesktop;
  const statuses = useProviderStatuses(open && desktop);

  useEffect(() => {
    if (!open) return;
    void load();
    void refresh();
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open, load, refresh]);

  const engine = settings?.engine;
  const profiles = settings && settings[settings.engine];
  const engineError = catalogError ?? (engine ? catalog?.[engine].error ?? null : null);
  const provider = engine && statuses[engine];
  const cli = engine && catalog?.[engine].cli;
  const browserStatus = cli?.path ? 'CLI 설치됨 · 로그인 확인 불가' : cli ? 'CLI 설치 필요' : '이 화면에서 로그인 확인 불가';
  const engines = {
    claude: statuses.claude.status?.installed ?? !!(catalog?.claude.cli?.path || catalog?.claude.models.length),
    codex: statuses.codex.status?.installed ?? !!(catalog?.codex.cli?.path || catalog?.codex.models.length),
  };
  const title = engine && profiles ? `${engineLabel(engine)} · ${modelLabel(engine, catalog, profiles.quickModel)}` : 'AI 모델 설정';
  const openConnections = () => {
    triggerRef.current?.focus();
    setOpen(false);
    window.dispatchEvent(new CustomEvent('paperlens-open-provider-settings', { detail: engine }));
  };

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
        type="button" className="library-quiet"
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        aria-label="AI 모델" title={title}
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
          {loadError && <div className="space-y-1 px-2 py-1.5 text-xs text-danger">
            <p role="alert">모델 설정을 불러오지 못했습니다. {loadError}</p>
            <button type="button" className={smallBtnCls} onClick={() => void load()}>설정 다시 불러오기</button>
            {!engine && <button type="button" className={smallBtnCls} onClick={openConnections}>AI 연결 설정</button>}
          </div>}
          {engine && profiles && provider ? (
            <>
              <EngineTabs value={engine} engines={engines} onChange={(e) => void change('engine', { engine: e })} />
              <SaveFailure failure={failures.get('engine')} label="AI 제공자" onRetry={() => void retry('engine')} />
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 py-1.5">
                <p role="status" className="text-xs text-fg-muted">{desktop ? providerConnectionLabel(provider) : browserStatus}</p>
                <button type="button" className={smallBtnCls} onClick={openConnections}>AI 연결 설정</button>
              </div>
              {desktop && provider.error && <div className="space-y-1 px-2 pb-1.5 text-xs text-danger">
                <p role="alert">{provider.error}</p>
                <button type="button" className={smallBtnCls} disabled={provider.loading} onClick={() => void refreshProvider(engine)}>연결 상태 다시 확인</button>
              </div>}
              <div className="border-t border-line pt-1">
                {PROFILES.map((profile) => {
                  const slot = `${engine}:${profile.id}` as const;
                  const failure = failures.get(slot);
                  const modelField = modelKey(profile.id);
                  const effortField = effortKey(profile.id);
                  const attempted = failure?.patch[engine]?.[modelField];
                  return <ProfileRow
                    key={slot}
                    title={profile.title}
                    subtitle={profile.subtitle}
                    engine={engine}
                    catalog={catalog}
                    loading={catalogLoading && !catalog}
                    pending={pending.has(slot)}
                    failure={failure}
                    attempted={attempted === undefined ? '작업 강도' : modelLabel(engine, catalog, attempted)}
                    onRetry={() => void retry(slot)}
                    model={profiles[modelField]}
                    effort={profiles[effortField]}
                    expanded={expanded === profile.id}
                    onToggle={() => setExpanded((current) => current === profile.id ? null : profile.id)}
                    onModel={(choice) => {
                      if (choice.value !== profiles[modelField]) {
                        void change(slot, { [engine]: {
                          [modelField]: choice.value,
                          [effortField]: effortAfterModelChange(profiles[effortField], choice),
                        } });
                      }
                    }}
                    onEffort={(value) => void change(slot, { [engine]: { [effortField]: value } })}
                  />;
                })}
              </div>
              {engineError && <p role="alert" className="break-words px-2 text-xs text-danger">모델 목록을 확인하지 못했습니다. {engineError}</p>}
              <div className="flex items-center justify-between gap-2 border-t border-line px-2 pt-1.5">
                <span role="status" className="min-w-0 text-xs text-fg-muted">
                  {pending.size ? '저장 중…' : catalogLoading ? '모델 목록을 읽는 중…' : engineError ? '모델 목록 다시 확인' : 'CLI 모델 목록'}
                </span>
                <button className={iconBtnCls} aria-label="모델 목록 새로고침" disabled={catalogLoading} onClick={refresh}>
                  <RefreshCw size={14} aria-hidden />
                </button>
              </div>
              <CliDetails engine={engine} cli={catalog?.[engine].cli}>
                <p>대화는 별도 선택이 없으면 빠른 작업 모델을 사용합니다. 모델 목록은 계정의 모델 사용 권한을 보장하지 않습니다.</p>
              </CliDetails>
            </>
          ) : !loadError && <p role="status" className="p-2 text-xs text-fg-muted">AI 설정을 불러오는 중…</p>}
        </section>
      )}
    </div>
  );
}
