import ChoiceGroup from './ChoiceGroup';

interface YesNoRadioProps {
  name: string;
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  yesLabel?: string;
  noLabel?: string;
  /** Render label on the left with a compact 2-way segmented control on the right. */
  inline?: boolean;
  className?: string;
}

/** A labelled pair of radio buttons, with the values "yes" and "no". */
const YesNoRadio = ({
  name,
  label,
  value,
  onChange,
  yesLabel = 'Yes',
  noLabel = 'No',
  inline = false,
  className = '',
}: YesNoRadioProps) => (
  <ChoiceGroup
    name={name}
    label={label}
    value={value ? 'yes' : 'no'}
    onChange={newValue => onChange(newValue === 'yes')}
    options={[['yes', yesLabel], ['no', noLabel]]}
    compact={inline}
    inline={inline}
    className={className}
  />
);

export default YesNoRadio;
