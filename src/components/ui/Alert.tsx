import React from 'react';

export type AlertSeverity = 'success' | 'info' | 'warning' | 'error';

const STYLES: Record<AlertSeverity, { box: string; icon: string; path: React.ReactNode }> = {
  success: {
    box: 'bg-accent/[0.09] border-accent-bright/35 text-fg',
    icon: 'text-accent-bright',
    path: <><circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.5 2.5L16 9.5" /></>,
  },
  info: {
    box: 'bg-accent/[0.07] border-accent-bright/25 text-fg',
    icon: 'text-accent-bright',
    path: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>,
  },
  warning: {
    box: 'bg-amber-500/[0.08] border-amber-400/25 text-amber-100',
    icon: 'text-amber-400',
    path: <><path d="M10.3 3.9 2.4 17.5A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4M12 17h.01" /></>,
  },
  error: {
    box: 'bg-red-500/[0.09] border-red-400/30 text-red-100',
    icon: 'text-red-400',
    path: <><circle cx="12" cy="12" r="9" /><path d="m15 9-6 6M9 9l6 6" /></>,
  },
};

/** A message box with an icon, coloured by severity. data-severity lets scripts find errors. */
const Alert = ({ severity, className = '', children }: {
  severity: AlertSeverity; className?: string; children: React.ReactNode;
}) => {
  const style = STYLES[severity];
  return (
    <div
      role="alert"
      data-severity={severity}
      className={`flex gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs sm:text-sm leading-relaxed text-left ${style.box} ${className}`}
    >
      <svg
        viewBox="0 0 24 24"
        className={`mt-0.5 h-4 w-4 shrink-0 ${style.icon}`}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {style.path}
      </svg>
      <div className="min-w-0 break-words">{children}</div>
    </div>
  );
};

export default Alert;
