import type { FormatSettings, SetSetting } from '../../config/formats';
import SelectField from '../ui/SelectField';
import TextField from '../ui/TextField';

/** Frame rate and size presets: original, percentage scales, common values, and custom input. */
export const withPresets = (values: string[], unit: string) => [
  ['original', 'Original'] as const,
  ['50%', '50% (half)'] as const,
  ['25%', '25% (quarter)'] as const,
  ...values.map(value => [value, `${value} ${unit}`] as const),
  ['custom', 'Custom…'] as const,
];

export const FPS_OPTIONS = withPresets(['60', '50', '30', '25', '24', '15', '12', '10', '5'], 'fps');
export const WIDTH_OPTIONS = withPresets(['3840', '2560', '1920', '1280', '1024', '854', '640', '480', '320'], 'px');
export const HEIGHT_OPTIONS = withPresets(['2160', '1440', '1080', '720', '576', '480', '360', '240'], 'px');

interface PresetSelectWithCustomProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly (readonly [string, string])[];
  customLabel: string;
  customValue: string;
  onCustomChange: (value: string) => void;
  min: string;
  max?: string;
  step: string;
  placeholder: string;
}

/** A preset dropdown that reveals a numeric custom input when "Custom…" is chosen. */
export const PresetSelectWithCustom = ({
  id,
  label,
  value,
  onChange,
  options,
  customLabel,
  customValue,
  onCustomChange,
  min,
  max,
  step,
  placeholder,
}: PresetSelectWithCustomProps) => (
  <div className="space-y-2 min-w-0">
    <SelectField id={id} label={label} value={value} onChange={onChange} options={options} />
    {value === 'custom' && (
      <TextField
        id={`${id}_custom`}
        label={customLabel}
        type="number"
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        value={customValue}
        onChange={e => onCustomChange(e.target.value)}
        className="[&_input]:font-mono [&_input]:tabular-nums"
      />
    )}
  </div>
);

interface DimensionFieldsProps {
  idPrefix: 'video' | 'image';
  settings: FormatSettings;
  set: SetSetting;
  widthPlaceholder?: string;
  heightPlaceholder?: string;
}

/** Width and Height preset/custom controls shared by VideoSettings and ImageSettings. */
export const DimensionFields = ({
  idPrefix,
  settings,
  set,
  widthPlaceholder = 'e.g. 720',
  heightPlaceholder = 'e.g. 540',
}: DimensionFieldsProps) => (
  <>
    <PresetSelectWithCustom
      id={`${idPrefix}_width`}
      label="Width"
      value={settings.videoWidth}
      onChange={value => set('videoWidth', value)}
      options={WIDTH_OPTIONS}
      customLabel="Custom width (px)"
      customValue={settings.videoWidthCustom}
      onCustomChange={value => set('videoWidthCustom', value)}
      min="2"
      step="2"
      placeholder={widthPlaceholder}
    />
    <PresetSelectWithCustom
      id={`${idPrefix}_height`}
      label="Height"
      value={settings.videoHeight}
      onChange={value => set('videoHeight', value)}
      options={HEIGHT_OPTIONS}
      customLabel="Custom height (px)"
      customValue={settings.videoHeightCustom}
      onCustomChange={value => set('videoHeightCustom', value)}
      min="2"
      step="2"
      placeholder={heightPlaceholder}
    />
  </>
);
