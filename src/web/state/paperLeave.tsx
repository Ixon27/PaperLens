import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Dialog, btnCls, dangerBtnCls, primaryBtnCls } from '../components/Dialog';
import { useToast } from '../components/Toast';
import type { PaperEdits } from './paperEdits';

export const PaperEditsContext = createContext<PaperEdits | null>(null);

export function usePaperEdits() {
  const edits = useContext(PaperEditsContext);
  if (!edits) throw new Error('Paper edits require a paper workspace');
  return edits;
}

interface LeaveGuard {
  register(edits: PaperEdits): () => void;
  hasWork(): boolean;
  request(): boolean | Promise<boolean>;
}
const LeaveContext = createContext<LeaveGuard | null>(null);

export function usePaperLeave() {
  const guard = useContext(LeaveContext);
  if (!guard) throw new Error('Missing paper leave guard');
  return guard;
}

type Attempt = { edits: PaperEdits; resolve(allowed: boolean): void };
type Action = 'save' | 'discard';
type Prompt = { count: number; action?: Action; error?: string };
type ReloadEvent = Event & { navigationType: string };

export function PaperLeaveProvider({ children }: { children: ReactNode }) {
  const activeEdits = useRef<PaperEdits | null>(null);
  const pending = useRef<Attempt | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const toast = useToast();
  const errorRef = useRef<HTMLParagraphElement>(null);

  function finish(attempt: Attempt, allowed: boolean) {
    pending.current = null;
    setPrompt(null);
    attempt.resolve(allowed);
  }

  const [guard] = useState<LeaveGuard>(() => ({
    register(edits) {
      activeEdits.current = edits;
      return () => { if (activeEdits.current === edits) activeEdits.current = null; };
    },
    hasWork: () => pending.current !== null || !!activeEdits.current?.hasWork,
    request() {
      if (pending.current) return false;
      const edits = activeEdits.current;
      if (!edits?.hasWork) return true;
      const { promise, resolve } = Promise.withResolvers<boolean>();
      const attempt = { edits, resolve };
      pending.current = attempt;
      if (edits.noteCount) setPrompt({ count: edits.noteCount });
      else void edits.flushLayout()!.then(() => {
        // An edit may have started while the layout was being saved without a modal.
        if (edits.noteCount) setPrompt({ count: edits.noteCount });
        else finish(attempt, true);
      }, (error: unknown) => {
        toast(`마인드맵 배치를 저장하지 못했습니다. 다시 나가기를 시도하세요. ${(error as Error).message}`, { tone: 'error' });
        finish(attempt, false);
      });
      return promise;
    },
  }));

  useLayoutEffect(() => {
    if (prompt?.error) errorRef.current?.focus({ preventScroll: true });
  }, [prompt]);

  useLayoutEffect(() => {
    const desktop = window.paperReaderDesktop;
    if (desktop) window.__paperLensLeave = {
      hasDirtyNotes: () => !!activeEdits.current?.noteCount,
      async confirm() {
        const allowed = await guard.request();
        // Keep the reader unchanged while the main process drains final writes.
        if (allowed) document.getElementById('root')!.inert = true;
        return allowed;
      },
    };

    // Browser-controlled window/tab closes cannot await asynchronous saves or show custom choices.
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!activeEdits.current?.noteCount) return;
      event.preventDefault();
      event.returnValue = '저장하지 않은 메모가 있습니다.';
    };
    const pageHide = () => { void activeEdits.current?.flushLayout()?.catch(() => {}); };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('pagehide', pageHide);

    // A cancellable browser reload (Chromium, including Electron) can use the full dialog.
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    let approvedReload = false;
    const onNavigate = (event: Event) => {
      if ((event as ReloadEvent).navigationType !== 'reload' || !event.cancelable || approvedReload || !guard.hasWork()) return;
      event.preventDefault();
      void Promise.resolve(guard.request()).then((allowed) => {
        if (!allowed) return;
        approvedReload = true;
        window.location.reload();
        approvedReload = false;
      });
    };
    navigation?.addEventListener('navigate', onNavigate);
    return () => {
      if (desktop) delete window.__paperLensLeave;
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('pagehide', pageHide);
      navigation?.removeEventListener('navigate', onNavigate);
    };
  }, [guard]);

  async function decide(action: Action) {
    const attempt = pending.current;
    if (!attempt || !prompt || prompt.action) return;
    const { edits } = attempt;
    setPrompt({ count: edits.noteCount || prompt.count, action });
    try {
      // A layout failure must not silently discard unrelated note drafts.
      await edits.flushLayout();
    } catch (error) {
      setPrompt({ count: edits.noteCount, error: `마인드맵 배치를 저장하지 못했습니다: ${(error as Error).message}` });
      return;
    }
    const failed = await edits.settleNotes(action);
    if (failed) {
      setPrompt({ count: edits.noteCount, error: `메모 ${failed}개의 변경 사항을 저장하지 못했습니다. 저장하지 못한 변경 사항이 남아 있습니다.` });
      return;
    }
    finish(attempt, true);
  }

  return <LeaveContext.Provider value={guard}>
    {children}
    {prompt && <Dialog
      title="저장하지 않은 메모가 있습니다"
      canClose={() => !prompt.action}
      onClose={() => { if (pending.current) finish(pending.current, false); }}
      footer={(close) => <>
        <button type="button" className={btnCls} data-dialog-autofocus disabled={!!prompt.action} onClick={close}>계속 편집</button>
        <button type="button" className={dangerBtnCls} disabled={!!prompt.action} onClick={() => void decide('discard')}>변경 사항 버리고 나가기</button>
        <button type="button" className={primaryBtnCls} disabled={!!prompt.action} onClick={() => void decide('save')}>저장하고 나가기</button>
      </>}
    >
      <p className="text-[13px] text-fg">이 논문에서 변경한 메모 {prompt.count}개를 저장한 뒤 나갈까요?</p>
      {prompt.action && <p role="status" className="mt-2 text-[13px] text-fg-muted">{prompt.action === 'save' ? '변경 사항 저장 중…' : '나갈 준비 중…'}</p>}
      {prompt.error && <p ref={errorRef} tabIndex={-1} role="alert" className="mt-2 text-[13px] text-danger">{prompt.error}</p>}
    </Dialog>}
  </LeaveContext.Provider>;
}
