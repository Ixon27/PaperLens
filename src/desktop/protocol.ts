export interface DesktopInfo {
  version: string;
  dataDir: string;
  filesDir: string;
  logDir: string;
}

/** Top-left coordinates and a uniform corner radius in renderer CSS pixels. */
export interface GlassRect {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
}

export type GlassSlot = 'navigation' | 'controls';
export type GlassFrames = Record<GlassSlot, GlassRect | null>;

export interface GlassBridge {
  /** True only when AppKit reports that at least one native shape is installed. */
  setFrames(pathname: string, frames: GlassFrames | null): Promise<boolean>;
  onInvalidated(handler: () => void): () => void;
}

export function isGlassPath(pathname: string): boolean {
  return pathname === '/' || /^\/paper\/[^/]+$/.test(pathname);
}

export const GLASS_PRELOAD_FLAG = '--paper-reader-native-glass';

export const IPC = {
  chooseDirectory: 'paper-reader:choose-directory',
  getInfo: 'paper-reader:get-info',
  getTheme: 'paper-reader:get-theme',
  glassFrames: 'paper-reader:glass-frames',
  glassInvalidated: 'paper-reader:glass-invalidated',
  openSettings: 'paper-reader:open-settings',
  reveal: 'paper-reader:reveal',
  setTheme: 'paper-reader:set-theme',
} as const;

export const SECRET_NAMES = ['google'] as const;
export type SecretName = typeof SECRET_NAMES[number];

/** What the backend may ask the Electron main process to do; main owns the OS keychain and browser. */
export type BridgeOp =
  | { op: 'loadSecret'; name: SecretName }
  | { op: 'saveSecret'; name: SecretName; value: string }
  | { op: 'clearSecret'; name: SecretName }
  | { op: 'openExternal'; url: string };
export type BridgeRequest = { type: 'bridge'; id: number } & BridgeOp;
export type BridgeResult = { type: 'bridgeResult'; id: number; ok: boolean; value?: string | null; error?: string };

export type ParentMessage = { type: 'shutdown' } | { type: 'start'; token: string } | BridgeResult;
export type BackendMessage = { type: 'ready'; port: number } | { type: 'fatal'; message: string } | BridgeRequest;

const isSecretName = (v: unknown): v is SecretName => typeof v === 'string' && (SECRET_NAMES as readonly string[]).includes(v);
const isBridgeId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

export type ParsedBridgeRequest = { ok: true; request: BridgeRequest } | { ok: false; id: number | null; error: string };

/** Validates an untrusted `bridge` message; `id` is kept when present so the caller can still answer. */
export function parseBridgeRequest(message: unknown): ParsedBridgeRequest {
  const m = (typeof message === 'object' && message !== null ? message : {}) as Record<string, unknown>;
  const id = isBridgeId(m.id) ? m.id : null;
  if (m.type !== 'bridge' || id === null) return { ok: false, id, error: '잘못된 데스크톱 요청입니다' };
  switch (m.op) {
    case 'loadSecret':
    case 'clearSecret':
      if (isSecretName(m.name)) return { ok: true, request: { type: 'bridge', id, op: m.op, name: m.name } };
      break;
    case 'saveSecret':
      if (isSecretName(m.name) && typeof m.value === 'string') return { ok: true, request: { type: 'bridge', id, op: 'saveSecret', name: m.name, value: m.value } };
      break;
    case 'openExternal':
      if (typeof m.url === 'string') return { ok: true, request: { type: 'bridge', id, op: 'openExternal', url: m.url } };
      break;
    default:
      return { ok: false, id, error: '알 수 없는 데스크톱 요청입니다' };
  }
  return { ok: false, id, error: '잘못된 데스크톱 요청입니다' };
}
