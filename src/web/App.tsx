import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Link, Route, Router, Switch, useLocation, useSearch } from 'wouter';
import { Moon, Settings as SettingsIcon, Sun } from 'lucide-react';
import { api } from './api';
import type { Settings, UpdateStatus } from './types';
import { AiPicker } from './components/AiPicker';
import { iconBtnCls } from './components/Dialog';
import { OnboardingDialog } from './components/OnboardingDialog';
import type { ProviderFocus } from './components/ProviderConnections';
import { SettingsDialog } from './components/SettingsDialog';
import { isMac, SETTINGS_SHORTCUT } from './labels';
import { toggleTheme, useResolvedTheme } from './state/theme';
import { GlassProvider } from './state/glass';
import { ToastProvider } from './components/Toast';
import { Library, type LibraryView } from './pages/Library';
import { Workspace } from './pages/Workspace';
import { createPaperHistory, type PaperHistory } from './state/paperHistory';
import { PaperLeaveProvider, usePaperLeave } from './state/paperLeave';

function ThemeToggle() {
  const dark = useResolvedTheme() === 'dark';
  const label = dark ? '밝은 화면으로 전환' : '어두운 화면으로 전환';
  return (
    <button className={`${iconBtnCls} paper-header-icon`} aria-label={label} title={label} onClick={toggleTheme}>
      {dark ? <Sun size={16} aria-hidden /> : <Moon size={16} aria-hidden />}
    </button>
  );
}

