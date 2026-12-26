export interface SelectFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** [value, label] pairs, or [value, label, group] to show the option under a group heading. */
  options: readonly (readonly [string, string] | readonly [string, string, string])[];
  helperText?: React.ReactNode;
  /** Kept for compatibility; selects now fill their container cleanly by default. */
  fullWidth?: boolean;
  disabled?: boolean;
  className?: string;
}

type Option = SelectFieldProps['options'][number];

/** Group consecutive options that share a group, keeping their order. Ungrouped options stay at the top level. */
const groupOptions = (options: readonly Option[]) => {
  const groups: { group?: string; options: Option[] }[] = [];
  for (const option of options) {
    const group = option[2];
    const last = groups[groups.length - 1];
    if (last && last.group === group) last.options.push(option);
    else groups.push({ group, options: [option] });
  }
  return groups;
};

const renderOption = ([optionValue, optionLabel]: Option) =>
  <option key={optionValue} value={optionValue}>{optionLabel}</option>;

/**
 * A labelled native <select>, which keeps the platform's own picker on phones and works
 * with the keyboard and screen readers out of the box.
 */
const SelectField = ({
  id,
  label,
  value,
  onChange,
  options,
  helperText,
  disabled,
  className = '',
}: SelectFieldProps) => (
  <div className={`text-left min-w-0 ${className}`}>
    <label htmlFor={id} className="mb-1.5 block text-xs font-medium text-fg-secondary">
      {label}
    </label>
    <select
      id={id}
      value={value}
      disabled={disabled}
      onChange={event => onChange(event.target.value)}
      aria-describedby={helperText ? `${id}-helper` : undefined}
      className="field field-select"
    >
      {groupOptions(options).map(({ group, options: grouped }, i) => group === undefined
        ? grouped.map(renderOption)
        : <optgroup key={`${group}-${i}`} label={group}>{grouped.map(renderOption)}</optgroup>)}
    </select>
    {helperText && (
      <p id={`${id}-helper`} className="mt-1.5 text-xs leading-relaxed text-fg-muted">
        {helperText}
      </p>
    )}
  </div>
);

export default SelectField;
