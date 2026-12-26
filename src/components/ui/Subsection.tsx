import React from 'react';

/** A titled group of related settings within a step, e.g. a video's audio or size settings. */
const Subsection = ({ title, children, className = '' }: { title: string; children: React.ReactNode; className?: string }) => (
  <section className={`mt-4 rounded-xl border border-edge bg-surface-recessed p-3.5 sm:p-4 text-left space-y-3 ${className}`}>
    <h3 className="text-[11px] font-semibold uppercase tracking-wider text-fg-secondary">{title}</h3>
    {children}
  </section>
);

export default Subsection;
