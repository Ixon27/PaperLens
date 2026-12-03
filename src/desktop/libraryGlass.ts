import { nativeTheme, type BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { IPC } from './protocol';
import type { LibraryGlassRect } from './protocol';

type NativeRect = [x: number, y: number, width: number, height: number, radius: number];
export interface LibraryGlassAddon {
  isSupported(): boolean;
  setBackdrop(handle: Buffer, dark: boolean): boolean;
  setShapes(handle: Buffer, sidebar: NativeRect | null, tools: NativeRect | null): boolean;
}

export interface LibraryGlassWindow {
  update(frames: unknown): boolean;
  clear(): void;
  refreshAppearance(): void;
}

export function loadLibraryGlass(path: string, log: (message: string) => void): LibraryGlassAddon | null {
  if (process.platform !== 'darwin' || !existsSync(path)) return null;
  try {
    const addon = createRequire(import.meta.url)(path) as LibraryGlassAddon;
    return addon.isSupported() ? addon : null;
  } catch (error) {
    log(`Native library glass unavailable: ${String(error)}`);
    return null;
  }
}

function clampRect(value: unknown, zoom: number, windowWidth: number, windowHeight: number): NativeRect | null {
  if (value === null) return null;
  if (typeof value !== 'object') throw new TypeError('Invalid library glass bounds');
  const { x, y, width, height, radius } = value as LibraryGlassRect;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)
    || !Number.isFinite(radius) || width <= 0 || height <= 0 || radius < 0) {
    throw new TypeError('Invalid library glass bounds');
  }

  const left = Math.max(0, x * zoom);
  const top = Math.max(0, y * zoom);
  const clippedWidth = Math.min(windowWidth, (x + width) * zoom) - left;
  const clippedHeight = Math.min(windowHeight, (y + height) * zoom) - top;
  if (clippedWidth <= 0 || clippedHeight <= 0) return null;
  return [left, top, clippedWidth, clippedHeight, Math.min(radius * zoom, clippedWidth / 2, clippedHeight / 2)];
}

export function attachLibraryGlass(browser: BrowserWindow, addon: LibraryGlassAddon): LibraryGlassWindow | null {
  if (!addon.setBackdrop(browser.getNativeWindowHandle(), nativeTheme.shouldUseDarkColors)) return null;
  let enabled = !nativeTheme.prefersReducedTransparency && !nativeTheme.shouldUseHighContrastColors;
  const clear = () => { addon.setShapes(browser.getNativeWindowHandle(), null, null); };
  return {
    clear,
    update(frames) {
      if (frames === null || !enabled) {
        clear();
        return false;
      }
      if (typeof frames !== 'object') throw new TypeError('Invalid library glass frames');
      const { sidebar, tools } = frames as Record<string, unknown>;
      // Browser page zoom converts CSS pixels to AppKit points; Retina scale is not page zoom.
      const zoom = browser.webContents.getZoomFactor();
      const [width, height] = browser.getContentSize();
      return addon.setShapes(browser.getNativeWindowHandle(),
        clampRect(sidebar, zoom, width, height), clampRect(tools, zoom, width, height));
    },
    refreshAppearance() {
      addon.setBackdrop(browser.getNativeWindowHandle(), nativeTheme.shouldUseDarkColors);
      const next = !nativeTheme.prefersReducedTransparency && !nativeTheme.shouldUseHighContrastColors;
      if (enabled === next) return;
      enabled = next;
      if (!enabled) clear();
      browser.webContents.send(IPC.libraryGlassInvalidated);
    },
  };
}
