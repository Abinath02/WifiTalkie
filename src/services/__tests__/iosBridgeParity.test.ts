// Compares the three sides of the native bridge as text, so a gap shows without an iOS build: every
// function the JS facade declares must exist, with the same kind (sync or
// async), in the Kotlin module and in the Swift one.
import * as fs from 'node:fs';
import * as path from 'node:path';

declare const __dirname: string;

const MODULE_DIR = path.join(__dirname, '..', '..', '..', 'modules', 'wt-engine');

/**
 * Functions iOS has no counterpart for: Android's Wi-Fi lock and battery settings, and two checks
 * that need a debug build, while the only iPhone build is a release one (docs/IOS.md). The crypto
 * cases of the second run with CryptoKit on the GitHub Mac instead.
 */
const ANDROID_ONLY = [
  'getPowerSaver',
  'setPowerSaver',
  'openBatterySettings',
  'devResourceSnapshot',
  'devRunCryptoCases',
];

type Kind = 'sync' | 'async';

function read(file: string): string {
  return new TextDecoder()
    .decode(fs.readFileSync(path.join(MODULE_DIR, file)))
    .replace(/\r\n/g, '\n');
}

function facade(): Map<string, Kind> {
  const source = read('src/WtEngineModule.ts');
  const start = source.indexOf('declare class');
  const body = source.slice(start, source.indexOf('\n}', start) + 1);
  const out = new Map<string, Kind>();
  // A method starts at two spaces; its declaration may span lines up to the ";" before the next.
  for (const m of body.matchAll(/^ {2}(\w+)\(([\s\S]*?);\n(?= {2}[^\s}]|$)/gm)) {
    out.set(m[1]!, /\): Promise</.test(m[0]) ? 'async' : 'sync');
  }
  return out;
}

function native(file: string): Map<string, Kind> {
  const out = new Map<string, Kind>();
  for (const m of read(file).matchAll(/^\s*(Async)?Function\("(\w+)"\)/gm)) {
    expect(out.has(m[2]!)).toBe(false);
    out.set(m[2]!, m[1] ? 'async' : 'sync');
  }
  return out;
}

const sorted = (m: Map<string, Kind>) => [...m].sort(([a], [b]) => a.localeCompare(b));

describe('native bridge', () => {
  const js = facade();
  const kotlin = native('android/src/main/java/com/abinath/wifitalkie/wtengine/WtEngineModule.kt');
  const swift = native('ios/WtEngine/WtEngineModule.swift');

  it('is parsed completely', () => {
    expect(js.size).toBeGreaterThan(60);
    expect(js.get('ping')).toBe('sync');
    expect(js.get('blackboxDelete')).toBe('async');
    expect(js.get('mapInit')).toBe('sync');
  });

  it('has every function on Android', () => {
    expect(sorted(kotlin)).toEqual(sorted(js));
  });

  it('has every function on iOS, except the ones listed', () => {
    const missing = [...js.keys()].filter((n) => !swift.has(n));
    expect(missing.sort()).toEqual([...ANDROID_ONLY].sort());
    for (const [name, kind] of swift) {
      expect([name, kind]).toEqual([name, js.get(name)]);
    }
  });

  it('is wired in on both platforms', () => {
    const config = JSON.parse(read('expo-module.config.json')) as {
      platforms: string[];
      apple: { modules: string[] };
    };
    expect(config.platforms).toEqual(['android', 'apple']);
    expect(config.apple.modules).toEqual(['WtEngineModule']);
  });

  it('never throws in JS when a function is missing on iOS', async () => {
    const iosModule: Record<string, unknown> = { addListener: () => ({ remove() {} }) };
    for (const [name, kind] of swift) {
      iosModule[name] = () => (kind === 'async' ? Promise.resolve({ ok: true }) : null);
    }
    // A password check may only succeed with a real key.
    iosModule.derivePasswordKey = () => Promise.resolve('00'.repeat(32));
    jest.doMock('../../../modules/wt-engine', () => ({ __esModule: true, default: iosModule }));
    let engine: Record<string, unknown> = {};
    jest.isolateModules(() => {
      engine = jest.requireActual('../engine');
    });
    const calls: [string, (...args: unknown[]) => unknown][] = [];
    for (const [name, value] of Object.entries(engine)) {
      if (typeof value === 'function') calls.push([name, value as () => unknown]);
      else if (typeof value === 'object' && value !== null) {
        for (const [inner, fn] of Object.entries(value)) {
          if (typeof fn === 'function') calls.push([`${name}.${inner}`, fn as () => unknown]);
        }
      }
    }
    expect(calls.length).toBeGreaterThan(60);
    const failed: string[] = [];
    for (const [name, fn] of calls) {
      try {
        await fn({}, 0, '');
      } catch (err) {
        failed.push(`${name}: ${String(err)}`);
      }
    }
    expect(failed).toEqual([]);
  });
});
