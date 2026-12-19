// Nobody can build the iOS module on this machine, so this compares the three sides of the native
// bridge as text: every function the JS facade declares must exist, with the same kind (sync or
// async), in the Kotlin module and in the Swift one. What iOS still lacks is listed below and the
// list must shrink to nothing.
import * as fs from 'node:fs';
import * as path from 'node:path';

declare const __dirname: string;

const MODULE_DIR = path.join(__dirname, '..', '..', '..', 'modules', 'wt-engine');

/** Functions whose iOS slice has not landed yet (ADR-055). */
const LATER_ON_IOS = [
  // ios-audio
  'getPttFeedbackOptions',
  'setPttFeedbackOptions',
  'getVoiceOptions',
  'setVoiceOptions',
  'getPowerSaver',
  'setPowerSaver',
  // ios-features
  'startConsole',
  'stopConsole',
  'getConsoleInfo',
  'consoleRespond',
  'consoleNotify',
  'setConsoleNames',
  'getWifiInfo',
  'blobStat',
  'blobRead',
  'blobBegin',
  'blobWrite',
  'blobFinish',
  'blobImportImage',
  'blobImportFile',
  'blobShare',
  'getBlackboxEnabled',
  'setBlackboxEnabled',
  'blackboxList',
  'blackboxPlay',
  'blackboxStop',
  'blackboxPlaybackState',
  'blackboxDelete',
  'mapInit',
  'isLocationEnabled',
  'getMapPrefs',
  'setMapPrefs',
  'mapImportFile',
  'mapListFiles',
  'mapDeleteFile',
  'getManDownEnabled',
  'setManDownEnabled',
  'safetyImOk',
  'postSosAlarm',
  'cancelSosAlarm',
  'postMessageNotification',
  'cancelMessageNotifications',
  'devResourceSnapshot',
  'openBatterySettings',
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

  it('has every function on iOS, except the ones listed as later', () => {
    const missing = [...js.keys()].filter((n) => !swift.has(n));
    expect(missing.sort()).toEqual([...LATER_ON_IOS].sort());
    for (const [name, kind] of swift) {
      expect([name, kind]).toEqual([name, js.get(name)]);
    }
  });

  it('keeps iOS unwired until the last slice', () => {
    const config = JSON.parse(read('expo-module.config.json')) as { platforms: string[] };
    expect(config.platforms.includes('ios')).toBe(LATER_ON_IOS.length === 0);
  });
});
