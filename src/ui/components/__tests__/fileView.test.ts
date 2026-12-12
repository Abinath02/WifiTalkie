import { fileBubbleView, photoBox } from '../fileView';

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

  it('never offers to download your own missing file', () => {
    expect(fileBubbleView({ ref: small, isSelf: true, status: null, uri: null }).action).toBe(
      'none'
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
