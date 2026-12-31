import React from 'react';
import ToggleSwitch from './ToggleSwitch';

interface SubsectionProps {
  title: string;
  children: React.ReactNode;
  className?: string;
  /** When provided, renders the subsection as an optional toggleable card collapsed while false. */
  enabled?: boolean;
  onToggle?: (enabled: boolean) => void;
}

/** A titled group of related settings within a step, e.g. a video's audio or size settings. */
const Subsection = ({ title, children, className = '', enabled = true, onToggle }: SubsectionProps) => {
  if (onToggle) {
    return (
      <section className={`mt-4 overflow-hidden rounded-xl border border-edge bg-surface-recessed text-left ${className}`}>
        <label className="flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 sm:px-4 select-none transition-colors hover:bg-surface-elevated/50">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-fg-secondary">{title}</span>
            <span className="shrink-0 rounded-md border border-edge bg-surface-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg-muted">
              Optional
            </span>
          </div>
          <ToggleSwitch checked={enabled} onChange={onToggle} ariaLabel={title} />
        </label>
        {enabled && (
          <div className="border-t border-edge-subtle p-3.5 sm:p-4 space-y-3">
            {children}
          </div>
        )}
      </section>
    );
  }

  return (
    <section className={`mt-4 rounded-xl border border-edge bg-surface-recessed p-3.5 sm:p-4 text-left space-y-3 ${className}`}>
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-fg-secondary">{title}</h3>
      {children}
    </section>
  );
};

export default Subsection;
