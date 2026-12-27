import { useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import type { ConvertedFile } from '../../ffmpeg/convertFile';
import { formatBytes, formatDuration, type OperationProgress } from '../../utils/progress';
import Alert, { type AlertSeverity } from '../ui/Alert';
import Button, { BUTTON_CLASSES } from '../ui/Button';
import ProgressBar from '../ui/ProgressBar';

interface ConversionProgressModalProps {
  open: boolean;
  onClose: () => void;
  busy: boolean;
  progress: OperationProgress;
  logs: string;
  runningCommand: string;
  alert: { severity: AlertSeverity; message: string } | null;
  output?: ConvertedFile | null;
  onCancel: () => void;
}

const formatSizeDelta = (inputSize: number, outputSize: number): { label: string; className: string } | null => {
  if (inputSize <= 0) return null;
  const percent = Math.round(((outputSize - inputSize) / inputSize) * 100);
  if (percent < 0) return { label: `${percent}%`, className: 'bg-accent/12 text-accent-bright border-accent-bright/40' };
  if (percent > 0) return { label: `+${percent}%`, className: 'bg-amber-500/12 text-amber-300 border-amber-400/25' };
  return { label: '0%', className: 'bg-surface-elevated text-fg-secondary border-edge-hover' };
};

const Stat = ({ label, value }: { label: string; value: string }) => (
  <span className="inline-flex items-baseline gap-1.5 text-xs">
    <span className="text-fg-muted">{label}</span>
    <span className="font-mono text-fg tabular-nums">{value}</span>
  </span>
);

/** Modal showing live conversion progress, stats, and an auto-scrolling FFmpeg log. */
const ConversionProgressModal = ({
  open,
  onClose,
  busy,
  progress,
  logs,
  runningCommand,
  alert,
  output,
  onCancel,
}: ConversionProgressModalProps) => {
  const logsRef = useRef<HTMLPreElement>(null);
  const lastScrollTopRef = useRef(0);
  const [autoScroll, setAutoScroll] = useState(true);
  const outputDelta = output ? formatSizeDelta(output.inputSize, output.size) : null;

  const hasLogs = logs.trim().length > 0;
  const stageLower = progress.stage.toLowerCase();
  const isError = !busy && (stageLower.includes('fail') || alert?.severity === 'error');
  const isSuccess = !busy && (
    stageLower.includes('complete')
    || stageLower.includes('done')
    || stageLower.includes('ready to download')
    || alert?.severity === 'success'
  );

  const handleClose = () => {
    lastScrollTopRef.current = 0;
    setAutoScroll(true);
    onClose();
  };

  // Keep the log scrolled to the newest line while auto-scroll is active, including when
  // the log box resizes (e.g. completion alert appearing or mobile viewport height changing).
  useLayoutEffect(() => {
    const el = logsRef.current;
    if (!open || !el || !autoScroll) return;
    const pinToBottom = () => {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    };
    pinToBottom();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(pinToBottom);
    observer.observe(el);
    return () => observer.disconnect();
  }, [logs, open, autoScroll, busy, alert]);

  const handleLogsScroll = () => {
    const el = logsRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const scrolledUp = el.scrollTop < lastScrollTopRef.current - 2;
    lastScrollTopRef.current = el.scrollTop;
    if (scrolledUp && distanceFromBottom > 24) {
      setAutoScroll(false);
    } else if (distanceFromBottom <= 24) {
      setAutoScroll(true);
    }
  };

  const jumpToBottom = () => {
    setAutoScroll(true);
    const el = logsRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    }
  };

  const statusDotClass = busy
    ? 'bg-accent-bright animate-pulse'
    : isError
      ? 'bg-red-400'
      : isSuccess
        ? 'bg-accent-bright'
        : 'bg-fg-muted';

  const modalTitle = busy
    ? 'Converting…'
    : isSuccess
      ? 'Conversion complete'
      : isError
        ? 'Conversion failed'
        : stageLower.includes('cancel')
          ? 'Conversion cancelled'
          : 'Conversion status';

  return (
    <Dialog.Root
      open={open}
      disablePointerDismissal={busy}
      onOpenChange={nextOpen => {
        if (!nextOpen && !busy) handleClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-ink/80 backdrop-blur-xs transition-opacity" />
        <Dialog.Viewport className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4">
          <Dialog.Popup className="glass-card float-in flex h-[calc(100dvh-1rem)] max-h-[calc(100dvh-1rem)] w-full max-w-2xl flex-col overflow-hidden rounded-xl sm:h-auto sm:max-h-[85vh] sm:rounded-2xl text-left shadow-2xl outline-none">
            {/* Header */}
            <div className="flex items-center justify-between gap-3 border-b border-edge-subtle px-3.5 py-3 sm:px-5 sm:py-3.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${statusDotClass}`} aria-hidden="true" />
                <Dialog.Title className="truncate text-sm sm:text-base font-semibold tracking-tight text-fg">
                  {modalTitle}
                </Dialog.Title>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                {progress.percent !== undefined && (
                  <span className="font-mono text-sm sm:text-base font-semibold text-accent-bright tabular-nums">
                    {progress.percent.toFixed(1)}%
                  </span>
                )}
                {!busy && (
                  <Dialog.Close
                    aria-label="Close"
                    className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-fg-muted transition-colors hover:bg-surface-elevated hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-bright"
                  >
                    <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M18 6 6 18M6 6l12 12" />
                    </svg>
                  </Dialog.Close>
                )}
              </div>
            </div>

            {/* Body */}
            <div className="flex min-h-0 flex-1 flex-col gap-3 sm:gap-3.5 overflow-hidden p-3.5 sm:p-5">
              {/* Stage, progress bar & timing stats */}
              <div className="shrink-0 rounded-xl border border-edge bg-surface-recessed px-3.5 py-3">
                <div
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                  className="text-xs sm:text-[13px] font-medium text-fg break-words"
                >
                  {progress.stage}
                  {progress.detail && <span className="font-normal text-fg-secondary"> — {progress.detail}</span>}
                </div>

                {(busy || isSuccess) && (
                  <ProgressBar
                    percent={busy ? progress.percent : 100}
                    label="Conversion progress"
                    className="mt-2.5 h-2"
                  />
                )}

                {(progress.elapsed !== undefined || progress.speed !== undefined || progress.eta !== undefined) && (
                  <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1">
                    {progress.elapsed !== undefined && <Stat label="Elapsed" value={formatDuration(Math.floor(progress.elapsed))} />}
                    {progress.speed !== undefined && <Stat label="Speed" value={String(progress.speed)} />}
                    {progress.eta !== undefined && <Stat label="ETA" value={formatDuration(Math.ceil(progress.eta))} />}
                  </div>
                )}
              </div>

              {/* Active FFmpeg command */}
              {runningCommand && (
                <div className="shrink-0 max-h-20 sm:max-h-24 overflow-y-auto rounded-xl border border-edge bg-terminal px-3 py-2 font-mono text-[11px] leading-relaxed text-accent-soft break-all">
                  <span className="text-fg-muted">Running </span>
                  <span className="font-semibold text-accent-bright">$</span> {runningCommand}
                </div>
              )}

              {/* Auto-scrolling FFmpeg log */}
              <div className="flex min-h-0 flex-1 flex-col gap-1.5">
                <div className="flex shrink-0 items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-fg-secondary">
                    FFmpeg log
                  </span>
                  {!autoScroll && hasLogs && (
                    <button
                      type="button"
                      onClick={jumpToBottom}
                      className="cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium text-accent-bright transition-colors hover:bg-surface-elevated hover:text-accent-soft"
                    >
                      Resume auto-scroll
                    </button>
                  )}
                </div>
                <pre
                  ref={logsRef}
                  tabIndex={0}
                  onScroll={handleLogsScroll}
                  aria-label="Conversion logs"
                  className={`min-h-0 flex-1 sm:min-h-[200px] sm:max-h-[38vh] overflow-y-auto overscroll-contain rounded-xl border border-edge bg-terminal p-3 font-mono text-[11px] leading-relaxed tabular-nums ${
                    hasLogs ? 'text-accent-bright' : 'text-fg-muted'
                  }`}
                  style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                >
                  {logs || (busy ? 'Waiting for FFmpeg output…' : 'No output yet.')}
                </pre>
              </div>

              {!busy && isSuccess && output && (
                <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-edge bg-surface-recessed px-3.5 py-2.5 text-xs">
                  <span className="min-w-0 truncate font-mono font-medium text-fg" title={output.filename}>
                    {output.filename}
                  </span>
                  <div className="flex shrink-0 items-center gap-2 font-mono text-fg-secondary tabular-nums">
                    <span>
                      {formatBytes(output.inputSize)} <span className="text-fg-muted">→</span>{' '}
                      <strong className="text-fg">{formatBytes(output.size)}</strong>
                    </span>
                    {outputDelta && (
                      <span className={`rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${outputDelta.className}`}>
                        {outputDelta.label}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {!busy && alert && (
                <div className="shrink-0">
                  <Alert severity={alert.severity}>{alert.message}</Alert>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-edge-subtle px-3.5 py-3 sm:px-5">
              {busy ? (
                <Button variant="outline" onClick={onCancel} className="w-full sm:w-auto">
                  Cancel conversion
                </Button>
              ) : (
                <>
                  {isSuccess && output && (
                    <a
                      href={output.url}
                      download={output.filename}
                      className={`${BUTTON_CLASSES.primary} h-9 w-full sm:w-auto px-4 text-xs sm:text-sm`}
                    >
                      Download
                    </a>
                  )}
                  <Button
                    variant={isSuccess && !output ? 'primary' : 'outline'}
                    onClick={handleClose}
                    className="w-full sm:w-auto"
                  >
                    {isSuccess ? 'Done' : 'Close'}
                  </Button>
                </>
              )}
            </div>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

export default ConversionProgressModal;
