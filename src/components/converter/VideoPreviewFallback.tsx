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
        className="rounded-xl bg-white/[0.03] ring-1 ring-white/10 p-4 flex items-center gap-2.5 text-sm text-slate-300"
      >
        <span className="h-3.5 w-3.5 shrink-0 rounded-full border-2 border-violet-400 border-t-transparent animate-spin" aria-hidden="true" />
        <span>Preparing browser preview…</span>
      </div>
    );
  }

  if (mediaKind === 'video' && fallbackPreview?.status === 'generating') {
    return (
      <div
        role="status"
        aria-live="polite"
        className="rounded-xl bg-white/[0.03] ring-1 ring-white/10 p-4 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 text-sm text-slate-200">
            <span className="h-3.5 w-3.5 shrink-0 rounded-full border-2 border-violet-400 border-t-transparent animate-spin" aria-hidden="true" />
            <span>
              {fallbackPreview.mode === 'remux'
                ? 'Remuxing video for browser preview…'
                : 'Generating video preview for browser playback…'}
            </span>
          </div>
          <div className="flex items-center gap-3">
            {fallbackPreview.percent !== undefined && (
              <span className="text-xs font-semibold gradient-text tabular-nums">
                {Math.round(fallbackPreview.percent)}%
              </span>
            )}
            {onCancelPreview && (
              <Button variant="outline" onClick={onCancelPreview} className="px-2.5 py-1 text-xs">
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
        <p className="text-xs text-slate-400">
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
      <div className="rounded-xl bg-white/[0.03] ring-1 ring-white/10 p-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs leading-relaxed text-slate-300 flex-1 min-w-48">
          {fallbackPreview.status === 'failed'
            ? 'Couldn\'t generate a browser preview for this video, but you can still choose the part to convert.'
            : fallbackPreview.status === 'cancelled'
              ? 'Preview generation cancelled. You can still trim with the slider, or generate a preview anytime.'
              : 'This browser can\'t play this video directly. Generate a preview with audio to play and trim it — your original file will still be used for conversion.'}
        </p>
        <Button variant="outline" onClick={onGeneratePreview} className="px-3 py-1.5 text-xs shrink-0">
          {fallbackPreview.status === 'failed' ? 'Try again' : 'Generate video preview'}
        </Button>
      </div>
    );
  }

  return (
    <SettingNote>
      {mediaKind === 'image'
        ? 'This browser can\'t preview this image format, but FFmpeg can still convert it.'
        : 'This browser can\'t preview this file, but you can still choose the part to convert.'}
    </SettingNote>
  );
};

export default VideoPreviewFallback;
