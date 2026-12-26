import React from 'react';

interface SettingNoteProps {
  children: React.ReactNode;
  /** Use 'callout' for contextual encoder/compatibility notices positioned near dropdowns. */
  variant?: 'inline' | 'callout';
  tone?: 'neutral' | 'info' | 'warning';
  className?: string;
}

const CALLOUT_TONES: Record<NonNullable<SettingNoteProps['tone']>, { box: string; icon: string }> = {
  neutral: {
    box: 'border-edge bg-surface-recessed text-fg-secondary',
    icon: 'text-fg-muted',
  },
  info: {
    box: 'border-accent-bright/30 bg-accent/[0.08] text-fg',
    icon: 'text-accent-bright',
  },
  warning: {
    box: 'border-amber-400/25 bg-amber-500/[0.08] text-amber-100/90',
    icon: 'text-amber-400',
  },
};

/** A short explanation or compact tinted contextual callout shown alongside an encoder setting. */
const SettingNote = ({ children, variant = 'inline', tone = 'info', className = '' }: SettingNoteProps) => {
  if (variant === 'callout') {
    const styles = CALLOUT_TONES[tone];
    return (
      <div className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-left text-xs leading-relaxed ${styles.box} ${className}`}>
        <svg
          viewBox="0 0 24 24"
          className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${styles.icon}`}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {tone === 'warning' ? (
            <><path d="M10.3 3.9 2.4 17.5A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4M12 17h.01" /></>
          ) : (
            <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>
          )}
        </svg>
        <p className="min-w-0">{children}</p>
      </div>
    );
  }

  return (
    <p className={`text-left text-xs leading-relaxed text-fg-muted ${className}`}>
      {children}
    </p>
  );
};

export default SettingNote;
