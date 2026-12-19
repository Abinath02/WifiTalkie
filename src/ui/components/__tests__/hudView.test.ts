import {
  bandLabel,
  formatLoss,
  LOSS_WINDOW_MS,
  LossTracker,
  lossLevel,
  signalLevel,
  signalView,
} from '../hudView';

const sender = (framesReceived: number, seqGaps: number) => ({
  roomId: 1,
  senderShortIdHex: 'aa',
  framesReceived,
  seqGaps,
});

describe('signal', () => {
  it('maps RSSI to levels', () => {
    expect(signalLevel(-40)).toBe('excellent');
    expect(signalLevel(-55)).toBe('excellent');
    expect(signalLevel(-60)).toBe('good');
    expect(signalLevel(-70)).toBe('fair');
    expect(signalLevel(-80)).toBe('weak');
  });

  it('names bands', () => {
    expect(bandLabel(2437)).toBe('2.4 GHz');
    expect(bandLabel(5180)).toBe('5 GHz');
    expect(bandLabel(5955)).toBe('6 GHz');
    expect(bandLabel(-1)).toBeNull();
    expect(bandLabel(undefined)).toBeNull();
  });

  it('builds the view', () => {
    expect(
      signalView({ connected: true, rssi: -62, frequencyMhz: 5180, linkSpeedMbps: 433 })
    ).toEqual({ level: 'good', bars: 3, label: 'Good', detail: '-62 dBm · 5 GHz · 433 Mbps' });
    expect(signalView({ connected: false }).bars).toBe(0);
    expect(signalView({ connected: false }).label).toBe('No Wi-Fi');
    expect(signalView({ connected: true }).label).toBe('On Wi-Fi');
  });
});

describe('LossTracker', () => {
  it('has no reading before voice', () => {
    const t = new LossTracker();
    expect(t.update([], 0)).toEqual({ pct: null, frames: 0, live: false });
    expect(formatLoss(t.update([], 1000))).toEqual({ value: '–', caption: 'Voice loss' });
  });

  it('reports the gap share over the window', () => {
    const t = new LossTracker();
    t.update([sender(0, 0)], 0);
    const r = t.update([sender(95, 5)], 2000);
    expect(r.live).toBe(true);
    expect(r.frames).toBe(100);
    expect(r.pct).toBeCloseTo(5);
    expect(formatLoss(r)).toEqual({ value: '5.0%', caption: 'Voice loss' });
    expect(lossLevel(r.pct)).toBe('fair');
  });

  it('sums all senders', () => {
    const t = new LossTracker();
    t.update([sender(0, 0), { ...sender(0, 0), senderShortIdHex: 'bb' }], 0);
    const r = t.update([sender(50, 0), { ...sender(49, 1), senderShortIdHex: 'bb' }], 1000);
    expect(r.pct).toBeCloseTo(1);
  });

  it('keeps the last reading when the channel goes quiet', () => {
    const t = new LossTracker();
    t.update([sender(0, 0)], 0);
    t.update([sender(90, 10)], 2000);
    const quiet = t.update([sender(90, 10)], 2000 + LOSS_WINDOW_MS + 1000);
    expect(quiet.live).toBe(false);
    expect(quiet.pct).toBeCloseTo(10);
    expect(formatLoss(quiet)).toEqual({ value: '10%', caption: 'Loss, last talk' });
  });

  it('forgets old voice outside the window', () => {
    const t = new LossTracker();
    t.update([sender(0, 0)], 0);
    t.update([sender(50, 50)], 1000); // bad burst
    t.update([sender(50, 50)], 30_000);
    const r = t.update([sender(150, 50)], 32_000); // clean burst later
    expect(r.live).toBe(true);
    expect(r.pct).toBe(0);
    expect(lossLevel(r.pct)).toBe('good');
  });

  it('starts over when counters reset', () => {
    const t = new LossTracker();
    t.update([sender(0, 0)], 0);
    t.update([sender(100, 0)], 1000);
    const afterReset = t.update([sender(5, 0)], 2000);
    expect(afterReset.live).toBe(false);
    expect(afterReset.pct).toBe(0);
    const r = t.update([sender(85, 20)], 3000);
    expect(r.frames).toBe(100);
    expect(r.pct).toBeCloseTo(20);
    expect(lossLevel(r.pct)).toBe('bad');
  });

  it('needs enough frames for a new reading', () => {
    const t = new LossTracker();
    t.update([sender(0, 0)], 0);
    expect(t.update([sender(5, 5)], 500).pct).toBeNull();
    expect(lossLevel(null)).toBe('unknown');
  });
});
