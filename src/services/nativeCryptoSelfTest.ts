import cryptoVectors from '../../spec/vectors/crypto.json';
import envelopeRandom from '../../spec/vectors/envelope_random.json';
import sessionVectors from '../../spec/vectors/session.json';
import {
  devRunNativeCryptoCases,
  type DevCryptoBenchmarks,
  type DevCryptoCaseResult,
  type DevCryptoEnvelopeCase,
  type DevCryptoMalformedSessionCase,
  type DevCryptoNegativeCase,
  type DevCryptoRecordCase,
} from './engine';

export interface NativeCryptoGroupSummary {
  group: string;
  passed: number;
  total: number;
  failures: string[];
}

export interface NativeCryptoSelfTestReport {
  allPassed: boolean;
  sdkInt: number;
  providers: string[];
  aesGcmProvider: string;
  hmacSha256Provider: string;
  groups: NativeCryptoGroupSummary[];
  totalPassed: number;
  totalCases: number;
  benchmarks?: DevCryptoBenchmarks;
  durationMs: number;
}

function summarize(group: string, results: DevCryptoCaseResult[]): NativeCryptoGroupSummary {
  let passed = 0;
  const failures: string[] = [];
  for (const r of results) {
    if (r.passed) {
      passed += 1;
    } else {
      failures.push(`${r.id}: ${r.reason ?? r.actualHex}`);
    }
  }
  return { group, passed, total: results.length, failures };
}

export async function runNativeCryptoSelfTest(): Promise<
  { ok: true; report: NativeCryptoSelfTestReport } | { ok: false; error: string }
> {
  const startMs = Date.now();
  const pa = cryptoVectors.packetAead;

  const cryptoEnvelopeCases: DevCryptoEnvelopeCase[] = [
    {
      id: 'crypto:voice',
      type: 'VOICE',
      roomKeyHex: pa.roomKeyHex,
      roomId: pa.roomId,
      keyEpoch: pa.keyEpoch,
      senderShortIdHex: pa.senderShortIdHex,
      sessionId: pa.sessionId,
      seq: pa.voice.seq,
      timestamp: pa.voice.timestamp,
      codec: pa.voice.codec,
      plaintextHex: pa.voice.plaintextHex,
      expectSubkeyHex: pa.voice.subkeyHex,
      expectNonceHex: pa.voice.nonceHex,
      expectWireHex: pa.voice.wireHex,
    },
    {
      id: 'crypto:floor',
      type: 'FLOOR',
      roomKeyHex: pa.roomKeyHex,
      roomId: pa.roomId,
      keyEpoch: pa.keyEpoch,
      senderShortIdHex: pa.senderShortIdHex,
      sessionId: pa.sessionId,
      action: pa.floor.action,
      priority: pa.floor.priority,
      floorSeq: pa.floor.floorSeq,
      seq: pa.floor.seq,
      expectSubkeyHex: pa.floor.subkeyHex,
      expectNonceHex: pa.floor.nonceHex,
      expectWireHex: pa.floor.wireHex,
    },
  ];

  const randomEnvelopeCases: DevCryptoEnvelopeCase[] = envelopeRandom.sealed.map((c) => ({
    id: `rand_sealed:${c.id}`,
    type: c.type === 'VOICE' ? 'VOICE' : 'FLOOR',
    roomKeyHex: c.roomKeyHex,
    roomId: c.roomId,
    keyEpoch: c.keyEpoch,
    senderShortIdHex: c.senderShortIdHex,
    sessionId: c.sessionId,
    seq: c.seq,
    ...(c.type === 'VOICE'
      ? { timestamp: c.timestamp, codec: c.codec, plaintextHex: c.plaintextHex }
      : { action: c.action, priority: c.priority, floorSeq: c.floorSeq }),
    expectSubkeyHex: c.subkeyHex,
    expectNonceHex: c.nonceHex,
    expectWireHex: c.wireHex,
  }));

  const negativeCases: DevCryptoNegativeCase[] = envelopeRandom.negative.map((c) => ({
    id: `rand_neg:${c.id}`,
    roomKeyHex: c.roomKeyHex,
    roomId: c.roomId,
    keyEpoch: c.keyEpoch,
    wireHex: c.wireHex,
    expectReason: c.expectReason,
  }));

  const sessionRecordCases: DevCryptoRecordCase[] = [
    {
      id: 'session:singleFragment',
      sendKeyHex: sessionVectors.handshake.kI2RHex,
      initialCounter: sessionVectors.records.singleFragment.counter,
      messageLen: sessionVectors.records.singleFragment.messageHex.length / 2,
      messageHex: sessionVectors.records.singleFragment.messageHex,
      frameCount: 1,
      expectFramesHex: [sessionVectors.records.singleFragment.frameHex],
    },
    {
      id: 'session:twoFragment',
      sendKeyHex: sessionVectors.handshake.kI2RHex,
      initialCounter: sessionVectors.records.twoFragment.frames[0].counter,
      messageLen: sessionVectors.records.twoFragment.messageHex.length / 2,
      messageHex: sessionVectors.records.twoFragment.messageHex,
      frameCount: sessionVectors.records.twoFragment.frames.length,
      expectFramesHex: sessionVectors.records.twoFragment.frames.map((f) => f.frameHex),
    },
  ];

  const randomRecordCases: DevCryptoRecordCase[] = envelopeRandom.records.map((c) => ({
    id: `rand_rec:${c.id}`,
    sendKeyHex: c.sendKeyHex,
    initialCounter: c.initialCounter,
    messageLen: c.messageLen,
    ...('messageHex' in c && typeof c.messageHex === 'string'
      ? { messageHex: c.messageHex }
      : { messageSeed: c.messageSeed, messageSha256Hex: c.messageSha256Hex }),
    frameCount: c.frameCount,
    ...('framesHex' in c && Array.isArray(c.framesHex)
      ? { expectFramesHex: c.framesHex }
      : { expectFramesSha256Hex: c.framesSha256Hex }),
  }));

  const malformedSessionFrames: DevCryptoMalformedSessionCase[] = sessionVectors.malformed.map(
    (m) => ({
      id: `session_mal:${m.name}`,
      frameHex: m.frameHex,
      expectReason: m.expectReason,
    })
  );

  const res = await devRunNativeCryptoCases({
    envelopeCases: [...cryptoEnvelopeCases, ...randomEnvelopeCases],
    negativeCases,
    recordCases: [...sessionRecordCases, ...randomRecordCases],
    malformedSessionFrames,
    runBenchmarks: true,
  });

  if (!res.ok) {
    return res;
  }

  const resp = res.response;
  const groups: NativeCryptoGroupSummary[] = [
    summarize(
      'crypto.json (packetAead)',
      resp.envelopeResults.filter((r) => r.id.startsWith('crypto:'))
    ),
    summarize(
      'session.json (records)',
      resp.recordResults.filter((r) => r.id.startsWith('session:'))
    ),
    summarize('session.json (malformed)', resp.malformedResults),
    summarize(
      'envelope_random.json (sealed)',
      resp.envelopeResults.filter((r) => r.id.startsWith('rand_sealed:'))
    ),
    summarize('envelope_random.json (negative)', resp.negativeResults),
    summarize(
      'envelope_random.json (records)',
      resp.recordResults.filter((r) => r.id.startsWith('rand_rec:'))
    ),
  ];

  const totalPassed = groups.reduce((acc, g) => acc + g.passed, 0);
  const totalCases = groups.reduce((acc, g) => acc + g.total, 0);
  const report: NativeCryptoSelfTestReport = {
    allPassed: totalPassed === totalCases,
    sdkInt: resp.sdkInt,
    providers: resp.providers,
    aesGcmProvider: resp.aesGcmProvider,
    hmacSha256Provider: resp.hmacSha256Provider,
    groups,
    totalPassed,
    totalCases,
    benchmarks: resp.benchmarks,
    durationMs: Date.now() - startMs,
  };

  // Emit structured report for adb logcat capture during DEV verification
  console.log(formatNativeCryptoReportText(report));

  return { ok: true, report };
}

