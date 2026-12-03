import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { reducedMotion } from './motion';

interface Toast {
  id: number;
  message: string;
  tone: 'info' | 'error';
  link?: { label: string; href: string };
  closing: boolean;
}

type ShowToast = (message: string, opts?: { tone?: 'info' | 'error'; link?: { label: string; href: string } }) => void;

const ToastContext = createContext<ShowToast>(() => {});
const ToastTargetContext = createContext<(dialog: HTMLDialogElement) => () => void>(() => () => {});

// A native modal paints above ordinary z-index layers; keep toasts in its focus/accessibility tree.
export function useToastTarget() {
  return useContext(ToastTargetContext);
}

const EXIT_MS = 160;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [targets, setTargets] = useState<HTMLDialogElement[]>([]);
  const pushTarget = useCallback((dialog: HTMLDialogElement) => {
    setTargets((previous) => [...previous, dialog]);
    return () => setTargets((previous) => previous.filter((target) => target !== dialog));
  }, []);
  const show = useCallback<ShowToast>((message, opts) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, message, tone: opts?.tone ?? 'info', link: opts?.link, closing: false }]);
    setTimeout(() => {
      setToasts((t) => t.map((x) => (x.id === id ? { ...x, closing: true } : x)));
      setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), reducedMotion() ? 0 : EXIT_MS);
    }, opts?.link ? 9000 : 4000);
  }, []);
  const target = targets[targets.length - 1] ?? document.body;
  return (
    <ToastContext.Provider value={show}>
      <ToastTargetContext.Provider value={pushTarget}>
        {children}
        {createPortal(
          <div className="pointer-events-none fixed inset-x-3 bottom-5 z-[100] flex flex-col items-center gap-2">
            {toasts.map((t) => (
              <div
                key={t.id}
                role={t.tone === 'error' ? 'alert' : 'status'}
                data-closing={t.closing || undefined}
                className={`pr-toast pointer-events-auto max-w-full rounded-lg px-4 py-2 text-[13px] [overflow-wrap:anywhere] shadow-pop sm:max-w-[560px] ${
                  t.tone === 'error' ? 'border border-danger/40 bg-raised text-fg' : 'bg-inverse text-inverse-fg'
                }`}
              >
                {t.message}
                {t.link && <a className="ml-3 font-semibold underline" href={t.link.href}>{t.link.label}</a>}
              </div>
            ))}
          </div>,
          target,
        )}
      </ToastTargetContext.Provider>
    </ToastContext.Provider>
  );
}

export function useToast(): ShowToast {
  return useContext(ToastContext);
}

/** Copy text to the clipboard and confirm with a toast. */
export function useCopy(): (text: string) => void {
  const toast = useToast();
  return useCallback(
    (text: string) =>
      void navigator.clipboard.writeText(text).then(
        () => toast('복사했습니다'),
        () => toast('복사하지 못했습니다', { tone: 'error' }),
      ),
    [toast],
  );
}
