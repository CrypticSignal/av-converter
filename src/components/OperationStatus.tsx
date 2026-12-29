import { useEffect, useRef, useState } from 'react';
import { formatDuration, type OperationProgress } from '../utils/progress';
import ProgressBar from './ui/ProgressBar';

/** A small label/value pair in the status bar. */
const Stat = ({ label, value }: { label: string; value: string }) => (
  <span className="inline-flex items-baseline gap-1.5 text-[11px]">
    <span className="text-fg-muted">{label}</span>
    <span className="font-mono text-fg tabular-nums">{value}</span>
  </span>
);

export default function OperationStatus({ progress, busy, logs, suppressLive = false }: {
  progress: OperationProgress; busy: boolean; logs: string; suppressLive?: boolean;
}) {
  const logsRef = useRef<HTMLPreElement>(null);
  // null = automatic (collapsed while idle, auto-expands when busy and logs stream in).
  const [userLogsOpen, setUserLogsOpen] = useState<boolean | null>(null);

  const hasLogs = logs.trim().length > 0;
  const isLogsOpen = suppressLive ? false : (userLogsOpen !== null ? userLogsOpen : (busy && hasLogs));

  useEffect(() => {
    const el = logsRef.current;
    if (el && isLogsOpen) el.scrollTop = el.scrollHeight;
  }, [logs, isLogsOpen]);

  const stageLower = progress.stage.toLowerCase();
  const statusDotClass = busy
    ? 'bg-accent-bright animate-pulse'
    : stageLower.includes('fail')
      ? 'bg-red-400'
      : stageLower.includes('complete') || stageLower.includes('done') || stageLower.includes('ready to download')
        ? 'bg-accent-bright'
        : 'bg-fg-muted';

  return (
    <section
      aria-label="Operation status"
      className="mt-4 rounded-xl border border-edge bg-surface-recessed px-3.5 py-2.5 text-left"
    >
      <div className="flex items-center justify-between gap-3">
        <div
          role={suppressLive ? undefined : 'status'}
          aria-live={suppressLive ? undefined : 'polite'}
          aria-atomic={suppressLive ? undefined : 'true'}
          className="flex min-w-0 items-center gap-2 text-xs sm:text-[13px] font-medium text-fg"
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass}`} aria-hidden="true" />
          <span className="min-w-0 break-words">
            {progress.stage}
            {progress.detail && <span className="font-normal text-fg-secondary"> — {progress.detail}</span>}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-3">
          {progress.percent !== undefined && (
            <span className="font-mono text-sm font-semibold text-accent-bright tabular-nums">
              {progress.percent.toFixed(1)}%
            </span>
          )}
          <button
            type="button"
            aria-expanded={isLogsOpen}
            onClick={() => setUserLogsOpen(!isLogsOpen)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-surface-elevated hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-bright"
          >
            <svg
              viewBox="0 0 24 24"
              className={`h-3.5 w-3.5 transition-transform duration-150 ${isLogsOpen ? 'rotate-180' : ''}`}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
            <span>{isLogsOpen ? 'Hide logs' : 'Show logs'}</span>
          </button>
        </div>
      </div>

      {busy && <ProgressBar percent={progress.percent} />}

      {(progress.elapsed !== undefined || progress.speed !== undefined || progress.eta !== undefined) && (
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          {progress.elapsed !== undefined && <Stat label="Elapsed" value={formatDuration(Math.floor(progress.elapsed))} />}
          {progress.speed !== undefined && <Stat label="Speed" value={String(progress.speed)} />}
          {progress.eta !== undefined && <Stat label="ETA" value={formatDuration(Math.ceil(progress.eta))} />}
        </div>
      )}

      {/* Smooth collapse/expand container; avoids rendering an empty log box when collapsed or idle. */}
      <div
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
          isLogsOpen ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
        }`}
      >
        <div className="overflow-hidden">
          {isLogsOpen && (
            <pre
              ref={logsRef}
              tabIndex={0}
              aria-label="Operation logs"
              className={`mt-2.5 rounded-lg border border-edge bg-terminal p-2.5 font-mono text-[11px] leading-relaxed tabular-nums ${
                hasLogs ? 'text-accent-bright' : 'text-fg-muted'
              }`}
              style={{ maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
            >
              {logs || 'No output yet.'}
            </pre>
          )}
        </div>
      </div>
    </section>
  );
}
