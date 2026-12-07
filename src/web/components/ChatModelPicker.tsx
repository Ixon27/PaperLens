import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown } from 'lucide-react';
import { api } from '../api';
import type { Settings } from '../types';
import { smallBtnCls } from './Dialog';
import type { EngineId, ModelSpec } from '../../shared/models';
import { preferredEffort, resolveEffort } from '../../shared/models';
import { refreshCatalog, useModelCatalog } from '../state/models';
import { formatMadeBy } from './ModelBadge';
import { EffortControl, EngineTabs, ModelList, choicesFor, effortAfterModelChange, effortStatus, modelLabel } from './ModelChooser';
import { engineLabel } from '../labels';
import { usePresence } from './motion';

const quickSpec = (s: Settings, engine: EngineId): ModelSpec => ({ engine, model: s[engine].quickModel, effort: s[engine].quickEffort });

const POP_W = 340;

/** Fixed-position box beside the pill: the pill sits in scrolling, clipping panels. */
function popoverStyle(rect: DOMRect, placement: 'down' | 'up'): CSSProperties {
  const style: Record<string, string | number> = {};
  if (placement === 'down') {
    style.top = rect.bottom + 8;
    style.maxHeight = innerHeight - rect.bottom - 16;
  } else {
    style.bottom = innerHeight - rect.top + 8;
    style.maxHeight = rect.top - 16;
  }
  if (rect.right - POP_W < 8) style.left = 8;
  else style.right = innerWidth - rect.right;
  style['--pr-origin'] = placement === 'down' ? 'top right' : 'bottom right';
  style['--pr-pop-dy'] = placement === 'down' ? '-4px' : '4px';
  return style as CSSProperties;
}

