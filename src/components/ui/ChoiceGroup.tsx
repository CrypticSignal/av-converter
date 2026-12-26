import React, { useId } from 'react';

export interface ChoiceGroupProps<T extends string> {
  /** The radio buttons' name. */
  name: string;
  /** Shown above (or beside, when inline) the choices, and used as the group's accessible name. */
  label?: string;
  /** The accessible name when no visible label is shown. */
  ariaLabel?: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly (readonly [T, React.ReactNode])[];
  /** Compact inline pill-track style (e.g. for Time/Frames or inline Yes/No). */
  compact?: boolean;
  /** Place label on the left and segmented control on the right in one compact row. */
  inline?: boolean;
  className?: string;
}

/**
 * A segmented control built from real radio inputs, so arrow keys, forms, Playwright selectors
 * and screen readers work natively without wrapping into awkward multi-row pill clusters.
 */
const ChoiceGroup = <T extends string>({
  name,
  label,
  ariaLabel,
  value,
  onChange,
  options,
  compact = false,
  inline = false,
  className = '',
}: ChoiceGroupProps<T>) => {
  const labelId = useId();
  const gridCols = options.length === 3 ? 'grid-cols-3' : options.length === 2 ? 'grid-cols-2' : 'grid-flow-col auto-cols-fr';

  const track = (
    <div
      className={`grid ${gridCols} gap-1 rounded-[10px] border border-edge bg-ink p-1 ${
        compact ? 'inline-grid' : 'w-full'
      }`}
    >
      {options.map(([optionValue, optionLabel]) => (
        <label
          key={optionValue}
          className={`relative flex cursor-pointer items-center justify-center rounded-[7px] border border-transparent text-center font-medium transition-all select-none
            ${compact ? 'h-7 px-3 text-xs whitespace-nowrap' : 'min-h-[34px] px-1.5 sm:px-3 py-1.5 text-[12px] sm:text-[13px] leading-tight'}
            text-fg-secondary hover:text-fg hover:bg-surface-elevated/70
            has-checked:bg-accent/12 has-checked:text-fg has-checked:border-accent-bright/40
            has-focus-visible:outline-2 has-focus-visible:outline-offset-1 has-focus-visible:outline-accent-bright
            has-disabled:cursor-not-allowed has-disabled:text-fg-disabled has-disabled:hover:bg-transparent
            has-disabled:has-checked:bg-disabled-bg has-disabled:has-checked:border-edge has-disabled:has-checked:text-fg-disabled`}
        >
          <input
            type="radio"
            name={name}
            value={optionValue}
            checked={value === optionValue}
            onChange={() => onChange(optionValue)}
            // Invisible, covering the whole segment so clicks and automated checks land directly on the input.
            className="peer absolute inset-0 m-0 cursor-pointer appearance-none rounded-[7px] opacity-0 disabled:cursor-not-allowed"
          />
          <span className={compact ? 'truncate' : 'text-balance leading-snug'}>{optionLabel}</span>
        </label>
      ))}
    </div>
  );

  if (inline && label) {
    return (
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        className={`flex items-center justify-between gap-3 py-1 ${className}`}
      >
        <div id={labelId} className="text-xs sm:text-[13px] font-medium text-fg-secondary text-left">
          {label}
        </div>
        {track}
      </div>
    );
  }

  return (
    <div
      role="radiogroup"
      aria-labelledby={label ? labelId : undefined}
      aria-label={label ? undefined : ariaLabel}
      className={`text-left ${className}`}
    >
      {label && (
        <div id={labelId} className="mb-1.5 text-xs font-medium text-fg-secondary">
          {label}
        </div>
      )}
      {track}
    </div>
  );
};

export default ChoiceGroup;
