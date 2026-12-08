import { formatSelfTestReportText, runOnDeviceSelfTest } from '../selfTest';

describe('services/selfTest', () => {
  it('passes all crypto, packet, floor, and runtime checks', async () => {
    const report = await runOnDeviceSelfTest({ includeHeavyScrypt: false });
    expect(report.allPassed).toBe(true);
    expect(report.totalFailed).toBe(0);
    expect(report.totalPassed).toBeGreaterThanOrEqual(65);
    expect(report.groups.length).toBe(6);
    expect(report.timings.length).toBe(11);

    const formatted = formatSelfTestReportText(report);
    expect(formatted).toContain('Status: PASS');
    expect(formatted).toContain('Crypto Vectors');
    expect(formatted).toContain('Packet Vectors');
    expect(formatted).toContain('Floor Scenarios');
    expect(formatted).toContain('Hermes Runtime Checks');
    expect(formatted).toContain('Session Vectors (session.json)');
    expect(formatted).toContain('Session Live Channel (Hermes)');
    expect(formatted).toContain('Session handshake total');
    expect(formatted).toContain('Session 65,536-byte msg');
  });
});
