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
  if (percent < 0) return { label: `${percent}%`, className: 'bg-emerald-500/15 text-emerald-300 ring-emerald-400/30' };
  if (percent > 0) return { label: `+${percent}%`, className: 'bg-amber-500/15 text-amber-300 ring-amber-400/30' };
  return { label: '0%', className: 'bg-white/10 text-slate-300 ring-white/20' };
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
      className="float-in mt-5 text-left rounded-2xl bg-white/[0.03] ring-1 ring-white/10 p-4 space-y-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-slate-100 break-all">{output.filename}</h3>
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300 tabular-nums">
          <span>
            {formatBytes(output.inputSize)} <span className="text-slate-500">→</span>{' '}
            <strong className="text-slate-100">{formatBytes(output.size)}</strong>
          </span>
          {delta && (
            <span className={`px-2 py-0.5 rounded-full font-medium ring-1 ${delta.className}`}>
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
          className="w-full max-h-80 rounded-xl bg-black"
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
          className="mx-auto block max-h-80 max-w-full rounded-xl bg-black/40 object-contain"
          onError={() => setFailedUrl(output.url)}
        />
      )}

      {(previewFailed || kind === 'other') && (
        <SettingNote>
          This browser can&apos;t preview this format, but you can still download it or use it as the next input.
        </SettingNote>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <a
          href={output.url}
          download={output.filename}
          className={`${BUTTON_CLASSES.primary} py-2 px-5 text-sm`}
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
