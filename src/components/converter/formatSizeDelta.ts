/** Format the percentage size change from input to output, e.g. "-76%" or "+12%", with badge classes. */
export const formatSizeDelta = (inputSize: number, outputSize: number): { label: string; className: string } | null => {
  if (inputSize <= 0) return null;
  const percent = Math.round(((outputSize - inputSize) / inputSize) * 100);
  if (percent < 0) return { label: `${percent}%`, className: 'bg-accent/12 text-accent-bright border-accent-bright/40' };
  if (percent > 0) return { label: `+${percent}%`, className: 'bg-amber-500/12 text-amber-300 border-amber-400/25' };
  return { label: '0%', className: 'bg-surface-elevated text-fg-secondary border-edge-hover' };
};
