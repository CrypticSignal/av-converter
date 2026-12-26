import React from 'react';

type Variant = 'primary' | 'outline' | 'text';

const BASE =
  'inline-flex items-center justify-center gap-2 rounded-lg font-medium transition cursor-pointer '
  + 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-bright '
  + 'disabled:cursor-not-allowed';

/** The classes for each kind of button. Also used by FileInput, whose button is a <label>. */
export const BUTTON_CLASSES: Record<Variant, string> = {
  // Primary solid phosphor-green CTA with dark carbon text and restrained hover edge glow.
  primary: `${BASE} h-10 px-5 text-sm font-semibold text-on-accent bg-accent border border-accent-bright/40 `
    + 'hover:bg-accent-hover hover:shadow-[0_0_0_1px_rgba(74,222,128,0.45),0_2px_10px_-2px_rgba(34,197,94,0.28)] '
    + 'active:bg-accent-active active:shadow-none '
    + 'disabled:bg-disabled-bg disabled:text-fg-disabled disabled:border-edge disabled:shadow-none',
  // Secondary bordered button, e.g. Cancel, Change file, Use as input.
  outline: `${BASE} h-9 px-3.5 text-xs sm:text-sm text-fg bg-surface-elevated border border-edge `
    + 'hover:bg-[#1B241E] hover:border-edge-hover hover:text-white '
    + 'disabled:bg-disabled-bg disabled:text-fg-disabled disabled:border-edge-subtle disabled:hover:bg-disabled-bg disabled:hover:border-edge-subtle',
  // Quiet inline action, e.g. "Copy", "Reset", "Set start here".
  text: `${BASE} px-2.5 py-1 text-xs text-fg-secondary hover:bg-surface-elevated hover:text-fg `
    + 'disabled:text-fg-disabled disabled:hover:bg-transparent',
};

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
}

/** A button in one of the app's styles. It's type="button" unless a type is given. */
const Button = ({ variant = 'primary', type = 'button', className = '', ...props }: ButtonProps) => (
  <button type={type} className={`${BUTTON_CLASSES[variant]} ${className}`} {...props} />
);

export default Button;
