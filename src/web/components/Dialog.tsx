import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { reducedMotion } from './motion';
import { useToastTarget } from './Toast';

const EXIT_MS = 150;

/**
 * Modal shell. Esc, a backdrop press and ✕ play the exit animation, then call `onClose`.
 * `footer` may be a function receiving that animated close (for 취소-style buttons).
 * `canClose` can stop a dismissal before the exit animation starts.
 */
export function Dialog({
  title,
  onClose,
  children,
  footer,
  width = 520,
  dismissible = true,
  canClose,
}: {
  title: string;
  onClose(): void;
  children: ReactNode;
  footer?: ReactNode | ((close: () => void) => ReactNode);
  width?: number;
  dismissible?: boolean;
  canClose?(): boolean;
}) {
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const attachToastTarget = useToastTarget();

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-dialog-autofocus]')?.focus({ preventScroll: true });
    const detachToastTarget = attachToastTarget(dialog);
    return () => {
      dialog.close();
      detachToastTarget();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [attachToastTarget]);

  const requestClose = useCallback(() => {
    if (!dismissible || closingRef.current || canClose?.() === false) return;
    closingRef.current = true;
    if (reducedMotion()) {
      onCloseRef.current();
      return;
    }
    setClosing(true);
    timer.current = setTimeout(() => onCloseRef.current(), EXIT_MS);
  }, [canClose, dismissible]);

  useEffect(() => () => clearTimeout(timer.current), []);

  const footerNode = typeof footer === 'function' ? footer(requestClose) : footer;
  return createPortal(
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none overflow-y-auto overscroll-contain bg-transparent p-0 text-fg backdrop:bg-transparent"
      onKeyDown={(event) => {
        if (event.key !== 'Tab' || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
          'button, a[href], input, select, textarea, summary, [tabindex], [contenteditable="true"]',
        )).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert]') && el.checkVisibility({ visibilityProperty: true }));
        const first = controls[0], last = controls.at(-1);
        if (!first || event.target === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        requestClose();
      }}
    >
      <div
        className="pr-scrim flex min-h-full items-start justify-center bg-scrim px-4 pt-[10dvh] pb-4 sm:px-6"
        data-closing={closing || undefined}
        onMouseDown={(event) => {
          if (event.target !== event.currentTarget) return;
          // The guard may move focus to a confirmation control during this event.
          // Don't let the backdrop's default mouse-down action steal it afterward.
          event.preventDefault();
          requestClose();
        }}
      >
        <div
          ref={(node) => { if (node) node.inert = closing; }}
          className="pr-dialog flex max-h-[82dvh] w-full flex-col rounded-2xl border border-line bg-raised shadow-pop"
          data-closing={closing || undefined}
          style={{ maxWidth: width }}
        >
          <div className="flex items-center gap-2 px-5 pt-4 pb-3">
            <h2 id={headingId} className="flex-1 text-[15px] font-semibold text-fg">{title}</h2>
            <button className={`${iconBtnCls} -mr-2`} onClick={requestClose} disabled={!dismissible || closing} aria-label="닫기">
              <X size={16} aria-hidden />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-5">{children}</div>
          {footerNode && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">{footerNode}</div>}
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

const BTN_CORE =
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition-[background-color,color,border-color,opacity,transform] duration-150 ease-out disabled:opacity-50 disabled:pointer-events-none';
const BTN_BASE = `${BTN_CORE} active:scale-[.97]`;

export const btnCls = `${BTN_BASE} h-7 rounded-lg border border-line bg-surface px-2.5 text-[12.5px] font-medium text-fg shadow-[0_1px_2px_#1828600d] hover:bg-raised`;
export const primaryBtnCls = `${BTN_BASE} h-7 rounded-lg border border-transparent bg-accent px-2.5 text-[12.5px] font-medium text-accent-fg hover:opacity-90`;
export const ghostBtnCls = `${BTN_BASE} h-7 rounded-lg px-2.5 text-[12.5px] text-fg-muted hover:bg-hover hover:text-fg`;
/** Destructive action in context (row remove, page delete): danger text on a quiet button. */
export const dangerBtnCls = `${BTN_BASE} h-7 rounded-lg border border-danger/25 bg-surface px-2.5 text-[12.5px] font-medium text-danger hover:bg-danger-soft`;
/** Final step of a confirmed deletion. */
export const solidDangerBtnCls = `${BTN_BASE} h-7 rounded-lg bg-danger px-3 text-[12.5px] text-[var(--pr-danger-fg)] font-medium hover:opacity-90`;
export const smallDangerBtnCls = `${BTN_BASE} h-[26px] rounded-[7px] border border-danger/25 bg-surface px-2 text-[12px] font-medium text-danger hover:bg-danger-soft`;
export const smallBtnCls = `${BTN_BASE} h-[26px] rounded-[7px] border border-line bg-surface px-2 text-[12px] text-fg hover:bg-raised`;
export const smallPrimaryBtnCls = `${BTN_BASE} h-6 rounded-[7px] bg-accent px-2 text-[11.5px] font-medium text-accent-fg hover:opacity-90`;
export const smallGhostBtnCls = `${BTN_BASE} h-[26px] rounded-[7px] px-2 text-[12px] text-fg-muted hover:bg-hover hover:text-fg`;
export const iconBtnCls = `${BTN_CORE} h-7 w-7 rounded-lg text-fg-muted hover:bg-hover hover:text-fg active:scale-90`;
export const smallIconBtnCls = `${BTN_CORE} h-[26px] w-[26px] shrink-0 rounded-[7px] text-fg-muted hover:bg-hover hover:text-fg active:scale-90`;

const CHIP = 'inline-flex items-center gap-1 h-7 whitespace-nowrap rounded-md border px-2.5 text-[12px] transition-colors duration-150';

/** Compact outlined toggle; pair with `aria-pressed`. */
export function chipCls(on: boolean): string {
  return on ? `${CHIP} border-line-strong bg-surface text-fg` : `${CHIP} border-transparent text-fg-muted hover:bg-hover hover:text-fg`;
}

/** Field recipe lives in controls.css (components layer), so a width or height utility beside it wins. */
export const inputCls = 'pr-input';

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="mb-3 block">
      <span className="mb-1 block text-[12.5px] font-medium text-fg">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[12px] leading-relaxed text-fg-muted">{hint}</span>}
    </label>
  );
}
