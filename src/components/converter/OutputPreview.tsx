import { useState } from 'react';
import type { ConvertedFile } from '../../ffmpeg/convertFile';
import { previewKindFor } from '../../utils/mimeType';
import { formatBytes } from '../../utils/progress';
import Button, { BUTTON_CLASSES } from '../ui/Button';
import SettingNote from '../ui/SettingNote';

interface OutputPreviewProps {
  output: ConvertedFile;
  onUseAsInput: (output: ConvertedFile) => void;
  onClear: () => void;
}

/** Format the percentage change from input to output size, e.g. "-76%" or "+12%". */
const formatSizeDelta = (inputSize: number, outputSize: number): { label: string; className: string } | null => {
  if (inputSize <= 0) return null;
  const percent = Math.round(((outputSize - inputSize) / inputSize) * 100);
  if (percent < 0) return { label: `${percent}%`, className: 'bg-accent/12 text-accent-bright border-accent-bright/40' };
  if (percent > 0) return { label: `+${percent}%`, className: 'bg-amber-500/12 text-amber-300 border-amber-400/25' };
  return { label: '0%', className: 'bg-surface-elevated text-fg-secondary border-edge-hover' };
};

/**
 * Displays the completed conversion: before/after size comparison, an inline browser preview
 * (where the browser can decode the format), and actions to download again, chain the output
 * as the next input, or clear it.
 */
const OutputPreview = ({ output, onUseAsInput, onClear }: OutputPreviewProps) => {
  // Track preview decode failures keyed by URL so a new conversion resets the fallback automatically.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const previewFailed = failedUrl === output.url;
  const kind = previewKindFor(output.filename, output.file.type);
  const delta = formatSizeDelta(output.inputSize, output.size);

  return (
    <section
      aria-label="Converted file"
      className="float-in mt-4 space-y-3.5 rounded-xl border border-edge bg-surface-recessed p-3.5 sm:p-4 text-left"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-mono text-xs sm:text-sm font-semibold text-fg break-all">{output.filename}</h3>
        <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-fg-secondary tabular-nums">
          <span>
            {formatBytes(output.inputSize)} <span className="text-fg-muted">→</span>{' '}
            <strong className="text-fg">{formatBytes(output.size)}</strong>
          </span>
          {delta && (
            <span className={`rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${delta.className}`}>
              {delta.label}
            </span>
          )}
        </div>
      </div>

      {!previewFailed && kind === 'video' && (
        <video
          key={output.url}
          src={output.url}
          controls
          playsInline
          preload="metadata"
          className="w-full max-h-80 rounded-lg bg-black"
          onError={() => setFailedUrl(output.url)}
        />
      )}

      {!previewFailed && kind === 'audio' && (
        <audio
          key={output.url}
          src={output.url}
          controls
          preload="metadata"
          className="w-full"
          onError={() => setFailedUrl(output.url)}
        />
      )}

      {!previewFailed && kind === 'image' && (
        <img
          key={output.url}
          src={output.url}
          alt={output.filename}
          className="mx-auto block max-h-80 max-w-full rounded-lg bg-terminal object-contain"
          onError={() => setFailedUrl(output.url)}
        />
      )}

      {(previewFailed || kind === 'other') && (
        <SettingNote variant="callout" tone="neutral">
          This browser can&apos;t preview this format, but you can still download it or use it as the next input.
        </SettingNote>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <a
          href={output.url}
          download={output.filename}
          className={`${BUTTON_CLASSES.primary} h-9 px-4 text-xs sm:text-sm`}
        >
          Download
        </a>
        <Button variant="outline" onClick={() => onUseAsInput(output)}>
          Use as input
        </Button>
        <Button variant="text" onClick={onClear} className="ml-auto">
          Clear
        </Button>
      </div>
    </section>
  );
};

export default OutputPreview;
