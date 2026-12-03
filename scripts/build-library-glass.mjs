import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../src/desktop/library-glass.mm', import.meta.url));
const defaultOutput = fileURLToPath(new URL('../build-desktop/library-glass.node', import.meta.url));

export function buildLibraryGlass(output = defaultOutput) {
  const arch = { arm64: 'arm64', x64: 'x86_64' }[process.arch];
  if (process.platform !== 'darwin' || !arch) throw new Error('Build library-glass on the target macOS architecture.');

  // Node-API is ABI-stable; Node's installed headers suffice for Electron.
  const headers = process.env.NODE_INCLUDE_DIR ?? join(dirname(realpathSync(process.execPath)), '..', 'include', 'node');
  if (!existsSync(join(headers, 'node_api.h'))) throw new Error('Set NODE_INCLUDE_DIR to the directory containing node_api.h.');
  mkdirSync(dirname(output), { recursive: true });
  execFileSync('xcrun', [
    '--sdk', 'macosx', 'clang++', '-std=c++17', '-O2', '-fobjc-arc', '-mmacosx-version-min=13.0',
    '-arch', arch, '-bundle', '-undefined', 'dynamic_lookup', '-DNAPI_VERSION=8', '-I', headers,
    source, '-framework', 'AppKit', '-framework', 'QuartzCore', '-o', output,
  ], { stdio: 'inherit' });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) buildLibraryGlass(process.argv[2]);
