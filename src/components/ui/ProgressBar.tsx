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
  className = 'mt-2.5 h-1.5',
  barClassName = '',
}: ProgressBarProps) => (
  <div
    role="progressbar"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={percent === undefined ? undefined : Math.round(percent)}
    className={`overflow-hidden rounded-full bg-[#1C2620] ${className}`}
  >
    <div
      className={`h-full rounded-full bg-accent ${barClassName} ${
        percent === undefined ? 'progress-indeterminate w-2/5' : 'transition-[width] duration-300 ease-out'
      }`}
      style={percent === undefined ? undefined : { width: `${Math.min(100, Math.max(0, percent))}%` }}
    />
  </div>
);

export default ProgressBar;
