interface ToggleSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel?: string;
  disabled?: boolean;
}

/** Accessible sliding toggle switch built on a native checkbox inside a <label>. */
const ToggleSwitch = ({ checked, onChange, ariaLabel, disabled }: ToggleSwitchProps) => (
  <span className="relative inline-flex shrink-0 items-center">
    <input
      type="checkbox"
      role="switch"
      aria-label={ariaLabel}
      checked={checked}
      disabled={disabled}
      onChange={event => onChange(event.target.checked)}
      className="peer sr-only"
    />
    <span className="h-5 w-9 rounded-full border border-edge-hover bg-ink transition-colors peer-checked:border-accent-bright/50 peer-checked:bg-accent peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent-bright peer-disabled:bg-disabled-bg peer-disabled:border-edge" />
    <span className="pointer-events-none absolute left-0.5 h-4 w-4 rounded-full bg-fg shadow-sm transition-transform peer-checked:translate-x-4 peer-checked:bg-on-accent" />
  </span>
);

export default ToggleSwitch;
