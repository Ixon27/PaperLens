import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachGlass, type GlassAddon } from '../src/desktop/libraryGlass';
import { IPC, isGlassPath, type GlassBridge, type GlassFrames } from '../src/desktop/protocol';
import { observeGlassRegions } from '../src/web/state/glass';

const theme = vi.hoisted(() => ({
  shouldUseDarkColors: false,
  prefersReducedTransparency: false,
  shouldUseHighContrastColors: false,
  inForcedColorsMode: false,
}));
vi.mock('electron', () => ({ nativeTheme: theme }));

const pathname = '/paper/paper-id';
const navRect = { x: -10, y: 4, width: 30, height: 24, radius: 18 };
const controlsRect = { x: 60, y: 4, width: 65, height: 20, radius: 10 };
const frames = { navigation: navRect, controls: controlsRect };

describe('native glass window', () => {
  function setup() {
    const handle = Buffer.alloc(8);
    const contents = Object.assign(new EventEmitter(), { getZoomFactor: () => 2, send: vi.fn() });
    const window = Object.assign(new EventEmitter(), {
      webContents: contents,
      getNativeWindowHandle: () => handle,
      getContentSize: () => [200, 100],
      isVisible: vi.fn(() => true),
      isMinimized: () => false,
      isFullScreen: () => false,
    });
    const addon = {
      isSupported: () => true,
      setBackdrop: vi.fn(() => true),
      setShapes: vi.fn<GlassAddon['setShapes']>((_handle, nav, controls) => !!(nav || controls)),
    };
    const glass = attachGlass(window as unknown as BrowserWindow, addon)!;
    return { glass, contents, window, addon, handle };
  }

  it('limits geometry to the library and a single paper identifier', () => {
    expect(['/', pathname, '/paper', '/paper/', `${pathname}/`, `${pathname}/more`, '/papers/paper-id', '/api/paper/paper-id']
      .filter(isGlassPath)).toEqual(['/', pathname]);
  });

  it('clips zoomed geometry into the original navigation/controls slots and reports AppKit’s result', () => {
    const { glass, addon, handle } = setup();
    expect(glass.update(frames)).toBe(true);
    expect(addon.setShapes).toHaveBeenLastCalledWith(handle, [0, 8, 40, 48, 20], [120, 8, 80, 40, 20]);
    expect(glass.update({ navigation: null, controls: controlsRect })).toBe(true);
    expect(addon.setShapes).toHaveBeenLastCalledWith(handle, null, [120, 8, 80, 40, 20]);
    addon.setShapes.mockReturnValueOnce(false);
    expect(glass.update(frames)).toBe(false);
  });

  it.each(['prefersReducedTransparency', 'shouldUseHighContrastColors', 'inForcedColorsMode'] as const)(
    'clears both shapes and rejects new frames while %s is active', key => {
      const { glass, contents, addon, handle } = setup();
      expect(glass.update(frames)).toBe(true);
      try {
        theme[key] = true;
        glass.refreshAppearance();
        expect(addon.setShapes).toHaveBeenLastCalledWith(handle, null, null);
        expect(glass.update(frames)).toBe(false);
      } finally {
        theme[key] = false;
      }
      contents.send.mockClear();
      glass.refreshAppearance();
      expect(contents.send).toHaveBeenCalledWith(IPC.glassInvalidated);
      expect(glass.update(frames)).toBe(true);
    },
  );

  it('clears installed shapes when hidden or entering HTML fullscreen', () => {
    const { glass, addon, handle, window, contents } = setup();
    expect(glass.update(frames)).toBe(true);
    window.isVisible.mockReturnValue(false);
    window.emit('hide');
    expect(addon.setShapes).toHaveBeenLastCalledWith(handle, null, null);
    expect(glass.update(frames)).toBe(false);
    window.isVisible.mockReturnValue(true);
    window.emit('show');
    expect(glass.update(frames)).toBe(true);
    contents.emit('enter-html-full-screen');
    expect(addon.setShapes).toHaveBeenLastCalledWith(handle, null, null);
    expect(glass.update(frames)).toBe(false);
    contents.emit('leave-html-full-screen');
    expect(glass.update(frames)).toBe(true);
  });
});

