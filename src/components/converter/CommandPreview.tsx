import { useEffect, useRef, useState } from 'react';
import Button from '../ui/Button';

interface CommandPreviewProps {
  command: string;
  onEditInManualMode: () => void;
}

/** Live FFmpeg command preview card with Copy and "Edit in manual mode" actions. */
const CommandPreview = ({ command, onEditInManualMode }: CommandPreviewProps) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const copyCommand = () => {
    void navigator.clipboard?.writeText(command).then(() => {
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1500);
    }).catch(() => {});
  };

  return (
    <section aria-label="Command preview" className="mt-5 text-left rounded-xl bg-black/40 ring-1 ring-white/10 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <span className="text-xs font-medium text-slate-400">Command preview</span>
        <div className="flex items-center gap-1">
          <Button variant="text" onClick={copyCommand} className="px-2.5 py-0.5 text-xs">
            {copied ? 'Copied!' : 'Copy'}
          </Button>
          <Button variant="text" onClick={onEditInManualMode} className="px-2.5 py-0.5 text-xs">
            Edit in manual mode
          </Button>
        </div>
      </div>
      <pre className="font-mono text-xs text-slate-300 whitespace-pre-wrap break-all leading-relaxed">
        {command.split('\n').map((line, i) => (
          <div key={i}>
            {line.startsWith('#') ? (
              <span className="text-slate-500">{line}</span>
            ) : (
              <><span className="text-violet-300">$</span> {line}</>
            )}
          </div>
        ))}
      </pre>
    </section>
  );
};

export default CommandPreview;
