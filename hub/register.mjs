// Loads the app's TypeScript (src/core, src/services) in plain Node 24 without a build step.
// - Extensionless relative imports resolve to .ts / .tsx / index.ts, like Metro and Jest do.
// - Native-only modules (expo-*, react-native, the WtEngine module) resolve to hub shims.
import { existsSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const hubDir = dirname(fileURLToPath(import.meta.url));
const shimDir = join(hubDir, 'src', 'shims');
const engineModuleDir = resolvePath(hubDir, '..', 'modules', 'wt-engine');

const SHIMS = {
  'expo-crypto': 'expoCrypto.ts',
  'expo-secure-store': 'expoSecureStore.ts',
  'expo-sqlite': 'expoSqlite.ts',
  'expo-modules-core': 'expoModulesCore.ts',
  'react-native': 'reactNative.ts',
};

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function tsCandidate(base) {
  for (const ext of ['.ts', '.tsx']) {
    if (isFile(base + ext)) return base + ext;
  }
  for (const idx of ['index.ts', 'index.tsx']) {
    const p = join(base, idx);
    if (isFile(p)) return p;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(SHIMS, specifier)) {
      return { url: pathToFileURL(join(shimDir, SHIMS[specifier])).href, shortCircuit: true };
    }
    const parent = context.parentURL?.startsWith('file:') ? fileURLToPath(context.parentURL) : null;
    if (parent && (specifier.startsWith('./') || specifier.startsWith('../'))) {
      const base = resolvePath(dirname(parent), specifier);
      if (base === engineModuleDir || base === join(engineModuleDir, 'index')) {
        return { url: pathToFileURL(join(shimDir, 'wtEngineModule.ts')).href, shortCircuit: true };
      }
      if (!existsSync(base) || !isFile(base)) {
        const hit = tsCandidate(base);
        if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    // The repo's package.json has no "type"; all app TypeScript is ES modules.
    if (url.startsWith('file:') && url.endsWith('.ts') && !url.includes('/node_modules/')) {
      return nextLoad(url, { ...context, format: 'module-typescript' });
    }
    return nextLoad(url, context);
  },
});
