import { createContext, useCallback, useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { isGlassPath } from '../../desktop/protocol';
import type { GlassBridge, GlassFrames, GlassRect, GlassSlot } from '../../desktop/protocol';

type Regions = Record<GlassSlot, HTMLElement | null>;
type Register = (slot: GlassSlot, element: HTMLElement | null) => void;
interface GlassObserver {
  refreshRegions(): void;
  stop(): void;
}

const GlassRegions = createContext<Register | null>(null);

export function useGlassRegion(slot: GlassSlot) {
  const register = useContext(GlassRegions);
  return useCallback((element: HTMLElement | null) => { register?.(slot, element); }, [register, slot]);
}

function measure(element: HTMLElement | null): GlassRect | null {
  if (!element?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
  const { x, y, width, height } = element.getBoundingClientRect();
  if (width <= 0 || height <= 0 || x >= innerWidth || y >= innerHeight || x + width <= 0 || y + height <= 0) return null;
  const token = getComputedStyle(element).borderTopLeftRadius.split(' ', 1)[0];
  const radius = parseFloat(token) || 0;
  return { x, y, width, height, radius: token.endsWith('%') ? radius * Math.min(width, height) / 100 : radius };
}

function sameRect(a: GlassRect | null, b: GlassRect | null) {
  return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.radius === b.radius);
}

export function observeGlassRegions(glass: GlassBridge, pathname: string, regions: Regions): GlassObserver {
  const root = document.documentElement;
  const appearance = matchMedia('(prefers-reduced-transparency: no-preference) and (prefers-contrast: no-preference) and (forced-colors: none)');
  const resize = new ResizeObserver(schedule);
  const layout = new MutationObserver(schedule);
  let resolution: MediaQueryList | undefined;
  let frame = 0;
  let revision = 0;
  let lastFrames: GlassFrames | null | undefined;
  let lastPixelRatio = 0;
  let running = true;
  let pageHidden = false;
  let registrationsChanged = true;

  function canShow() {
    return appearance.matches && !pageHidden && !document.hidden && !document.fullscreenElement && window.location.pathname === pathname;
  }

  function send(frames: GlassFrames | null) {
    const pixelRatio = window.devicePixelRatio;
    if (frames === null ? lastFrames === null : (lastFrames && pixelRatio === lastPixelRatio
      && sameRect(lastFrames.navigation, frames.navigation) && sameRect(lastFrames.controls, frames.controls))) return;
    lastFrames = frames;
    lastPixelRatio = pixelRatio;
    const request = ++revision;
    if (!frames) delete root.dataset.nativeGlass;
    void glass.setFrames(pathname, frames).then(installed => {
      if (!running || request !== revision) return;
      if (frames && installed && canShow()) root.dataset.nativeGlass = 'true';
      else delete root.dataset.nativeGlass;
    }, () => {
      if (running && request === revision) delete root.dataset.nativeGlass;
    });
  }

  function update() {
    frame = 0;
    if (!canShow()) { send(null); return; }
    if (registrationsChanged) {
      registrationsChanged = false;
      resize.disconnect();
      layout.disconnect();
      const targets = new Set<Element>([root]);
      for (const region of [regions.navigation, regions.controls]) {
        for (let element: HTMLElement | null = region; element; element = element.parentElement) targets.add(element);
      }
      // A pane can move or hide without resizing. Observe only the registered boxes and their
      // layout ancestors, never the descendants that make up the PDF or analysis content.
      for (const element of targets) {
        resize.observe(element, { box: 'border-box' });
        layout.observe(element, {
          childList: true,
          attributeFilter: ['class', 'style', 'hidden', 'data-theme', 'data-panel', 'data-translation', 'data-full-panel'],
        });
      }
    }
    const navigation = measure(regions.navigation);
    const controls = measure(regions.controls);
    send(navigation || controls ? { navigation, controls } : null);
  }

  function schedule() {
    if (running && !frame) frame = requestAnimationFrame(update);
  }

  function syncAvailability() {
    if (canShow()) schedule();
    else {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      send(null);
    }
  }

  function onPageHide() {
    pageHidden = true;
    syncAvailability();
  }

  function onPageShow() {
    pageHidden = false;
    syncAvailability();
  }

  function watchResolution() {
    resolution?.removeEventListener('change', watchResolution);
    resolution = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    resolution.addEventListener('change', watchResolution);
    schedule();
  }

  const unsubscribe = glass.onInvalidated(() => {
    revision++;
    lastFrames = undefined;
    delete root.dataset.nativeGlass;
    syncAvailability();
  });
  window.addEventListener('resize', schedule);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('visibilitychange', syncAvailability);
  document.addEventListener('fullscreenchange', syncAvailability);
  appearance.addEventListener('change', syncAvailability);
  watchResolution();

  return {
    refreshRegions() {
      registrationsChanged = true;
      schedule();
    },
    stop() {
      running = false;
      if (frame) cancelAnimationFrame(frame);
      resize.disconnect();
      layout.disconnect();
      unsubscribe();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', syncAvailability);
      document.removeEventListener('fullscreenchange', syncAvailability);
      appearance.removeEventListener('change', syncAvailability);
      resolution?.removeEventListener('change', watchResolution);
      delete root.dataset.nativeGlass;
      void glass.setFrames(pathname, null).catch(() => {});
    },
  };
}

export function GlassProvider({ pathname, children }: { pathname: string; children: ReactNode }) {
  const regions = useRef<Regions>({ navigation: null, controls: null });
  const observer = useRef<GlassObserver | null>(null);
  const register = useCallback<Register>((slot, element) => {
    if (regions.current[slot] === element) return;
    regions.current[slot] = element;
    observer.current?.refreshRegions();
  }, []);

  useLayoutEffect(() => {
    const glass = window.paperReaderDesktop?.nativeGlass;
    if (!glass || !isGlassPath(pathname)) return;
    const owner = observeGlassRegions(glass, pathname, regions.current);
    observer.current = owner;
    return () => {
      observer.current = null;
      owner.stop();
    };
  }, [pathname]);

  return <GlassRegions.Provider value={register}>{children}</GlassRegions.Provider>;
}