describe('renderer glass owner', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function setup() {
    const root = { dataset: {} as DOMStringMap, parentElement: null };
    const document = Object.assign(new EventTarget(), { documentElement: root, hidden: false, fullscreenElement: null });
    const window = Object.assign(new EventTarget(), { location: { pathname }, devicePixelRatio: 1 });
    const preference = Object.assign(new EventTarget(), { matches: true });
    const resolution = new EventTarget();
    const element = (rect: typeof navRect) => ({
      parentElement: root,
      checkVisibility: vi.fn(() => true),
      getBoundingClientRect: vi.fn(() => rect),
    });
    const nav = element(navRect);
    const controls = element(controlsRect);
    const regions = { navigation: nav as unknown as HTMLElement, controls: controls as unknown as HTMLElement };
    let resize: () => void;
    class Resize {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    }
    class Layout {
      observe() {}
      disconnect() {}
    }
    const pending = new Map<number, () => void>();
    let frameId = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      pending.set(++frameId, cb);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => pending.delete(id));
    vi.stubGlobal('ResizeObserver', Resize);
    vi.stubGlobal('MutationObserver', Layout);
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('innerWidth', 1000);
    vi.stubGlobal('innerHeight', 800);
    vi.stubGlobal('matchMedia', (query: string) => query.startsWith('(resolution:') ? resolution : preference);
    vi.stubGlobal('getComputedStyle', (node: unknown) => ({ borderTopLeftRadius: `${node === nav ? navRect.radius : controlsRect.radius}px` }));
    const setFrames = vi.fn<GlassBridge['setFrames']>((_pathname, shape) => Promise.resolve(!!shape));
    const owner = observeGlassRegions({ setFrames, onInvalidated: () => () => {} }, pathname, regions);
    return {
      owner, nav, controls, window, document, root, preference, resolution, setFrames,
      resize: () => resize(),
      async paint() {
        const callbacks = Array.from(pending.values());
        pending.clear();
        for (const callback of callbacks) callback();
        await Promise.resolve();
      },
    };
  }

  it('clears on reduced effects, ignoring success from the superseded request until new shapes are installed', async () => {
    const { owner, root, preference, setFrames, paint } = setup();
    const oldRequest = Promise.withResolvers<boolean>();
    setFrames.mockReturnValueOnce(oldRequest.promise);
    await paint();
    preference.matches = false;
    preference.dispatchEvent(new Event('change'));
    expect(setFrames).toHaveBeenLastCalledWith(pathname, null);
    oldRequest.resolve(true);
    await Promise.resolve();
    expect(root.dataset.nativeGlass).toBeUndefined();
    preference.matches = true;
    preference.dispatchEvent(new Event('change'));
    await paint();
    expect(setFrames).toHaveBeenLastCalledWith(pathname, frames);
    expect(root.dataset.nativeGlass).toBe('true');
    owner.stop();
    expect(root.dataset.nativeGlass).toBeUndefined();
    expect(setFrames).toHaveBeenLastCalledWith(pathname, null);
  });

  it('clears only a hidden pane, never remeasures on document scroll, and resends for pixel-ratio changes', async () => {
    const { owner, nav, controls, window, document, resolution, setFrames, resize, paint } = setup();
    await paint();
    expect(setFrames).toHaveBeenLastCalledWith(pathname, frames);
    controls.getBoundingClientRect.mockClear();
    document.dispatchEvent(new Event('scroll'));
    await paint();
    expect(controls.getBoundingClientRect).not.toHaveBeenCalled();
    nav.checkVisibility.mockReturnValue(false);
    resize();
    await paint();
    const toolbarOnly: GlassFrames = { navigation: null, controls: controlsRect };
    expect(setFrames).toHaveBeenLastCalledWith(pathname, toolbarOnly);
    setFrames.mockClear();
    window.devicePixelRatio = 2;
    resolution.dispatchEvent(new Event('change'));
    await paint();
    expect(setFrames).toHaveBeenLastCalledWith(pathname, toolbarOnly);
    owner.stop();
  });
});
