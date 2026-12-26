import type { MediaInfo } from '../../ffmpeg/probeFile';
import { formatDuration } from '../../utils/progress';

export type MediaInfoState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; info: MediaInfo };

const STREAM_COLOURS: Record<string, string> = {
  video: 'bg-accent/12 text-accent-bright border-accent-bright/40',
  audio: 'bg-[#1A211C] text-terminal-muted border-edge-hover',
  subtitle: 'bg-amber-500/10 text-amber-300 border-amber-400/30',
};

/** The selected file's duration, container and streams, as read by ffprobe. */
const MediaInfoPanel = ({ state, showNoAudioWarning = true }: { state: MediaInfoState; showNoAudioWarning?: boolean }) => {
  if (state.status === 'loading') {
    return (
      <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-edge bg-surface-recessed px-3 py-2 text-xs text-fg-secondary">
        <span className="h-3 w-3 shrink-0 rounded-full border-2 border-accent-bright border-t-transparent animate-spin" aria-hidden="true" />
        <span>Reading file information…</span>
      </div>
    );
  }
  if (state.status === 'failed') {
    return (
      <p className="mt-2.5 rounded-lg border border-edge bg-surface-recessed px-3 py-2 text-left text-xs text-fg-muted">
        Couldn&apos;t read this file&apos;s information.
      </p>
    );
  }
  const { duration, format, streams } = state.info;
  return (
    <section
      aria-label="File information"
      className="float-in mt-2.5 overflow-hidden rounded-xl border border-edge bg-surface-recessed text-left"
    >
      {(duration !== undefined || format) && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 border-b border-edge-subtle bg-surface-elevated/45 px-3 py-2 text-xs">
          {duration !== undefined && (
            <span className="inline-flex items-baseline gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-fg-muted">Duration</span>
              <span className="font-mono text-fg tabular-nums">{formatDuration(duration)}</span>
            </span>
          )}
          {format && (
            <span className="inline-flex items-baseline gap-2 min-w-0">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-fg-muted">Format</span>
              <span className="font-mono text-fg truncate">{format}</span>
            </span>
          )}
        </div>
      )}

      {streams.length > 0 && (
        <ul className="divide-y divide-edge-subtle px-3">
          {streams.map(stream => (
            <li key={stream.index} className="flex items-start gap-2.5 py-2 text-xs">
              <span
                className={`mt-0.5 shrink-0 rounded-[5px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide leading-none ${
                  STREAM_COLOURS[stream.type] ?? 'bg-surface-elevated text-fg-secondary border-edge-hover'
                }`}
              >
                {stream.type}
              </span>
              <span className="min-w-0 font-mono text-[11.5px] leading-relaxed text-fg-secondary tabular-nums break-words">
                <span className="text-fg-muted">#{stream.index}</span>
                {stream.codec && <> · <span className="font-medium text-fg">{stream.codec}</span></>}
                {stream.details.length > 0 && <span className="text-fg-secondary"> — {stream.details.join(', ')}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}

      {showNoAudioWarning && streams.length > 0 && !streams.some(stream => stream.type === 'audio') && (
        <div className="border-t border-amber-400/20 bg-amber-500/[0.08] px-3 py-2 text-xs text-amber-200">
          This file has no audio stream to convert.
        </div>
      )}
    </section>
  );
};

export default MediaInfoPanel;
