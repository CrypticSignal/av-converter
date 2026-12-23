import React from 'react';

/** A titled group of related settings within a step, e.g. a video's audio or size settings. */
const Subsection = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="mt-5 rounded-2xl bg-white/[0.03] ring-1 ring-white/[0.06] px-4 pt-3 pb-2">
    <h3 className="text-left text-xs font-semibold uppercase tracking-wider text-slate-400">{title}</h3>
    {children}
  </section>
);

export default Subsection;
