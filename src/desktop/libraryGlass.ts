import { nativeTheme, type BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { IPC } from './protocol';
import type { GlassRect } from './protocol';

type NativeRect = [x: number, y: number, width: number, height: number, radius: number];
export interface GlassAddon {
  isSupported(): boolean;
  setBackdrop(handle: Buffer, dark: boolean): boolean;
  setShapes(handle: Buffer, navigation: NativeRect | null, controls: NativeRect | null): boolean;
}

export interface GlassWindow {
  update(frames: unknown): boolean;
  clear(): void;
  invalidate(): void;
  refreshAppearance(): void;
}

export function loadGlass(path: string, log: (message: string) => void): GlassAddon | null {
  if (process.platform !== 'darwin' || !existsSync(path)) return null;
  try {
    const addon = createRequire(import.meta.url)(path) as GlassAddon;
    return addon.isSupported() ? addon : null;
  } catch (error) {
    log(`Native glass unavailable: ${String(error)}`);
    return null;
  }
}

function clampRect(value: unknown, zoom: number, windowWidth: number, windowHeight: number): NativeRect | null {
  if (value === null) return null;
  if (typeof value !== 'object') throw new TypeError('Invalid glass bounds');
  const { x, y, width, height, radius } = value as GlassRect;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)
    || !Number.isFinite(radius) || width <= 0 || height <= 0 || radius < 0) {
    throw new TypeError('Invalid glass bounds');
  }

  const left = Math.max(0, x * zoom);
  const top = Math.max(0, y * zoom);
  const clippedWidth = Math.min(windowWidth, (x + width) * zoom) - left;
  const clippedHeight = Math.min(windowHeight, (y + height) * zoom) - top;
  if (clippedWidth <= 0 || clippedHeight <= 0) return null;
  return [left, top, clippedWidth, clippedHeight, Math.min(radius * zoom, clippedWidth / 2, clippedHeight / 2)];
}

export function attachGlass(browser: BrowserWindow, addon: GlassAddon): GlassWindow | null {
  if (!addon.setBackdrop(browser.getNativeWindowHandle(), nativeTheme.shouldUseDarkColors)) return null;
  const contents = browser.webContents;
  let htmlFullscreen = false;
  const clear = () => { addon.setShapes(browser.getNativeWindowHandle(), null, null); };
  const invalidate = () => {
    clear();
    contents.send(IPC.glassInvalidated);
  };
  browser.on('hide', invalidate);
  browser.on('show', invalidate);
  browser.on('minimize', invalidate);
  browser.on('restore', invalidate);
  browser.on('enter-full-screen', invalidate);
  browser.on('leave-full-screen', invalidate);
  contents.on('enter-html-full-screen', () => { htmlFullscreen = true; invalidate(); });
  contents.on('leave-html-full-screen', () => { htmlFullscreen = false; invalidate(); });
  return {
    clear,
    invalidate,
    update(frames) {
      if (frames === null || !browser.isVisible() || browser.isMinimized() || browser.isFullScreen() || htmlFullscreen
        || nativeTheme.prefersReducedTransparency || nativeTheme.shouldUseHighContrastColors || nativeTheme.inForcedColorsMode) {
        clear();
        return false;
      }
      if (typeof frames !== 'object') throw new TypeError('Invalid glass frames');
      const { navigation, controls } = frames as Record<string, unknown>;
      // Browser page zoom converts CSS pixels to AppKit points; Retina scale is not page zoom.
      const zoom = contents.getZoomFactor();
      const [width, height] = browser.getContentSize();
      return addon.setShapes(browser.getNativeWindowHandle(),
        clampRect(navigation, zoom, width, height), clampRect(controls, zoom, width, height));
    },
    refreshAppearance() {
      addon.setBackdrop(browser.getNativeWindowHandle(), nativeTheme.shouldUseDarkColors);
      invalidate();
    },
  };
}