export function formatNativeCryptoReportText(report: NativeCryptoSelfTestReport): string {
  const lines: string[] = [
    '=== Native Crypto Self-Test (Kotlin / Android JCA | DEV) ===',
    `Status: ${report.allPassed ? 'PASS' : 'FAIL'} (${report.totalPassed}/${report.totalCases} passed, ${report.durationMs} ms)`,
    `SDK: ${report.sdkInt}`,
    `AES/GCM/NoPadding provider: ${report.aesGcmProvider}`,
    `HmacSHA256 provider: ${report.hmacSha256Provider}`,
    `Providers (${report.providers.length}): ${report.providers.join(', ')}`,
    '--- Groups ---',
  ];

  for (const g of report.groups) {
    lines.push(`[${g.passed === g.total ? 'PASS' : 'FAIL'}] ${g.group}: ${g.passed}/${g.total}`);
    for (const f of g.failures.slice(0, 5)) {
      lines.push(`  FAIL ${f}`);
    }
  }

  if (report.benchmarks) {
    const b = report.benchmarks;
    lines.push('--- Native Throughput (DEV, single thread) ---');
    lines.push(
      `VOICE 60B seal+open (${b.voice60Iterations}x after ${b.voice60Warmup} warmup): ${b.voice60TotalMs.toFixed(2)} ms total, ${b.voice60AvgMs.toFixed(4)} ms/pkt`
    );
    lines.push(
      `SecureChannel 64 KiB (${b.record64kIterations}x): seal=${b.record64kSealAvgMs.toFixed(3)} ms, open=${b.record64kOpenAvgMs.toFixed(3)} ms, total=${b.record64kTotalAvgMs.toFixed(3)} ms`
    );
    lines.push(
      `Bulk 8 MiB (${b.bulk8MiBRecords}x 16 KiB): seal=${b.bulk8MiBSealMs.toFixed(2)} ms (${b.bulk8MiBSealMBps.toFixed(1)} MB/s), open=${b.bulk8MiBOpenMs.toFixed(2)} ms (${b.bulk8MiBOpenMBps.toFixed(1)} MB/s), total=${b.bulk8MiBTotalMs.toFixed(2)} ms (${b.bulk8MiBTotalMBps.toFixed(1)} MB/s)`
    );
  }

  return lines.join('\n');
}