function useSettingsDialog() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [providerFocus, setProviderFocus] = useState<ProviderFocus>();
  useEffect(() => {
    const openProvider = (event: Event) => {
      setProviderFocus({ engine: (event as CustomEvent<ProviderFocus['engine']>).detail });
      setSettingsOpen(true);
    };
    window.addEventListener('paperlens-open-provider-settings', openProvider);
    return () => window.removeEventListener('paperlens-open-provider-settings', openProvider);
  }, []);
  useEffect(() => window.paperReaderDesktop?.onOpenSettings(() => setSettingsOpen(true)), []);
  // The macOS app menu owns ⌘,; the Windows window has no menu bar, so the page handles Ctrl+,.
  useEffect(() => {
    if (!window.paperReaderDesktop || isMac) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key === ',') {
        e.preventDefault();
        setSettingsOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const closeSettings = () => {
    setSettingsOpen(false);
    setProviderFocus(undefined);
  };
  return { settingsOpen, setSettingsOpen, providerFocus, closeSettings };
}

function WorkspaceHeader({ onOpenSettings }: { onOpenSettings(): void }) {
  return (
    <header className="paper-chrome app-drag">
      <div className={`paper-main-header ${window.paperReaderDesktop && isMac ? 'has-traffic-lights' : ''}`}>
        <span className="paper-wordmark">PaperLens</span>
        <div className="flex-1" />
        <AiPicker />
        <ThemeToggle />
        <button
          className={`${iconBtnCls} paper-header-icon`}
          aria-label="설정"
          title={window.paperReaderDesktop ? `설정 (${SETTINGS_SHORTCUT})` : '설정'}
          onClick={onOpenSettings}
        >
          <SettingsIcon size={16} aria-hidden />
        </button>
      </div>
    </header>
  );
}

/** A slim notice when GitHub has a newer release; checked in the background, at most once a day. */
function UpdateNotice() {
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    if (!window.paperReaderDesktop) return;
    let alive = true;
    api<UpdateStatus>('/api/update')
      .then((u) => alive && setUpdate(u))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  if (!update?.available || !update.latest || !update.url) return null;
  const dismiss = () => {
    setUpdate(null);
    void api('/api/settings', { method: 'PUT', json: { dismissedUpdate: update.latest } }).catch(() => {});
  };
  return (
    <div role="status" className="flex items-center gap-3 border-t border-accent/30 bg-surface px-4 py-1.5 text-[13px] text-fg">
      <span className="min-w-0 flex-1 truncate">
        새 버전 <b>PaperLens {update.latest}</b>이 나왔습니다. 지금은 {update.current}입니다.
      </span>
      <a className="shrink-0 font-medium text-accent underline" href={update.url} target="_blank" rel="noreferrer">
        받으러 가기
      </a>
      <button className="shrink-0 text-fg-muted hover:text-fg" onClick={dismiss}>
        닫기
      </button>
    </div>
  );
}

const HistoryContext = createContext<PaperHistory | null>(null);

function useGuardedLocation(): [string, PaperHistory['navigate']] {
  const history = useContext(HistoryContext)!;
  return [useSyncExternalStore(history.subscribe, history.pathname), history.navigate];
}

function useGuardedSearch() {
  const history = useContext(HistoryContext)!;
  return useSyncExternalStore(history.subscribe, history.search);
}

function PaperRouter({ children }: { children: ReactNode }) {
  const guard = usePaperLeave();
  const [history] = useState(() => createPaperHistory(window, guard));
  useLayoutEffect(() => {
    history.start();
    const onPop = (event: PopStateEvent) => { if (history.pop()) event.stopImmediatePropagation(); };
    const onHash = (event: HashChangeEvent) => { if (history.hash()) event.stopImmediatePropagation(); };
    window.addEventListener('popstate', onPop, true);
    window.addEventListener('hashchange', onHash, true);
    return () => {
      window.removeEventListener('popstate', onPop, true);
      window.removeEventListener('hashchange', onHash, true);
    };
  }, [history]);
  return <HistoryContext.Provider value={history}>
    <Router hook={useGuardedLocation} searchHook={useGuardedSearch}>{children}</Router>
  </HistoryContext.Provider>;
}

export function App() {
  return <ToastProvider><PaperLeaveProvider><PaperRouter><AppContent /></PaperRouter></PaperLeaveProvider></ToastProvider>;
}

function AppContent() {
  const [location] = useLocation();
  const search = useSearch();
  const isLibrary = location === '/';
  const { settingsOpen, setSettingsOpen, providerFocus, closeSettings } = useSettingsDialog();
  const openSettings = useCallback(() => setSettingsOpen(true), [setSettingsOpen]);
  const libraryHref = useRef('/');
  const libraryView = useRef<LibraryView>({ q: '', filter: 'all', reading: 'all' });
  const previousLocation = useRef(location);
  const mainRef = useRef<HTMLElement>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => !window.matchMedia('(max-width: 700px)').matches);
  useLayoutEffect(() => {
    if (isLibrary) libraryHref.current = search ? `/?${search}` : '/';
    if (location !== previousLocation.current) {
      previousLocation.current = location;
      mainRef.current?.focus({ preventScroll: true });
    }
  }, [isLibrary, location, search]);
  const [setupError, setSetupError] = useState<string | null>(null);
  const loadSetup = useCallback(async () => {
    if (!window.paperReaderDesktop) return;
    setSetupError(null);
    try {
      const settings = await api<Settings>('/api/settings');
      setSetupOpen(!settings.onboardingDone);
    } catch (error) {
      setSetupError(error instanceof Error ? error.message : '초기 설정을 확인하지 못했습니다');
    }
  }, []);
  useEffect(() => {
    void loadSetup();
  }, [loadSetup]);
  const content = (
    <>
      <div className="paper-app flex h-full flex-col">
        <a
          href="#paper-main"
          className="paper-skip"
          onClick={(event) => { event.preventDefault(); mainRef.current?.focus(); }}
        >
          본문으로 건너뛰기
        </a>
        {!isLibrary && <WorkspaceHeader onOpenSettings={openSettings} />}
        <main className="min-h-0 flex-1" id="paper-main" ref={mainRef} tabIndex={-1}>
          <Switch>
            <Route path="/">
              <Library sidebarOpen={sidebarOpen} viewState={libraryView} onOpenSettings={openSettings} onToggleSidebar={() => setSidebarOpen((open) => !open)} />
            </Route>
            <Route path="/paper/:id">{(params) => <Workspace key={params.id} id={params.id} libraryHref={libraryHref.current} />}</Route>
            <Route>
              <div className="p-8">
                <h1 className="text-lg font-medium">페이지를 찾을 수 없습니다</h1>
                <Link href={libraryHref.current} className="mt-3 inline-block text-accent underline">라이브러리로 돌아가기</Link>
              </div>
            </Route>
          </Switch>
        </main>
        <UpdateNotice />
        {setupError && (
          <div role="alert" className="border-b border-danger/30 bg-danger-soft px-4 py-2 text-[13px] text-danger">
            {setupError}{' '}
            <button className="ml-2 underline" onClick={() => void loadSetup()}>
              다시 시도
            </button>
          </div>
        )}
      </div>
      {settingsOpen && <SettingsDialog providerFocus={providerFocus} onClose={closeSettings} />}
      {setupOpen && <OnboardingDialog onDone={() => setSetupOpen(false)} />}
    </>
  );
  return <GlassProvider pathname={location}>{content}</GlassProvider>;
}
