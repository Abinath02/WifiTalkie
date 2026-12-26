import { fileBubbleView, keepDaysLabel, photoBox, storageUsageText } from '../fileView';

jest.mock('../../../services/engine', () => ({}));

describe('fileBubbleView', () => {
  const small = { size: 200_000 };
  const big = { size: 5 * 1024 * 1024 };

  it('opens a stored file', () => {
    expect(fileBubbleView({ ref: small, isSelf: false, status: null, uri: 'file:///x' })).toEqual({
      status: '195 KB',
      action: 'open',
      progress: null,
    });
  });

  it('shows download progress', () => {
    const v = fileBubbleView({
      ref: small,
      isSelf: false,
      status: { state: 'downloading', received: 50_000, total: 200_000 },
      uri: null,
    });
    expect(v).toEqual({ status: 'Downloading 25%', action: 'none', progress: 0.25 });
  });

  it('offers a tap for big files and a retry after failure or waiting', () => {
    expect(fileBubbleView({ ref: big, isSelf: false, status: null, uri: null }).action).toBe(
      'download'
    );
    expect(fileBubbleView({ ref: big, isSelf: false, status: null, uri: null }).status).toBe(
      'Tap to download · 5.0 MB'
    );
    for (const state of ['failed', 'waiting'] as const) {
      expect(
        fileBubbleView({
          ref: small,
          isSelf: false,
          status: { state, received: 0, total: 1 },
          uri: null,
        }).action
      ).toBe('retry');
    }
  });

  it('offers deleted files for a tap: small ones and your own', () => {
    const v = { status: 'Tap to download · 195 KB', action: 'download', progress: null };
    const base = { ref: small, status: null, uri: null };
    expect(fileBubbleView({ ...base, isSelf: false, auto: false })).toEqual(v);
    expect(fileBubbleView({ ...base, isSelf: true })).toEqual(v);
    expect(fileBubbleView({ ...base, isSelf: false }).status).toBe('Checking…');
  });
});

describe('storage settings', () => {
  it('names the choices and the space used', () => {
    expect([7, 0].map(keepDaysLabel)).toEqual(['7 days', 'Always']);
    expect(storageUsageText({ files: 0, bytes: 0 })).toBe('Nothing stored on this phone');
    expect(storageUsageText({ files: 1, bytes: 2048 })).toBe('1 file · 2 KB on this phone');
    expect(storageUsageText({ files: 12, bytes: 3_565_158 })).toBe(
      '12 files · 3.4 MB on this phone'
    );
  });
});

describe('photoBox', () => {
  it('fits landscape and portrait photos', () => {
    expect(photoBox({ width: 1600, height: 1200 }, 240, 320)).toEqual({ width: 240, height: 180 });
    expect(photoBox({ width: 900, height: 1600 }, 240, 320)).toEqual({ width: 180, height: 320 });
    expect(photoBox({ width: 0, height: 0 }, 240, 320)).toEqual({ width: 240, height: 180 });
    expect(photoBox({ width: 100, height: 50 }, 240, 320)).toEqual({ width: 100, height: 60 });
  });
});
