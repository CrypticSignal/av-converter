import type { FormatSettings, ImageFormat, SetSetting } from '../../config/formats';
import { DimensionFields } from './DimensionFields';
import LabeledSlider from '../ui/LabeledSlider';
import SelectField from '../ui/SelectField';
import SettingNote from '../ui/SettingNote';
import Subsection from '../ui/Subsection';

const IMAGE_FORMAT_OPTIONS: readonly (readonly [ImageFormat, string])[] = [
  ['webp', 'WebP (.webp)'],
  ['png', 'PNG (.png)'],
  ['jpg', 'JPEG (.jpg)'],
  ['gif', 'GIF (.gif)'],
];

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
    <div className="space-y-3">
      {isLossy ? (
        <div className="space-y-1.5">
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
        </div>
      ) : (
        <SettingNote variant="callout" tone="neutral">
          {settings.imageFormat === 'png'
            ? 'PNG is lossless, so it has no quality setting.'
            : 'GIF uses an optimized 256-colour palette.'}
        </SettingNote>
      )}

      <Subsection title="Size">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <DimensionFields
            idPrefix="image"
            settings={settings}
            set={set}
            widthPlaceholder="e.g. 800"
            heightPlaceholder="e.g. 600"
          />
        </div>
        <SettingNote>
          Set only the width or the height (or 50% / 25%) to keep the image&apos;s aspect ratio; setting both can stretch it.
        </SettingNote>
      </Subsection>
    </div>
  );
};
