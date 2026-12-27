import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import Alert from '../components/ui/Alert';
import Button from '../components/ui/Button';
import SelectField from '../components/ui/SelectField';
import TextField from '../components/ui/TextField';
import OperationStatus from '../components/OperationStatus';
import { downloadProgress, OperationProgress } from '../utils/progress';
import { downloadFile } from '../utils/downloadFile';

type DownloadEvent =
  | { type: 'stage'; stage: string }
  | ({ type: 'progress'; stage: string } & Record<string, unknown>)
  | { type: 'log'; message: string }
  | { type: 'error'; message: string }
  | { type: 'ready'; url: string; filename: string };

const DOWNLOAD_TYPES = [
  {
    value: 'default', label: 'Default',
    description: 'Best video quality. Also contains the audio.',
  },
  {
    value: 'best_audio', label: 'Audio Only (best)',
    description: 'Best quality audio file.',
  },
  {
    value: 'mp4', label: 'MP4',
    description: 'Best MP4 video-only stream plus the best M4A or AAC audio stream. Fails if there are no such streams.',
  },
  {
    value: 'mp3', label: 'Audio Only (MP3)',
    description: 'An audio-only MP3 file.',
  },
];

export default function DownloadPage() {
  const [password, setPassword] = useState('');
  const [videoUrl, setVideoUrl] = useState('');
  const [downloadType, setDownloadType] = useState('default');
  const [isDownloading, setIsDownloading] = useState(false);
  const [logs, setLogs] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [readyDownload, setReadyDownload] = useState<{ url: string; filename: string } | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<OperationProgress>({ stage: 'Ready' });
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
    setLogs(previous => (previous + buffered).slice(-100_000));
  }, [cancelScheduledLogFlush]);

  // Batch yt-dlp log lines per animation frame so verbose downloads don't re-render on every line.
  const appendLog = useCallback((message: string) => {
    pendingLogsRef.current += `${message}\n`;
    if (pendingLogsRef.current.length > 100_000) {
      pendingLogsRef.current = pendingLogsRef.current.slice(-100_000);
    }
    if (logFlushFrameRef.current === null) {
      logFlushFrameRef.current = requestAnimationFrame(() => {
        logFlushFrameRef.current = null;
        const buffered = pendingLogsRef.current;
        if (!buffered) return;
        pendingLogsRef.current = '';
        setLogs(previous => (previous + buffered).slice(-100_000));
      });
    }
  }, []);

  useEffect(() => () => {
    cancelScheduledLogFlush();
    const current = abortControllerRef.current;
    abortControllerRef.current = null;
    current?.abort();
  }, [cancelScheduledLogFlush]);

  // Warn before accidentally closing or refreshing the tab while a download is running.
  useEffect(() => {
    if (!isDownloading) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDownloading]);

  // Reflect route and live download progress in the browser tab title.
  useEffect(() => {
    if (isDownloading) {
      const pct = progress.percent !== undefined ? `${Math.round(progress.percent)}% — ` : '';
      document.title = `${pct}${progress.stage} | AV Converter`;
    } else {
      document.title = 'Video Downloader — AV Converter';
    }
  }, [isDownloading, progress.percent, progress.stage]);

  function handleCancel() {
    flushPendingLogs();
    const current = abortControllerRef.current;
    abortControllerRef.current = null;
    current?.abort();
    setIsDownloading(false);
    setProgress({ stage: 'Cancelled' });
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (abortControllerRef.current) return;
    const requestController = new AbortController();
    abortControllerRef.current = requestController;
    const isActive = () => abortControllerRef.current === requestController && !requestController.signal.aborted;
    setProgress({ stage: 'Loading metadata' });
    setIsDownloading(true);
    cancelScheduledLogFlush();
    pendingLogsRef.current = '';
    setLogs('');
    setErrorMessage('');
    setReadyDownload(null);
    try {
      const response = await fetch('/api/download', {
        method: 'POST', signal: requestController.signal,
        body: new URLSearchParams({ password, url: videoUrl.trim(), format: downloadType }),
      });
      if (!isActive()) { await response.body?.cancel().catch(() => undefined); return; }
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        // Nginx answers 429 itself (with HTML) when an address tries too often; see locations.conf.
        throw new Error(body?.error || (response.status === 429
          ? 'Too many attempts. Please wait a minute and try again.'
          : `Download service returned HTTP ${response.status}.`));
      }
      if (!response.body || !response.headers.get('Content-Type')?.includes('application/x-ndjson')) {
        throw new Error('The download service returned an unexpected response.');
      }

      // Only log messages travel through fetch; the completed file is a native download.
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let lineBuffer = '';
      try {
        while (isActive()) {
          const { value, done } = await reader.read();
          if (!isActive()) return;
          lineBuffer += decoder.decode(value, { stream: !done });
          const lines = lineBuffer.split('\n');
          lineBuffer = lines.pop()!;
          if (done) lines.push(lineBuffer);
          for (const line of lines) {
            if (!line.trim()) continue;
            const message: DownloadEvent = JSON.parse(line);
            if (message.type === 'stage') {
              setProgress({ stage: message.stage === 'metadata' ? 'Loading metadata'
                : message.stage === 'download' ? 'Downloading' : 'Postprocessing' });
            } else if (message.type === 'progress') {
              setProgress(downloadProgress(message));
            } else if (message.type === 'log') {
              // Keep the latest output, batched per frame so hours-long recordings stay responsive.
              appendLog(message.message);
            } else if (message.type === 'error') {
              throw new Error(message.message);
            } else if (message.type === 'ready') {
              setReadyDownload({ url: message.url, filename: message.filename });
              setProgress({ stage: 'Ready to download' });
              downloadFile(message.url, message.filename);
              return;
            }
          }
          if (done) throw new Error('The connection ended before the video was ready. Please try again.');
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    } catch (err) {
      if (isActive()) {
        setErrorMessage(err instanceof Error ? err.message : 'Download failed.');
        setProgress({ stage: 'Download failed' });
      }
    } finally {
      flushPendingLogs();
      if (isActive()) {
        abortControllerRef.current = null;
        setIsDownloading(false);
      }
    }
  }

  return (
    <div className="mx-auto max-w-xl py-8 sm:py-10">
      <header className="pb-6 text-left">
        <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-fg">
          Video Downloader
        </h1>
        <p className="mt-1.5 text-xs sm:text-sm text-fg-secondary">Paste a link and pick what you want to keep.</p>
      </header>
      <form className="glass-card float-in flex flex-col gap-4 rounded-2xl p-4 text-left sm:p-6" onSubmit={handleSubmit}>
        <TextField name="password" label="Password" type="password" required value={password}
          disabled={isDownloading} onChange={event => setPassword(event.target.value)}
          autoComplete="current-password" maxLength={1024} />
        <TextField name="url" label="Video URL" type="url" required value={videoUrl}
          disabled={isDownloading} onChange={event => setVideoUrl(event.target.value)}
          placeholder="https://www.youtube.com/watch?v=..." maxLength={2048} />
        {videoUrl.trim() && <SelectField id="format" label="Download type" value={downloadType} fullWidth
          disabled={isDownloading} onChange={setDownloadType}
          helperText={DOWNLOAD_TYPES.find(type => type.value === downloadType)?.description}
          options={DOWNLOAD_TYPES.map(type => [type.value, type.label] as const)} />}
        <Button type="submit" className="mt-1 h-11 w-full" disabled={isDownloading || !videoUrl.trim() || !password}>
          {isDownloading ? 'Preparing download…' : 'Download'}
        </Button>
        {isDownloading && <Button variant="outline" onClick={handleCancel}>Cancel</Button>}
        <OperationStatus progress={progress} busy={isDownloading} logs={logs} />
        {errorMessage && <Alert severity="error">{errorMessage}</Alert>}
        {readyDownload && <Alert severity="success">
          {readyDownload.filename} is ready. Your browser should start downloading it automatically.
          {' '}If it didn’t, <a href={readyDownload.url} download={readyDownload.filename} className="underline">click here to download</a>.
          {' '}This link will expire in 10 minutes.
        </Alert>}
      </form>
      <Alert severity="warning" className="mt-6">
        You can switch to another tab while a download is in progress, but keep this page/tab open.
      </Alert>
    </div>
  );
}
