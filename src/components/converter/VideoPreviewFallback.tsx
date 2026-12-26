import type { PreviewMode } from '../../ffmpeg/videoPreview';
import Button from '../ui/Button';
import ProgressBar from '../ui/ProgressBar';
import SettingNote from '../ui/SettingNote';

export type FallbackVideoPreviewState =
  | { status: 'preparing' }
  | { status: 'prompt' }
  | { status: 'generating'; mode: PreviewMode; percent?: number }
  | { status: 'ready'; url: string; mode: PreviewMode }
  | { status: 'cancelled' }
  | { status: 'failed' };

interface VideoPreviewFallbackProps {
  mediaKind: 'video' | 'audio' | 'image';
  fallbackPreview: FallbackVideoPreviewState | null;
  onGeneratePreview?: () => void;
  onCancelPreview?: () => void;
}

/** Status and action panels shown when the browser's native preview player cannot decode the file. */
const VideoPreviewFallback = ({
  mediaKind,
  fallbackPreview,
  onGeneratePreview,
  onCancelPreview,
}: VideoPreviewFallbackProps) => {
  if (mediaKind === 'video' && fallbackPreview?.status === 'preparing') {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-center gap-2.5 rounded-xl border border-edge bg-surface-recessed p-3.5 text-xs sm:text-sm text-fg-secondary"
      >
        <span className="h-3.5 w-3.5 shrink-0 rounded-full border-2 border-accent-bright border-t-transparent animate-spin" aria-hidden="true" />
        <span>Preparing browser preview…</span>
      </div>
    );
  }

  if (mediaKind === 'video' && fallbackPreview?.status === 'generating') {
    return (
      <div
        role="status"
        aria-live="polite"
        className="space-y-2.5 rounded-xl border border-edge bg-surface-recessed p-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs sm:text-sm text-fg">
            <span className="h-3.5 w-3.5 shrink-0 rounded-full border-2 border-accent-bright border-t-transparent animate-spin" aria-hidden="true" />
            <span>
              {fallbackPreview.mode === 'remux'
                ? 'Remuxing video for browser preview…'
                : 'Generating video preview for browser playback…'}
            </span>
          </div>
          <div className="flex items-center gap-2.5">
            {fallbackPreview.percent !== undefined && (
              <span className="font-mono text-xs font-semibold text-accent-bright tabular-nums">
                {Math.round(fallbackPreview.percent)}%
              </span>
            )}
            {onCancelPreview && (
              <Button variant="outline" onClick={onCancelPreview} className="h-7 px-2.5 text-xs">
                Cancel
              </Button>
            )}
          </div>
        </div>
        <ProgressBar
          percent={fallbackPreview.percent}
          label="Preview generation progress"
          className="h-1.5"
          barClassName=""
        />
        <p className="text-xs text-fg-muted">
          Your original file will still be used for conversion.
        </p>
      </div>
    );
  }

  if (
    mediaKind === 'video'
    && onGeneratePreview
    && (fallbackPreview?.status === 'prompt'
      || fallbackPreview?.status === 'cancelled'
      || fallbackPreview?.status === 'failed')
  ) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-edge bg-surface-recessed p-3.5">
        <p className="min-w-48 flex-1 text-xs leading-relaxed text-fg-secondary">
          {fallbackPreview.status === 'failed'
            ? 'Couldn\'t generate a browser preview for this video, but you can still choose the part to convert.'
            : fallbackPreview.status === 'cancelled'
              ? 'Preview generation cancelled. You can still trim with the slider, or generate a preview anytime.'
              : 'This browser can\'t play this video directly. Generate a preview with audio to play and trim it — your original file will still be used for conversion.'}
        </p>
        <Button variant="outline" onClick={onGeneratePreview} className="h-8 shrink-0 px-3 text-xs">
          {fallbackPreview.status === 'failed' ? 'Try again' : 'Generate video preview'}
        </Button>
      </div>
    );
  }

  return (
    <SettingNote variant="callout" tone="neutral">
      {mediaKind === 'image'
        ? 'This browser can\'t preview this image format, but FFmpeg can still convert it.'
        : 'This browser can\'t preview this file, but you can still choose the part to convert.'}
    </SettingNote>
  );
};

export default VideoPreviewFallback;