/** The model of one conversation; `null` follows the 빠른 작업 setting. */
export function ChatModelPicker({
  value,
  disabled,
  onChange,
  placement = 'down',
}: {
  value: ModelSpec | null;
  disabled: boolean;
  onChange(v: ModelSpec | null): void;
  placement?: 'down' | 'up';
}) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [engines, setEngines] = useState<Record<EngineId, boolean> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const { catalog, loading, error } = useModelCatalog();
  const [pending, setPending] = useState(true);
  const [open, setOpen] = useState(false);
  const [popStyle, setPopStyle] = useState<CSSProperties>({});
  const presence = usePresence(open, 120);
  const wrapRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const settingsVersion = useRef(0);

  useEffect(() => {
    const onSettings = (event: Event) => {
      settingsVersion.current++;
      setSettings((event as CustomEvent<Settings>).detail);
    };
    window.addEventListener('paperlens-model-settings', onSettings);
    return () => window.removeEventListener('paperlens-model-settings', onSettings);
  }, []);

  // The 빠른 작업 setting can change in the top bar at any time.
  const load = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    const version = settingsVersion.current;
    setPending(true);
    void Promise.all([api<Settings>('/api/settings', { signal }), api<Record<EngineId, boolean>>('/api/engines', { signal })])
      .then(([s, e]) => {
        if (signal.aborted) return;
        if (settingsVersion.current === version) setSettings(s);
        setEngines(e);
        setLoadError(null);
      })
      .catch((error: Error) => {
        if (!signal.aborted) setLoadError(error.message);
      })
      .finally(() => {
        if (signal.aborted) return;
        request.current = null;
        setPending(false);
      });
  }, []);
  useEffect(() => {
    load();
    return () => request.current?.abort();
  }, [load]);
  useEffect(() => {
    if (open) popRef.current?.focus({ preventScroll: true });
  }, [open, presence.mounted]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!wrapRef.current?.contains(t) && !popRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      pillRef.current?.focus();
    };
    const close = () => setOpen(false);
    // The popover is fixed: any scrolling container around the pill would leave it behind.
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && wrapRef.current && e.target.contains(wrapRef.current)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  const defaultSpec = settings && quickSpec(settings, settings.engine);
  const shown = value ?? defaultSpec;
  const engineError = error ?? (shown && catalog?.[shown.engine].error) ?? null;
  const choice = shown ? choicesFor(shown.engine, catalog, shown.model).find((m) => m.value === shown.model) : undefined;
  const requestedEffort = preferredEffort(shown?.effort ?? '', 'quick');
  const effectiveEffort = resolveEffort(requestedEffort, choice);

  return (
    <div ref={wrapRef} className="relative inline-flex min-w-0 items-center rounded-full border border-line">
      {shown && (
        <EffortControl
          label="Chat"
          value={effectiveEffort}
          levels={choice?.efforts ?? []}
          disabled={disabled}
          onChange={(effort) => onChange({ ...shown, effort })}
        />
      )}
      <button
        ref={pillRef}
        className={`inline-flex h-7 max-w-[min(200px,100%)] min-w-0 items-center gap-1.5 rounded-full pr-2.5 text-[12px] text-fg-muted transition-colors duration-150 hover:text-fg disabled:opacity-50 ${choice?.efforts.length ? '' : 'pl-2.5'}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        title={value === null ? '기본 설정(빠른 작업)을 따릅니다' : undefined}
        onClick={() => {
          if (!open) {
            if (pillRef.current) setPopStyle(popoverStyle(pillRef.current.getBoundingClientRect(), placement));
            if (!pending && !loadError) load();
            if (!error && !engineError) void refreshCatalog();
          }
          setOpen((o) => !o);
        }}
      >
        <span className="truncate">{shown ? `${engineLabel(shown.engine)} · ${modelLabel(shown.engine, catalog, shown.model)}` : '대화 모델'}</span>
        <ChevronDown size={12} className={`shrink-0 transition-transform duration-200 ${open !== (placement === 'up') ? 'rotate-180' : ''}`} />
      </button>
      {presence.mounted &&
        createPortal(
          <div
            ref={popRef}
            tabIndex={-1}
            role="dialog"
            aria-label="이 대화의 모델"
            className="pr-pop fixed z-[70] w-[340px] overflow-y-auto rounded-2xl border border-line bg-raised p-2 shadow-pop"
            style={popStyle}
            data-closing={presence.closing || undefined}
          >
            {loadError && (
              <div className="mb-2 flex items-center gap-2 rounded-lg bg-danger-soft p-2 text-[12px] text-danger">
                <p role="alert" className="min-w-0 flex-1">모델 설정을 불러오지 못했습니다. {loadError}</p>
                <button className={`${smallBtnCls} shrink-0`} disabled={pending} onClick={() => {
                  popRef.current?.focus({ preventScroll: true });
                  load();
                }}>다시 불러오기</button>
              </div>
            )}
            {pending && !engines && <p role="status" className="p-2 text-[12px] text-fg-muted">{loadError ? '모델 설정을 다시 불러오는 중…' : '모델 설정을 불러오는 중…'}</p>}
            {settings && engines && defaultSpec && shown && (
              <>
                <button
                  role="radio"
                  aria-checked={value === null}
                  className="mb-2 flex w-full items-start gap-2.5 rounded-xl px-3 py-2 text-left transition-colors duration-150 hover:bg-hover"
                  onClick={() => onChange(null)}
                >
                  <span
                    aria-hidden
                    className={`mt-[3px] grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border ${value === null ? 'border-accent' : 'border-line-strong'}`}
                  >
                    {value === null && <span className="h-1.5 w-1.5 rounded-full bg-accent" />}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[13px] font-medium text-fg">기본 설정 따르기</span>
                    <span className="block truncate text-[11.5px] text-fg-dim">{formatMadeBy(defaultSpec)}</span>
                  </span>
                </button>
                <EngineTabs value={shown.engine} engines={engines} onChange={(e) => onChange(quickSpec(settings, e))} />
                <div className="mt-1">
                  <ModelList
                    label="이 대화"
                    engine={shown.engine}
                    catalog={catalog}
                    loading={loading && !catalog}
                    error={engineError}
                    model={shown.model}
                    onModel={(m) => onChange({ engine: shown.engine, model: m.value, effort: effortAfterModelChange(requestedEffort, m) })}
                  />
                  {engineError && <button className={`${smallBtnCls} mx-2 mb-2`} disabled={loading} onClick={() => void refreshCatalog()}>모델 목록 다시 불러오기</button>}
                  <p className="px-2 pb-2 text-[11px] text-fg-dim">{effortStatus(requestedEffort, choice)}</p>
                </div>
              </>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
