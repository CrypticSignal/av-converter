interface ProgressBarProps {
  percent?: number;
  label?: string;
  className?: string;
  barClassName?: string;
}

/** An accessible progress bar: filled to `percent`, or a sliding stripe when indeterminate. */
const ProgressBar = ({
  percent,
  label = 'Operation progress',
  className = 'mt-3 h-2',
  barClassName = 'shadow-[0_0_12px_rgba(139,92,246,0.6)]',
}: ProgressBarProps) => (
  <div
    role="progressbar"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={percent === undefined ? undefined : Math.round(percent)}
    className={`overflow-hidden rounded-full bg-white/[0.08] ${className}`}
  >
    <div
      className={`h-full rounded-full bg-linear-to-r from-violet-500 to-cyan-400 ${barClassName} ${
        percent === undefined ? 'progress-indeterminate w-2/5' : 'transition-[width] duration-300 ease-out'
      }`}
      style={percent === undefined ? undefined : { width: `${Math.min(100, Math.max(0, percent))}%` }}
    />
  </div>
);

export default ProgressBar;
