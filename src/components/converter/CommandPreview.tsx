import { useEffect, useRef, useState } from 'react';
import Button from '../ui/Button';

interface CommandPreviewProps {
  command: string;
  onEditInManualMode: () => void;
}

/**
 * Split a shell command line into display tokens with gentle phosphor luminance contrast:
 * bright #4ADE80 for `ffmpeg` and key codec/numeric values, soft #86EFAC for flags,
 * and muted #C4D4C9 for filenames and quoted paths.
 */
const renderCommandTokens = (line: string) => {
  const parts = line.match(/'[^']*'|"[^"]*"|\S+|\s+/g) ?? [line];
  let prevFlag = '';
  let sawBinary = false;

  return parts.map((part, idx) => {
    if (/^\s+$/.test(part)) return part;

    if (!sawBinary && part === 'ffmpeg') {
      sawBinary = true;
      return <span key={idx} className="font-semibold text-accent-bright">{part}</span>;
    }

    if (part.startsWith('-')) {
      prevFlag = part;
      return <span key={idx} className="text-accent-soft">{part}</span>;
    }

    const isFileArg = prevFlag === '-i' || part.startsWith("'") || part.startsWith('"') || /\.[a-z0-9]{2,5}$/i.test(part);
    const isKeyValue = !isFileArg && (
      /^-?\d+(\.\d+)?[kKmM]?$/.test(part)
      || prevFlag === '-c:v'
      || prevFlag === '-c:a'
      || prevFlag === '-preset'
      || prevFlag === '-pix_fmt'
      || prevFlag === '-crf'
      || prevFlag === '-b:v'
      || prevFlag === '-b:a'
    );
    prevFlag = '';

    if (isKeyValue) {
      return <span key={idx} className="text-accent-bright">{part}</span>;
    }
    return <span key={idx} className="text-terminal-muted">{part}</span>;
  });
};

/** Live FFmpeg command preview card with Copy and "Edit in manual mode" actions. */
const CommandPreview = ({ command, onEditInManualMode }: CommandPreviewProps) => {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const flashCopyStatus = (status: 'copied' | 'failed') => {
    setCopyStatus(status);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setCopyStatus('idle');
      timerRef.current = null;
    }, 1800);
  };

  const fallbackCopy = (text: string): boolean => {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    try {
      textarea.select();
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      textarea.remove();
    }
  };

  const copyCommand = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(command);
        flashCopyStatus('copied');
        return;
      }
    } catch {
      // Fall through to legacy selection copy (e.g. non-HTTPS origins or restricted permissions).
    }
    flashCopyStatus(fallbackCopy(command) ? 'copied' : 'failed');
  };

  return (
    <section
      aria-label="Command preview"
      className="mt-4 overflow-hidden rounded-xl border border-edge bg-terminal text-left"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-edge bg-surface-recessed px-3 py-1.5">
        <span className="text-[10.5px] sm:text-[11px] font-semibold uppercase tracking-wider text-fg-secondary whitespace-nowrap">
          Command preview
        </span>
        <div className="flex items-center gap-1 shrink-0">
          <Button variant="text" onClick={() => void copyCommand()} className="h-7 px-2 text-[11px] sm:text-[11.5px] whitespace-nowrap">
            {copyStatus === 'copied' ? (
              <>
                <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 text-accent-bright" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 13l4 4L19 7" />
                </svg>
                <span className="text-accent-bright">Copied</span>
              </>
            ) : copyStatus === 'failed' ? (
              <span className="text-amber-300">Copy failed</span>
            ) : (
              <>
                <svg viewBox="0 0 24 24" className="hidden sm:block h-3.5 w-3.5 text-fg-muted" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="9" y="9" width="11" height="11" rx="2" />
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                </svg>
                <span>Copy</span>
              </>
            )}
          </Button>
          <Button variant="text" onClick={onEditInManualMode} className="h-7 px-2 text-[11px] sm:text-[11.5px] whitespace-nowrap">
            <svg viewBox="0 0 24 24" className="hidden sm:block h-3.5 w-3.5 text-fg-muted" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m4 17 6-6-6-6M12 19h8" />
            </svg>
            <span>Edit in manual mode</span>
          </Button>
        </div>
      </div>
      <pre className="p-3 font-mono text-[11.5px] sm:text-xs leading-relaxed text-accent-bright tabular-nums whitespace-pre-wrap break-all">
        {command.split('\n').map((line, i) => (
          <div key={i}>
            {line.startsWith('#') ? (
              <span className="text-fg-muted">{line}</span>
            ) : (
              <>
                <span className="font-semibold text-accent-bright select-none">$ </span>
                {renderCommandTokens(line)}
              </>
            )}
          </div>
        ))}
      </pre>
    </section>
  );
};

export default CommandPreview;
