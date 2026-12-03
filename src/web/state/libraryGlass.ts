import { useLayoutEffect } from 'react';
import type { LibraryGlassFrames, LibraryGlassRect } from '../../desktop/protocol';

function measure(element: HTMLElement | null): LibraryGlassRect | null {
  if (!element?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
  const { x, y, width, height } = element.getBoundingClientRect();
  if (width <= 0 || height <= 0 || x >= innerWidth || y >= innerHeight || x + width <= 0 || y + height <= 0) return null;
  const token = getComputedStyle(element).borderTopLeftRadius.split(' ', 1)[0];
  const radius = parseFloat(token) || 0;
  return { x, y, width, height, radius: token.endsWith('%') ? radius * Math.min(width, height) / 100 : radius };
}

function sameRect(a: LibraryGlassRect | null | undefined, b: LibraryGlassRect | null) {
  return a === b || (a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.radius === b.radius);
}

export function useLibraryGlass(libraryActive: boolean) {
  useLayoutEffect(() => {
    const glass = window.paperReaderDesktop?.libraryGlass;
    if (!libraryActive || !glass) return;
    const { setFrames, onInvalidated } = glass;

    const root = document.documentElement;
    let sidebar: HTMLElement | null = null;
    let tools: HTMLElement | null = null;
    let scheduled = 0;
    let revision = 0;
    let lastFrames: LibraryGlassFrames | null | undefined;
    let lastPixelRatio = 0;
    let running = true;
    let suspended = false;

    function send(frames: LibraryGlassFrames | null) {
      const pixelRatio = window.devicePixelRatio;
      if (frames === null ? lastFrames === null : (
        pixelRatio === lastPixelRatio && sameRect(lastFrames?.sidebar, frames.sidebar) && sameRect(lastFrames?.tools, frames.tools)
      )) return;
      lastFrames = frames;
      lastPixelRatio = pixelRatio;
      const request = ++revision;
      if (!frames) delete root.dataset.nativeGlass;
      void setFrames(frames).then(installed => {
        if (!running || request !== revision) return;
        if (installed) root.dataset.nativeGlass = 'true';
        else delete root.dataset.nativeGlass;
      }, () => {
        if (running && request === revision) delete root.dataset.nativeGlass;
      });
    }

    function update() {
      scheduled = 0;
      if (suspended || document.hidden || document.fullscreenElement) {
        send(null);
        return;
      }
      const nextSidebar = document.querySelector<HTMLElement>('.library-sidebar');
      const nextTools = document.querySelector<HTMLElement>('.library-glass-tools');
      if (sidebar !== nextSidebar) {
        if (sidebar) resize.unobserve(sidebar);
        sidebar = nextSidebar;
        if (sidebar) resize.observe(sidebar, { box: 'border-box' });
      }
      if (tools !== nextTools) {
        if (tools) resize.unobserve(tools);
        tools = nextTools;
        if (tools) resize.observe(tools, { box: 'border-box' });
      }
      const sidebarRect = measure(sidebar);
      const toolsRect = measure(tools);
      send(sidebarRect || toolsRect ? { sidebar: sidebarRect, tools: toolsRect } : null);
    }

    function schedule() {
      if (running && !scheduled) scheduled = requestAnimationFrame(update);
    }

    function onScroll(event: Event) {
      const target = event.target;
      if (target instanceof Node && (target.contains(sidebar) || target.contains(tools))) schedule();
    }

    function syncVisibility() {
      if (suspended || document.hidden || document.fullscreenElement) send(null);
      else schedule();
    }

    function onPageHide() {
      suspended = true;
      syncVisibility();
    }

    function onPageShow() {
      suspended = false;
      syncVisibility();
    }

    const resize = new ResizeObserver(schedule);
    resize.observe(root);
    const mutations = new MutationObserver(schedule);
    // Route content can mount lazily or swap the measured elements without resizing the document.
    mutations.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
    const unsubscribe = onInvalidated(() => {
      revision++;
      lastFrames = undefined;
      delete root.dataset.nativeGlass;
      syncVisibility();
    });
    window.addEventListener('resize', schedule);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', syncVisibility);
    document.addEventListener('fullscreenchange', syncVisibility);
    document.addEventListener('scroll', onScroll, true);
    document.addEventListener('transitionend', schedule);
    schedule();

    return () => {
      running = false;
      if (scheduled) cancelAnimationFrame(scheduled);
      mutations.disconnect();
      resize.disconnect();
      unsubscribe();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', syncVisibility);
      document.removeEventListener('fullscreenchange', syncVisibility);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('transitionend', schedule);
      delete root.dataset.nativeGlass;
      if (lastFrames) void setFrames(null).catch(() => {});
    };
  }, [libraryActive]);
}
