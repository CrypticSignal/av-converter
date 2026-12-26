import { useEffect, useRef } from 'react';
import { DEFAULT_SETTINGS, type FormatSettings, type SetSetting } from '../config/formats';
import {
  defaultVideoAudioOf,
  usesOriginalContainer,
  videoContainerOf,
  type OriginalContainer,
} from '../config/videoEncoders';

/**
 * Picking a container sets the audio to its default: not re-encoded when keeping the input's
 * original container (unless it forbids audio copy) or for MKV and NUT, which hold almost any
 * audio format, else re-encoded (defaulting to AAC where supported). A choice to remove the
 * audio is kept. Switching the output type to Video counts as picking its container.
 */
export const useVideoAudioDefault = (
  settings: FormatSettings,
  setSetting: SetSetting,
  originalContainer?: OriginalContainer,
) => {
  const isVideoOutput = settings.outputType === 'video';
  const resolvedContainer = videoContainerOf(settings, originalContainer);
  const keepsOriginalContainer = usesOriginalContainer(settings, originalContainer);
  const defaultAudioMode = defaultVideoAudioOf(settings, originalContainer);
  const containerKey = isVideoOutput
    ? (keepsOriginalContainer ? `original:${resolvedContainer}` : resolvedContainer)
    : '';
  const previousContainerKeyRef = useRef(containerKey);

  useEffect(() => {
    if (previousContainerKeyRef.current === containerKey) return;
    previousContainerKeyRef.current = containerKey;
    if (isVideoOutput && settings.videoAudio !== 'none') {
      setSetting('videoAudio', defaultAudioMode);
      if (defaultAudioMode === 'encode') {
        setSetting('videoAudioFormat', DEFAULT_SETTINGS.videoAudioFormat);
      }
    }
  }, [containerKey, isVideoOutput, defaultAudioMode, settings.videoAudio, setSetting]);
};
