import { Platform } from 'react-native';
import { renderHook } from '@testing-library/react-native';

import { SHEET_GONE_FALLBACK_MS, useAfterSheet } from '../useAfterSheet';

const realOs = Platform.OS;
const setOs = (os: typeof Platform.OS) => {
  Platform.OS = os;
};

describe('useAfterSheet', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    setOs(realOs);
  });

  it('opens the picker at once on Android', async () => {
    setOs('android');
    const { result } = await renderHook(() => useAfterSheet());
    const open = jest.fn();
    result.current.afterClose(open);
    expect(open).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(SHEET_GONE_FALLBACK_MS * 2);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('waits on iOS until the sheet is gone, and opens the picker once', async () => {
    setOs('ios');
    const { result } = await renderHook(() => useAfterSheet());
    const open = jest.fn();
    result.current.afterClose(open);
    expect(open).not.toHaveBeenCalled();
    result.current.onDismiss();
    expect(open).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(SHEET_GONE_FALLBACK_MS * 2);
    result.current.onDismiss();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('opens the picker on iOS even if the sheet never reports that it is gone', async () => {
    setOs('ios');
    const { result } = await renderHook(() => useAfterSheet());
    const open = jest.fn();
    result.current.afterClose(open);
    jest.advanceTimersByTime(SHEET_GONE_FALLBACK_MS);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the sheet closes without a choice', async () => {
    setOs('ios');
    const { result } = await renderHook(() => useAfterSheet());
    expect(() => result.current.onDismiss()).not.toThrow();
  });
});
