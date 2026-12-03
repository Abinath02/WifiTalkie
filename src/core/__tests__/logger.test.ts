import {
  addLogSink,
  createLogger,
  getLogLevel,
  resetLogSinks,
  setLogLevel,
  setLogSinks,
  shouldLog,
  type LogEntry,
} from '../logger';

describe('core/logger', () => {
  afterEach(() => {
    setLogLevel('debug');
    resetLogSinks();
  });

  it('filters log entries below the configured minimum level', () => {
    const entries: LogEntry[] = [];
    setLogSinks([(entry) => entries.push(entry)]);
    setLogLevel('warn');

    const log = createLogger('protocol');
    log.debug('ignored debug');
    log.info('ignored info');
    log.warn('packet retransmit', { seq: 42 });
    log.error('checksum mismatch');

    expect(getLogLevel()).toBe('warn');
    expect(shouldLog('info')).toBe(false);
    expect(shouldLog('warn')).toBe(true);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      level: 'warn',
      scope: 'protocol',
      message: 'packet retransmit',
      meta: { seq: 42 },
    });
    expect(entries[1]).toMatchObject({
      level: 'error',
      scope: 'protocol',
      message: 'checksum mismatch',
    });
  });

  it('supports adding and unsubscribing custom log sinks', () => {
    const captured: string[] = [];
    setLogSinks([]);
    const unsubscribe = addLogSink((entry) => {
      captured.push(`${entry.level}:${entry.scope}:${entry.message}`);
    });

    const log = createLogger('sync');
    log.info('connected');
    unsubscribe();
    log.info('after-unsubscribe');

    expect(captured).toEqual(['info:sync:connected']);
  });
});
