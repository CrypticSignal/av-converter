import React, { useId } from 'react';

export interface TextFieldProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'prefix'> {
  label: string;
  helperText?: React.ReactNode;
  /** Fixed text shown inside the field, before what's typed, e.g. "ffmpeg -i input.mp4". */
  prefix?: string;
  /** Classes for the wrapper, e.g. to set its width. */
  className?: string;
}

/** A text input with its label above it and optional help text below. */
const TextField = ({ label, helperText, prefix, className = '', id, required, ...inputProps }: TextFieldProps) => {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const helperId = `${inputId}-helper`;
  const input = (
    <input
      id={inputId}
      required={required}
      aria-describedby={helperText ? helperId : undefined}
      className={
        prefix
          ? 'min-w-0 w-full flex-none sm:flex-1 h-10 bg-transparent px-3 text-fg outline-none placeholder:text-fg-muted disabled:text-fg-disabled'
          : 'field'
      }
      {...inputProps}
    />
  );
  return (
    <div className={`text-left min-w-0 ${className}`}>
      <label htmlFor={inputId} className="mb-1.5 block text-xs font-medium text-fg-secondary">
        {label}{required && <span className="text-accent-bright" aria-hidden="true"> *</span>}
      </label>
      {prefix ? (
        // Terminal-style prefixed input that stacks prefix above input on narrow phones so typing has full width.
        <div
          className="flex flex-col sm:flex-row sm:items-center overflow-hidden rounded-lg border border-edge bg-terminal transition
            hover:border-edge-hover focus-within:border-accent-bright focus-within:ring-3 focus-within:ring-accent-bright/20
            has-disabled:bg-disabled-bg has-disabled:border-edge-subtle"
        >
          <span
            title={prefix}
            className="sm:max-w-[48%] shrink-0 truncate border-b sm:border-b-0 sm:border-r border-edge bg-surface-recessed px-3 py-2 sm:py-0 sm:h-10 sm:flex sm:items-center font-mono text-xs sm:text-sm text-accent-bright select-none"
          >
            {prefix}
          </span>
          {input}
        </div>
      ) : input}
      {helperText && (
        <div id={helperId} className="mt-1.5 text-xs leading-relaxed text-fg-muted">
          {helperText}
        </div>
      )}
    </div>
  );
};

export default TextField;
