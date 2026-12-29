import { useCallback, useEffect, useRef, useState } from 'react';

const DEFAULT_MAX_LOG_CHARS = 100_000;

/**
 * Buffers streaming log lines and flushes them to React state at most once per animation frame,
 * capped to the latest `maxChars` characters so verbose FFmpeg / yt-dlp runs stay responsive
 * without unbounded memory growth.
 */
export const useBatchedLogs = (maxChars = DEFAULT_MAX_LOG_CHARS) => {
  const [logs, setLogs] = useState('');
  const pendingLogsRef = useRef('');
  const logFlushFrameRef = useRef<number | null>(null);

  const cancelScheduledLogFlush = useCallback(() => {
    if (logFlushFrameRef.current !== null) {
      cancelAnimationFrame(logFlushFrameRef.current);
      logFlushFrameRef.current = null;
    }
  }, []);

  const flushPendingLogs = useCallback(() => {
    cancelScheduledLogFlush();
    const buffered = pendingLogsRef.current;
    if (!buffered) return;
    pendingLogsRef.current = '';
    setLogs(previous => (previous + buffered).slice(-maxChars));
  }, [cancelScheduledLogFlush, maxChars]);

  const appendLog = useCallback((message: string) => {
    pendingLogsRef.current += `${message}\n`;
    if (pendingLogsRef.current.length > maxChars) {
      pendingLogsRef.current = pendingLogsRef.current.slice(-maxChars);
    }
    if (logFlushFrameRef.current === null) {
      logFlushFrameRef.current = requestAnimationFrame(() => {
        logFlushFrameRef.current = null;
        const buffered = pendingLogsRef.current;
        if (!buffered) return;
        pendingLogsRef.current = '';
        setLogs(previous => (previous + buffered).slice(-maxChars));
      });
    }
  }, [maxChars]);

  const clearLogs = useCallback(() => {
    cancelScheduledLogFlush();
    pendingLogsRef.current = '';
    setLogs('');
  }, [cancelScheduledLogFlush]);

  const dropPendingLogs = useCallback(() => {
    cancelScheduledLogFlush();
    pendingLogsRef.current = '';
  }, [cancelScheduledLogFlush]);

  useEffect(() => () => cancelScheduledLogFlush(), [cancelScheduledLogFlush]);

  return { logs, appendLog, flushPendingLogs, clearLogs, dropPendingLogs };
};
