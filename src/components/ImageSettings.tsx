import type { FormatSettings, ImageFormat, SetSetting } from '../formats';
import LabeledSlider from './LabeledSlider';
import SelectField from './SelectField';
import SettingNote from './SettingNote';
import TextField from './TextField';

const IMAGE_FORMAT_OPTIONS: readonly (readonly [ImageFormat, string])[] = [
  ['webp', 'WebP (.webp)'],
  ['png', 'PNG (.png)'],
  ['jpg', 'JPEG (.jpg)'],
  ['gif', 'GIF (.gif)'],
];

const withPresets = (values: string[], unit: string) => [
  ['original', 'Original'] as const,
  ['50%', '50% (half)'] as const,
  ['25%', '25% (quarter)'] as const,
  ...values.map(value => [value, `${value} ${unit}`] as const),
  ['custom', 'Custom…'] as const,
];
const WIDTH_OPTIONS = withPresets(['3840', '2560', '1920', '1280', '1024', '854', '640', '480', '320'], 'px');
const HEIGHT_OPTIONS = withPresets(['2160', '1440', '1080', '720', '576', '480', '360', '240'], 'px');

interface Props {
  settings: FormatSettings;
  set: SetSetting;
}

/** Output image format picker (WebP, PNG, JPEG, GIF). */
export const ImageFormatPicker = ({ settings, set }: Props) => (
  <SelectField
    id="image_format"
    label="Image format"
    value={settings.imageFormat}
    onChange={value => set('imageFormat', value as ImageFormat)}
    options={IMAGE_FORMAT_OPTIONS}
  />
);

/** Quality and resize controls for image conversion and video frame capture. */
export const ImageEncoderSettings = ({ settings, set }: Props) => {
  const isLossy = settings.imageFormat === 'jpg' || settings.imageFormat === 'webp';
  return (
    <>
      {isLossy ? (
        <>
          <LabeledSlider
            id="image_quality"
            label="Quality"
            unit="%"
            value={settings.imageQuality}
            onChange={value => set('imageQuality', value)}
            min={1}
            max={100}
            step={1}
          />
          <SettingNote>
            Higher quality keeps more detail at the expense of a larger file size. 80% to 90% is usually a good balance.
          </SettingNote>
        </>
      ) : (
        <SettingNote>
          {settings.imageFormat === 'png'
            ? 'PNG is lossless, so it has no quality setting.'
            : 'GIF uses an optimized 256-colour palette.'}
        </SettingNote>
      )}

      <section className="mt-5 rounded-2xl bg-white/[0.03] ring-1 ring-white/[0.06] px-4 pt-3 pb-2">
        <h3 className="text-left text-xs font-semibold uppercase tracking-wider text-slate-400">Size</h3>
        <SelectField
          id="image_width"
          label="Width"
          value={settings.videoWidth}
          onChange={value => set('videoWidth', value)}
          options={WIDTH_OPTIONS}
        />
        {settings.videoWidth === 'custom' && (
          <TextField
            id="image_width_custom"
            label="Custom width (px)"
            type="number"
            min="2"
            step="2"
            placeholder="e.g. 800"
            value={settings.videoWidthCustom}
            onChange={e => set('videoWidthCustom', e.target.value)}
            className="mx-auto my-3 max-w-80"
          />
        )}
        <SelectField
          id="image_height"
          label="Height"
          value={settings.videoHeight}
          onChange={value => set('videoHeight', value)}
          options={HEIGHT_OPTIONS}
        />
        {settings.videoHeight === 'custom' && (
          <TextField
            id="image_height_custom"
            label="Custom height (px)"
            type="number"
            min="2"
            step="2"
            placeholder="e.g. 600"
            value={settings.videoHeightCustom}
            onChange={e => set('videoHeightCustom', e.target.value)}
            className="mx-auto my-3 max-w-80"
          />
        )}
        <SettingNote>
          Set only the width or the height (or 50% / 25%) to keep the image&apos;s aspect ratio; setting both can stretch it.
        </SettingNote>
      </section>
    </>
  );
};
