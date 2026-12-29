/**
 * The converter page. The user picks a file and either a format with its settings, or types
 * their own FFmpeg command. FFmpeg (compiled to WebAssembly) then converts the file inside
 * the browser and the result is downloaded. Nothing is uploaded to a server.
 *
 * The formats and their settings are defined in src/config/formats.tsx; this page composes the
 * converter steps and coordinates file probing, previewing, and conversion via focused hooks.
 */
import React, { lazy, Suspense, useState, useRef, useEffect, useCallback, useMemo } from 'react';
import type { ConvertedFile } from '../ffmpeg/convertFile';
import OperationStatus from '../components/OperationStatus';
import { formatBytes, formatDecimalBytes } from '../utils/progress';
import {
  allowsAllAudioTracks,
  buildConversionArgs,
  videoHasAudio,
  type AudioTrack,
  type CropRect,
  type MultiPassPlan,
  type Trim,
} from '../ffmpeg/createFFmpegArgs';
import { extractManualTail, manualCommandArgs, videoThreadArgs } from '../ffmpeg/manualCommand';
import { estimateOutputBytes, estimateUnconstrainedCrfBytes } from '../ffmpeg/estimateOutputSize';
import { extensionOf, withoutExtension } from '../utils/filename';
import type { StreamInfo } from '../ffmpeg/probeFile';
import { isImageFile, isVideoFile } from '../utils/fileType';
import { isHeifFile } from '../utils/heif';
import { freeOutputSpace, removeAbandonedOutputs } from '../ffmpeg/outputStorage';
import { buildCutPoints, snapTrimToCutPoints } from '../ffmpeg/trimUtils';
import { formatConversionCommand, useConversion } from '../hooks/useConversion';
import { useFallbackVideoPreview } from '../hooks/useFallbackVideoPreview';
import { useFFmpegWorker } from '../hooks/useFFmpegWorker';
import { useMediaProbe } from '../hooks/useMediaProbe';
import { useVideoAudioDefault } from '../hooks/useVideoAudioDefault';
import CommandPreview from '../components/converter/CommandPreview';
import ConversionProgressModal from '../components/converter/ConversionProgressModal';
import MediaInfoPanel from '../components/converter/MediaInfoPanel';
import OutputPreview from '../components/converter/OutputPreview';
import { FORMATS, type Codec, type FormatSettings, type SetSetting } from '../config/formats';
import { defaultSettingsForFile, originalContainerOf, videoEncoderOf, type OriginalContainer } from '../config/videoEncoders';
import { ImageEncoderSettings, ImageFormatPicker } from '../components/converter/ImageSettings';
import { VideoEncoderSettings, VideoFormatPicker } from '../components/converter/VideoSettings';
// General Components
import Alert from '../components/ui/Alert';
import Button from '../components/ui/Button';
import ChoiceGroup from '../components/ui/ChoiceGroup';
import DownmixControl from '../components/converter/DownmixControl';
import FileInput from '../components/converter/FileInput';
import type { ElementMediaMeta } from '../components/converter/MediaEditor';
import SelectField from '../components/ui/SelectField';
import TextField from '../components/ui/TextField';
import YesNoRadio from '../components/ui/YesNoRadio';
// Images
import ffmpegLogo from '../images/ffmpeg-25.png';
import webAssemblyLogo from '../images/webassembly-25.png';

const MediaEditor = lazy(() => import('../components/converter/MediaEditor'));

/**
 * The device's RAM in GB, roughly: browsers round it to a power of two and cap it.
 * Only Chrome and Edge report it (undefined elsewhere).
 */
const deviceMemoryGB = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;

/** An audio track's name in the track picker, e.g. "Stream 1 (aac) — eng, 48000 Hz, 5.1". */
const formatTrackLabel = (stream: StreamInfo) =>
  `Stream ${stream.index}`
  + (stream.codec ? ` (${stream.codec})` : '')
  + (stream.details.length ? ` — ${stream.details.join(', ')}` : '');

/** Sum positive stream bitrates, or undefined if any stream lacks a known bitrate. */
const sumStreamBitrates = (streams: readonly StreamInfo[]): number | undefined => {
  if (streams.length === 0) return undefined;
  let total = 0;
  for (const stream of streams) {
    if (!stream.bitrate || stream.bitrate <= 0) return undefined;
    total += stream.bitrate;
  }
  return total;
};

/** A numbered step in the converter card. */
const Step = ({ stepNumber, title, children }: { stepNumber: number; title: string; children: React.ReactNode }) => (
  <section className="py-4 sm:py-5 first:pt-0 border-b border-edge-subtle last:border-b-0">
    <h2 className="mb-3 flex items-center gap-2.5 text-left text-sm font-semibold tracking-tight text-fg">
      <span className="grid h-5.5 w-5.5 shrink-0 place-items-center rounded-md border border-edge bg-surface-elevated font-mono text-[11px] font-semibold text-fg-secondary tabular-nums">
        {stepNumber}
      </span>
      <span>{title}</span>
    </h2>
    {children}
  </section>
);

const ConverterPage = (): React.JSX.Element => {
  // ---------------------------------------------------------------------------
  // Format & per-file editing state.
  // ---------------------------------------------------------------------------

  // The chosen audio format (e.g. 'MP3') and every format's settings (see FormatSettings).
  const [audioCodec, setAudioCodec] = useState<Codec>('MP3');
  const [settings, setSettings] = useState<FormatSettings>(() => defaultSettingsForFile());

  // Selected input file, output filename stem, and per-file editing choices.
  const [inputFile, setInputFile] = useState<File | undefined>(undefined);
  const [outputName, setOutputName] = useState('');
  const [selectedAudioTrack, setSelectedAudioTrack] = useState<AudioTrack | null>(null);
  // Whether the optional preview/trim/crop/rotate section is enabled for this file (opt-in so
  // media previews and fallback transcoding only run when the user wants to trim/crop/rotate).
  const [isEditorEnabled, setIsEditorEnabled] = useState(false);
  // Whether the optional "Frame rate and size" video section is enabled (off by default so
  // original frame rate and dimensions are preserved unless the user opts in).
  const [isFrameRateAndSizeEnabled, setIsFrameRateAndSizeEnabled] = useState(false);
  const isEditorVisibleRef = useRef(false);
  const [trim, setTrim] = useState<Trim | null>(null);
  const [useIdrFrames, setUseIdrFrames] = useState(false);
  const useIdrFramesRef = useRef(false);
  const [crop, setCrop] = useState<CropRect | null>(null);
  const [rotate, setRotate] = useState(0);
  const [frameTime, setFrameTime] = useState(0);
  // Fallback duration/dimensions read by the browser's preview element when ffprobe fails or hasn't finished.
  const [elementMediaMeta, setElementMediaMeta] = useState<ElementMediaMeta>({});

  // Manual mode: the user types everything after `ffmpeg -i <input>` themselves.
  const [manualCommandInput, setManualCommandInput] = useState('');
  const [isManualMode, setIsManualMode] = useState(false);
  const isManualModeRef = useRef(false);
  const [isConversionModalOpen, setIsConversionModalOpen] = useState(false);

  // Shared FFmpeg worker and focused lifecycle hooks.
  const { ffmpegRef, getFFmpeg, terminateWorker } = useFFmpegWorker();
  const {
    alert,
    setAlert,
    runningCommand,
    setRunningCommand,
    isConverting,
    isConvertingRef,
    progress,
    logs,
    convertedOutput,
    clearConvertedOutput,
    cancelConversion,
    flushPendingCancel,
    startConversion,
    teardownConversion,
    discardChainedInput,
    promoteOutputToInput,
  } = useConversion({ ffmpegRef, getFFmpeg, terminateWorker });

  const {
    probeState,
    mediaInfo,
    idrProbeState,
    probedDurationRef,
    resetProbe,
    cancelIdrProbe,
    abortIdrProbe,
    hasPendingIdrProbe,
    waitForIdrProbe,
    probeMediaFile,
    probeIdrKeyframes,
    decodeHeifImage,
  } = useMediaProbe({ ffmpegRef, getFFmpeg, terminateWorker });

  const {
    fallbackPreview,
    isPreviewRunning,
    waitForPreview,
    hasPendingPreview,
    startFallbackPreview,
    abortPreview,
    abortPendingPreview,
    resetPreview,
    teardownPreview,
    handleNativePreviewError,
    handleFallbackPreviewError,
    handleFileProbeSucceeded,
    handleFileProbeFailed,
  } = useFallbackVideoPreview({
    ffmpegRef,
    getFFmpeg,
    terminateWorker,
    isConvertingRef,
    isManualModeRef,
    isEditorVisibleRef,
    waitForIdrProbe,
  });

  // Tear down any active preview and worker when leaving the page.
  useEffect(() => {
    getFFmpeg();
    return () => {
      teardownPreview();
      teardownConversion();
    };
  }, [getFFmpeg, teardownPreview, teardownConversion]);

  // Reflect route and live conversion progress in the browser tab title.
  useEffect(() => {
    if (isConverting) {
      const pct = progress.percent !== undefined ? `${Math.round(progress.percent)}% — ` : '';
      document.title = `${pct}${progress.stage} | AV Converter`;
    } else {
      document.title = 'AV Converter';
    }
  }, [isConverting, progress.percent, progress.stage]);

  // Remaining browser storage for disk-backed outputs (used only for the memory warning).
  const [availableDiskSpaceBytes, setAvailableDiskSpaceBytes] = useState(0);
  useEffect(() => {
    void removeAbandonedOutputs();
    void freeOutputSpace().then(setAvailableDiskSpaceBytes);
  }, []);

  // ---------------------------------------------------------------------------
  // Derived values for the current file and settings.
  // ---------------------------------------------------------------------------

  const inputFilename = inputFile?.name ?? '';
  const audioFormat = FORMATS[audioCodec];
  const isImageInput = inputFile !== undefined && isImageFile(inputFile);
  const isImageOutput = settings.outputType === 'image';
  const isVideoOutput = settings.outputType === 'video';
  const isAudioOutput = settings.outputType === 'audio';
  const audioStreams = useMemo(
    () => (mediaInfo ? mediaInfo.streams.filter(stream => stream.type === 'audio') : []),
    [mediaInfo],
  );
  const videoStream = mediaInfo?.streams.find(stream => stream.type === 'video');
  // False when ffprobe found no video stream: then "Keep the video" isn't offered and the
  // conversion behaves as if "I want an audio file" is selected.
  const hasVideoStream = !(mediaInfo && !videoStream);
  const isVideoInput = !isImageInput && Boolean(inputFile && (videoStream !== undefined || (hasVideoStream && isVideoFile(inputFile))));
  const originalContainer: OriginalContainer | undefined = isVideoInput ? (originalContainerOf(inputFile?.name) ?? 'unknown') : undefined;
  const keepsVideo = Boolean(audioFormat.keepVideo && settings.isKeepVideo && hasVideoStream);
  const effectiveSettings = useMemo<FormatSettings>(() => ({
    ...settings,
    ...(!hasVideoStream && settings.isKeepVideo ? { isKeepVideo: false } : {}),
    ...(isVideoOutput && !isFrameRateAndSizeEnabled
      ? { videoFps: 'original', videoWidth: 'original', videoHeight: 'original' }
      : {}),
  }), [settings, hasVideoStream, isVideoOutput, isFrameRateAndSizeEnabled]);
  const canKeepAllAudioTracks = allowsAllAudioTracks(
    audioCodec,
    effectiveSettings,
    isVideoOutput && !isVideoInput ? undefined : inputFile?.name,
  );

  // Warn when writing a full video output (Audio + Keep video, or Video mode) on a file larger
  // than both disk quota and ~1/4 of device RAM.
  const isLargeForDeviceMemory = !isManualMode && inputFile !== undefined
    && ((isAudioOutput && keepsVideo) || isVideoOutput)
    && inputFile.size > availableDiskSpaceBytes
    && deviceMemoryGB !== undefined && inputFile.size > deviceMemoryGB * 1024 ** 3 / 4;

  const effectiveAudioTrack: AudioTrack = selectedAudioTrack === 'all' && !canKeepAllAudioTracks ? 0
    : selectedAudioTrack ?? (isAudioOutput && audioFormat.allAudioTracks ? 'all' : 0);

  const hasEditorStep = inputFile !== undefined;
  const isFrameCaptureMode = isImageOutput && !isImageInput && hasVideoStream;
  const isEditorVisible = isEditorEnabled || isFrameCaptureMode;
  useEffect(() => {
    isEditorVisibleRef.current = isEditorVisible;
  }, [isEditorVisible]);

  const canTransformMedia = (isImageOutput || (isVideoOutput && videoEncoderOf(settings) !== 'copy'))
    && (isImageInput || hasVideoStream);
  const canUseIdrMode = !isFrameCaptureMode && !isImageInput && hasVideoStream && (isVideoOutput || keepsVideo);
  const isIdrModeActive = isEditorVisible && canUseIdrMode && useIdrFrames;
  // Strip IDR-only flags when IDR mode isn't active (e.g. switched to audio-only output).
  const effectiveTrim = useMemo<Trim | undefined>(
    () => (hasEditorStep && isEditorVisible && trim
      ? (isIdrModeActive ? trim : { start: trim.start, end: trim.end })
      : undefined),
    [hasEditorStep, isEditorVisible, trim, isIdrModeActive],
  );
  const effectiveCrop = isEditorVisible && canTransformMedia ? crop : null;
  const effectiveRotate = isEditorVisible && canTransformMedia ? rotate : 0;

  const editorMediaKind: 'video' | 'audio' | 'image' = isImageInput
    ? 'image'
    : isVideoInput
      ? 'video'
      : 'audio';
  const editorToggleLabel = isImageInput
    ? 'Crop or rotate this image'
    : canTransformMedia
      ? 'Trim, crop, or rotate this video'
      : editorMediaKind === 'video'
        ? 'Trim this video'
        : 'Trim this audio';
  const outputHasAudio = isAudioOutput || (isVideoOutput && videoHasAudio(settings, originalContainer));
  const outputTypeOptions: readonly (readonly ['audio' | 'video' | 'image', string])[] = isImageInput
    ? [['image', 'Image']]
    : inputFile && !hasVideoStream
      ? [['audio', 'Audio'], ['video', 'Video']]
      : [['audio', 'Audio'], ['video', 'Video'], ['image', inputFile ? 'Image (frame)' : 'Image']];

  const updateSetting = useCallback<SetSetting>(
    (key, value) => setSettings(previous => ({ ...previous, [key]: value })),
    [],
  );

  // Picking a video container sets its default audio handling.
  useVideoAudioDefault(settings, updateSetting, originalContainer);

  const selectedAudioStreams = useMemo(
    () => (effectiveAudioTrack === 'all'
      ? audioStreams
      : audioStreams[effectiveAudioTrack] ? [audioStreams[effectiveAudioTrack]] : []),
    [effectiveAudioTrack, audioStreams],
  );
  const hasProbedAudioStream = mediaInfo ? audioStreams.length > 0 : undefined;
  const selectedAudioBitrate = useMemo(() => sumStreamBitrates(selectedAudioStreams), [selectedAudioStreams]);
  const inputAudioBitrate = useMemo(() => sumStreamBitrates(audioStreams), [audioStreams]);
  const outputAudioTracks = selectedAudioStreams.length > 0 ? selectedAudioStreams.length : 1;
  const effectiveDuration = mediaInfo?.duration ?? elementMediaMeta.duration;
  const effectiveWidth = videoStream?.width ?? elementMediaMeta.width;
  const effectiveHeight = videoStream?.height ?? elementMediaMeta.height;
  const activeClipDuration = effectiveTrim
    ? Math.max(0.1, effectiveTrim.end - effectiveTrim.start)
    : effectiveDuration;

  const handleElementMediaMeta = useCallback((meta: ElementMediaMeta) => {
    setElementMediaMeta(previous => {
      const nextDuration = meta.duration ?? previous.duration;
      const nextWidth = meta.width ?? previous.width;
      const nextHeight = meta.height ?? previous.height;
      if (
        nextDuration === previous.duration
        && nextWidth === previous.width
        && nextHeight === previous.height
      ) {
        return previous;
      }
      return { duration: nextDuration, width: nextWidth, height: nextHeight };
    });
  }, []);

  /** Shared argument builder used by both the live command preview and actual conversion. */
  const buildArgsForFile = useCallback((targetFile: File, targetOutputName: string) =>
    buildConversionArgs({
      inputFilename: targetFile.name,
      codec: audioCodec,
      settings: effectiveSettings,
      outputName: targetOutputName,
      audioTrack: effectiveAudioTrack,
      isImageInput,
      frameCaptureMode: isFrameCaptureMode,
      frameTime,
      threadArgs: videoThreadArgs(),
      trim: effectiveTrim,
      edits: {
        crop: effectiveCrop,
        rotate: effectiveRotate,
        width: effectiveWidth,
        height: effectiveHeight,
        fps: videoStream?.fps,
        duration: effectiveDuration,
        hasAudioStream: hasProbedAudioStream,
        audioBitrate: selectedAudioBitrate,
        outputAudioTracks,
      },
    }), [
    audioCodec,
    effectiveSettings,
    effectiveAudioTrack,
    isImageInput,
    isFrameCaptureMode,
    frameTime,
    effectiveTrim,
    effectiveCrop,
    effectiveRotate,
    effectiveWidth,
    effectiveHeight,
    videoStream?.fps,
    effectiveDuration,
    hasProbedAudioStream,
    selectedAudioBitrate,
    outputAudioTracks,
  ]);

  // Live FFmpeg command preview computed reactively from the current UI settings.
  const commandPreview = useMemo(() => {
    if (!inputFile || isManualMode || !outputName.trim()) return null;
    try {
      const result = buildArgsForFile(inputFile, outputName.trim());
      return {
        args: result.ffmpegArgs,
        multiPass: result.multiPass,
        outputFilename: result.outputFilename,
        command: formatConversionCommand(result.ffmpegArgs, result.multiPass),
      };
    } catch {
      return null;
    }
  }, [inputFile, isManualMode, outputName, buildArgsForFile]);

  // Rough output size estimate shown near the output filename as settings change.
  const estimateInput = useMemo(() => (inputFile && !isManualMode
    ? {
        fileSize: inputFile.size,
        codec: audioCodec,
        settings: effectiveSettings,
        hasVideoStream,
        isImageInput,
        originalContainer,
        hasAudioStream: hasProbedAudioStream,
        audioBitrate: selectedAudioBitrate,
        inputAudioBitrate,
        outputAudioTracks,
        duration: effectiveDuration,
        width: effectiveWidth,
        height: effectiveHeight,
        fps: videoStream?.fps,
        trim: hasEditorStep && !isImageOutput ? (effectiveTrim ?? null) : null,
        crop: effectiveCrop,
        rotate: effectiveRotate,
      }
    : null), [
    inputFile,
    isManualMode,
    audioCodec,
    effectiveSettings,
    hasVideoStream,
    isImageInput,
    originalContainer,
    hasProbedAudioStream,
    selectedAudioBitrate,
    inputAudioBitrate,
    outputAudioTracks,
    effectiveDuration,
    effectiveWidth,
    effectiveHeight,
    videoStream?.fps,
    hasEditorStep,
    isImageOutput,
    effectiveTrim,
    effectiveCrop,
    effectiveRotate,
  ]);
  const estimatedOutputBytes = useMemo(
    () => (estimateInput ? estimateOutputBytes(estimateInput) : null),
    [estimateInput],
  );
  const unconstrainedCrfBytes = useMemo(
    () => (estimateInput && isVideoOutput && effectiveSettings.videoQualityMode === 'size'
      ? estimateUnconstrainedCrfBytes(estimateInput)
      : null),
    [estimateInput, isVideoOutput, effectiveSettings.videoQualityMode],
  );

  // ---------------------------------------------------------------------------
  // Event handlers.
  // ---------------------------------------------------------------------------

  const handleEditInManualMode = () => {
    if (!commandPreview || !inputFile) return;
    setManualCommandInput(extractManualTail(commandPreview.args, inputFile.name));
    isManualModeRef.current = true;
    setIsManualMode(true);
    if (commandPreview.multiPass?.kind === 'two-pass') {
      setAlert({
        severity: 'info',
        message: 'Manual mode runs a single FFmpeg command, so 2-pass flags were removed (converted to single-pass ABR).',
      });
    } else if (commandPreview.multiPass?.kind === 'crf-then-two-pass') {
      setAlert({
        severity: 'info',
        message: 'Manual mode runs a single FFmpeg command, so the CRF pass command was loaded.',
      });
    }
    if (idrProbeState?.status === 'loading') cancelIdrProbe();
    if (isPreviewRunning()) void abortPreview({ status: 'cancelled' });
  };

  /** Toggle the optional media editor section; abort any in-flight preview when collapsed. */
  const handleEditorToggle = (enabled: boolean) => {
    setIsEditorEnabled(enabled);
    isEditorVisibleRef.current = enabled || isFrameCaptureMode;
    if (!enabled) abortPendingPreview();
  };

  /** Toggle strict IDR-frame trimming; enabling switches Video encoder to Copy video (still changeable). */
  const handleIdrFramesToggle = (enabled: boolean) => {
    useIdrFramesRef.current = enabled;
    setUseIdrFrames(enabled);
    if (!enabled) {
      if (idrProbeState?.status === 'loading') cancelIdrProbe();
      setTrim(current => (current ? { start: current.start, end: current.end } : null));
      return;
    }
    if (isVideoOutput) updateSetting('videoEncoder', 'copy');
    if (!inputFile) return;
    if (idrProbeState?.status === 'ready') {
      const snapDuration = probedDurationRef.current;
      if (snapDuration) {
        const points = buildCutPoints(idrProbeState.result.keyframes, snapDuration);
        if (points.length >= 2) {
          setTrim(current => (current ? snapTrimToCutPoints(points, current.start, current.end) : null));
        }
      }
      return;
    }
    if (idrProbeState?.status === 'loading') return;

    probeIdrKeyframes({
      file: inputFile,
      codecHint: videoStream?.codec,
      waitForPreview: isPreviewRunning() ? waitForPreview : undefined,
      onReady: result => {
        if (!useIdrFramesRef.current) return;
        setTrim(current => {
          if (!current) return null;
          const snapDuration = probedDurationRef.current ?? Math.max(current.end, result.keyframes.at(-1)?.time ?? 0);
          const points = buildCutPoints(result.keyframes, snapDuration);
          return points.length >= 2 ? snapTrimToCutPoints(points, current.start, current.end) : null;
        });
      },
    });
  };

  /** Select a browser-readable `selectedFile` as the active input and start probing it. */
  const activateInputFile = (selectedFile: File | undefined) => {
    // If a recently cancelled conversion still has a fallback kill timer, replace its worker now
    // so that timer cannot terminate the new file's probe.
    flushPendingCancel();
    const pendingIdrAbort = resetProbe();
    const pendingPreviewAbort = resetPreview();
    useIdrFramesRef.current = false;
    isEditorVisibleRef.current = false;
    setAudioCodec('MP3');
    setSettings(defaultSettingsForFile(selectedFile));
    setSelectedAudioTrack(null);
    setIsEditorEnabled(false);
    setIsFrameRateAndSizeEnabled(false);
    setTrim(null);
    setUseIdrFrames(false);
    setCrop(null);
    setRotate(0);
    setFrameTime(0);
    setElementMediaMeta({});
    setInputFile(selectedFile);
    if (!selectedFile) {
      setOutputName('');
      return;
    }
    setAlert(null);
    setOutputName(withoutExtension(selectedFile.name));
    probeMediaFile(selectedFile, {
      beforeStart: pendingPreviewAbort || pendingIdrAbort
        ? async () => {
            await pendingPreviewAbort;
            await pendingIdrAbort;
          }
        : undefined,
      onReady: info => handleFileProbeSucceeded(selectedFile, info),
      onFailed: () => handleFileProbeFailed(selectedFile),
    });
  };

  /** Select `selectedFile`, decoding HEIC/HEIF images to PNG on demand first. */
  const selectInputFile = (selectedFile: File | undefined) => {
    if (selectedFile && isHeifFile(selectedFile)) {
      setAlert({ severity: 'info', message: 'Decoding HEIC image…' });
      decodeHeifImage(selectedFile, {
        onDecoded: activateInputFile,
        onError: error => setAlert({
          severity: 'error',
          message: `Could not decode HEIC image: ${error instanceof Error ? error.message : String(error)}`,
        }),
      });
      return;
    }
    activateInputFile(selectedFile);
  };

  /** Called when a file is picked or dropped. */
  const handleFileSelected = (selectedFile: File | undefined) => {
    if (isConvertingRef.current) return;
    discardChainedInput();
    selectInputFile(selectedFile);
  };

  /** Chain the completed conversion directly as the next input without copying it into memory. */
  const handleUseOutputAsInput = (converted: ConvertedFile) => {
    if (!promoteOutputToInput(converted)) return;
    selectInputFile(converted.file);
  };

  const handleConvert = () => {
    if (isConvertingRef.current) return;
    if (inputFile === undefined) {
      setAlert({ severity: 'error', message: 'You must select an input file.' });
      return;
    }
    if (!isManualMode && !outputName.trim()) {
      setAlert({ severity: 'error', message: 'Please enter an output filename.' });
      return;
    }
    if (!isManualMode && isIdrModeActive && idrProbeState?.status === 'loading') {
      setAlert({ severity: 'info', message: 'Wait for IDR frames / keyframes to finish loading before converting.' });
      return;
    }

    setAlert(null);
    setRunningCommand('');

    let ffmpegArgs: string[];
    let outputFilename: string;
    let multiPass: MultiPassPlan | undefined;
    try {
      if (isManualMode) {
        ({ ffmpegArgs, outputFilename } = manualCommandArgs(inputFile.name, manualCommandInput));
      } else {
        ({ ffmpegArgs, outputFilename, multiPass } = buildArgsForFile(inputFile, outputName.trim()));
      }
    } catch (error) {
      setAlert({ severity: 'error', message: (error as Error).message });
      return;
    }

    const shouldAbortPreview = hasPendingPreview();
    const shouldAbortIdr = hasPendingIdrProbe() || idrProbeState?.status === 'loading';
    setIsConversionModalOpen(true);
    startConversion({
      file: inputFile,
      ffmpegArgs,
      multiPass,
      outputFilename,
      knownTimeline: !isManualMode && !isImageOutput,
      outputDuration: !isManualMode && !isImageOutput && effectiveTrim ? effectiveTrim.end - effectiveTrim.start : undefined,
      beforeStart: shouldAbortPreview || shouldAbortIdr
        ? async () => {
            if (shouldAbortPreview) await abortPreview({ status: 'cancelled' });
            if (shouldAbortIdr) await abortIdrProbe();
          }
        : undefined,
    });
  };

  // ---------------------------------------------------------------------------
  // Render.
  // ---------------------------------------------------------------------------

  const audioTrackPicker = outputHasAudio && audioStreams.length > 1 && (
    <SelectField id="audio_track" label="Audio track" value={String(effectiveAudioTrack)}
      onChange={value => setSelectedAudioTrack(value === 'all' ? 'all' : Number(value))}
      options={[
        ...(canKeepAllAudioTracks ? [['all', 'All audio tracks'] as const] : []),
        ...audioStreams.map((stream, position) => [String(position), formatTrackLabel(stream)] as const),
      ]} />
  );

  return (
    <div className="mx-auto max-w-3xl">
      <header className="flex flex-col gap-3 pt-5 pb-4 text-left sm:flex-row sm:items-end sm:justify-between sm:pt-7 sm:pb-5">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-fg">
            Audio / Video Converter
          </h1>
          <p className="mt-1 text-xs sm:text-sm text-fg-secondary">
            Convert audio, video and images right in your browser. Fast, private, and your file is not uploaded.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 text-[11px]">
          <a
            href="https://ffmpeg.org/"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-edge bg-surface px-2.5 py-1 text-fg-secondary transition-colors hover:border-edge-hover hover:text-fg"
          >
            <img src={ffmpegLogo} alt="" className="h-3.5 w-3.5" />
            <span>FFmpeg</span>
          </a>
          <a
            href="https://webassembly.org/"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-edge bg-surface px-2.5 py-1 text-fg-secondary transition-colors hover:border-edge-hover hover:text-fg"
          >
            <img src={webAssemblyLogo} alt="" className="h-3.5 w-3.5" />
            <span>WebAssembly</span>
          </a>
        </div>
      </header>

      <div className="glass-card float-in rounded-2xl p-4 sm:p-6">
        {/* A disabled <fieldset> disables every control inside it during conversion, keeping Cancel usable. */}
        <fieldset disabled={isConverting} aria-label="Conversion settings" className="m-0 min-w-0 border-0 p-0">
          <Step stepNumber={1} title="Choose a file">
            <FileInput
              onFile={handleFileSelected}
              filename={inputFilename}
              mediaKind={editorMediaKind}
              fileSize={inputFile?.size}
              disabled={isConverting}
            />
            {probeState && <MediaInfoPanel state={probeState} showNoAudioWarning={!isImageOutput && !isImageInput} />}
            <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-edge bg-surface-recessed px-3 py-2 text-left">
              <label className="inline-flex cursor-pointer items-center gap-2.5 text-xs sm:text-[13px] font-medium text-fg-secondary transition-colors hover:text-fg">
                <input
                  type="checkbox"
                  className="checkbox"
                  checked={isManualMode}
                  onChange={event => {
                    const enabled = event.target.checked;
                    isManualModeRef.current = enabled;
                    setIsManualMode(enabled);
                    if (enabled) {
                      if (idrProbeState?.status === 'loading') cancelIdrProbe();
                      if (isPreviewRunning()) void abortPreview({ status: 'cancelled' });
                    }
                  }}
                />
                Write my own FFmpeg command
              </label>
              <span className="hidden sm:inline font-mono text-[10px] uppercase tracking-wider text-fg-muted">
                Custom CLI
              </span>
            </div>
          </Step>

          {isManualMode ? (
            <Step stepNumber={2} title="Enter FFmpeg command">
              <TextField
                id="manual_command"
                label="Rest of the command"
                value={manualCommandInput}
                onChange={e => setManualCommandInput(e.target.value)}
                placeholder="-c:v libx264 output.mp4"
                helperText={<>Enter everything after the input, ending with the output filename (e.g. <code>-c:v libx264 output.mp4</code>).</>}
                prefix={`ffmpeg -i ${inputFilename || 'input.mp4'}`}
                autoComplete="off"
                spellCheck={false}
                className="[&_input]:font-mono [&_input]:text-xs sm:[&_input]:text-sm"
              />
            </Step>
          ) : (
            <>
              <Step stepNumber={2} title="Pick a format">
                <div className="space-y-3">
                  {outputTypeOptions.length > 1 && (
                    <ChoiceGroup
                      ariaLabel="Output type"
                      name="output_type"
                      value={settings.outputType}
                      onChange={value => {
                        updateSetting('outputType', value);
                        if (value !== 'image' && !isEditorEnabled && hasPendingPreview()) {
                          void abortPreview(null);
                        }
                      }}
                      options={outputTypeOptions}
                    />
                  )}

                  {isImageOutput ? (
                    <ImageFormatPicker settings={settings} set={updateSetting} />
                  ) : isVideoOutput ? (
                    <VideoFormatPicker
                      settings={settings}
                      set={updateSetting}
                      originalContainer={originalContainer}
                      originalExtension={isVideoInput && inputFile ? extensionOf(inputFile.name) : undefined}
                    />
                  ) : (
                    <SelectField
                      id="codecs"
                      label="Desired format"
                      value={audioCodec}
                      onChange={value => setAudioCodec(value as Codec)}
                      options={Object.entries(FORMATS).map(([value, { label }]) => [value, label] as const)}
                    />
                  )}

                  {isAudioOutput && audioTrackPicker}
                </div>
              </Step>

              {hasEditorStep && (
                <section aria-label={isFrameCaptureMode ? 'Pick frame, crop & rotate' : 'Trim and edit options'} className="border-b border-edge-subtle py-3.5 sm:py-4 text-left">
                  <div className="overflow-hidden rounded-xl border border-edge bg-surface-recessed">
                    {isFrameCaptureMode ? (
                      <div className="flex items-center justify-between gap-2 border-b border-edge-subtle bg-surface-elevated/45 px-3.5 py-2.5">
                        <span className="text-xs sm:text-[13px] font-semibold text-fg">
                          Pick frame, crop &amp; rotate
                        </span>
                        <span className="font-mono text-[10px] uppercase tracking-wider text-accent-bright">
                          Frame capture
                        </span>
                      </div>
                    ) : (
                      <label className="flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 select-none transition-colors hover:bg-surface-elevated/50">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <svg
                            viewBox="0 0 24 24"
                            className={`h-4 w-4 shrink-0 transition-colors ${isEditorEnabled ? 'text-accent-bright' : 'text-fg-muted'}`}
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.9"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <circle cx="6" cy="6" r="3" />
                            <circle cx="6" cy="18" r="3" />
                            <path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12" />
                          </svg>
                          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="text-xs sm:text-[13px] font-medium leading-snug text-fg">
                              {editorToggleLabel}
                            </span>
                            <span className="shrink-0 rounded-md border border-edge bg-surface-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg-muted">
                              Optional
                            </span>
                          </div>
                        </div>
                        <span className="relative inline-flex shrink-0 items-center">
                          <input
                            type="checkbox"
                            role="switch"
                            checked={isEditorEnabled}
                            onChange={event => handleEditorToggle(event.target.checked)}
                            className="peer sr-only"
                          />
                          <span className="h-5 w-9 rounded-full border border-edge-hover bg-ink transition-colors peer-checked:border-accent-bright/50 peer-checked:bg-accent peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent-bright peer-disabled:bg-disabled-bg peer-disabled:border-edge" />
                          <span className="pointer-events-none absolute left-0.5 h-4 w-4 rounded-full bg-fg shadow-sm transition-transform peer-checked:translate-x-4 peer-checked:bg-on-accent" />
                        </span>
                      </label>
                    )}

                    {isEditorVisible && (
                      <div className={`${!isFrameCaptureMode ? 'border-t border-edge-subtle' : ''} p-3.5`}>
                        <Suspense
                          fallback={
                            <div className="py-6 text-center text-xs text-fg-secondary">
                              Loading editor…
                            </div>
                          }
                        >
                          <MediaEditor
                            file={inputFile}
                            mediaKind={editorMediaKind}
                            trim={trim}
                            onChange={setTrim}
                            allowIdrMode={canUseIdrMode}
                            useIdrFrames={useIdrFrames}
                            onUseIdrFramesChange={handleIdrFramesToggle}
                            idrProbeState={idrProbeState}
                            frameCaptureMode={isFrameCaptureMode}
                            frameTime={frameTime}
                            onFrameTimeChange={setFrameTime}
                            duration={mediaInfo?.duration}
                            width={videoStream?.width}
                            height={videoStream?.height}
                            fps={videoStream?.fps}
                            onMediaMeta={handleElementMediaMeta}
                            probeFailed={probeState?.status === 'failed' || (probeState?.status === 'ready' && !probeState.info.duration)}
                            allowTransform={canTransformMedia}
                            crop={crop}
                            onCropChange={setCrop}
                            rotate={rotate}
                            onRotateChange={setRotate}
                            fallbackPreview={fallbackPreview}
                            onNativePreviewError={() => handleNativePreviewError(inputFile, probeState, mediaInfo)}
                            onFallbackPreviewError={() => handleFallbackPreviewError(inputFile, mediaInfo)}
                            onGeneratePreview={() => { if (inputFile && !isConvertingRef.current) startFallbackPreview(inputFile, mediaInfo); }}
                            onCancelPreview={() => { void abortPreview({ status: 'cancelled' }); }}
                          />
                        </Suspense>
                      </div>
                    )}
                  </div>
                </section>
              )}

              <Step stepNumber={3} title="Encoder settings">
                <div className="space-y-3.5">
                  {isImageOutput ? (
                    <ImageEncoderSettings settings={settings} set={updateSetting} />
                  ) : isVideoOutput ? (
                    <VideoEncoderSettings
                      settings={effectiveSettings}
                      set={updateSetting}
                      originalContainer={originalContainer}
                      audioTrackPicker={audioTrackPicker}
                      clipDuration={activeClipDuration}
                      probedFps={videoStream?.fps}
                      probedHeight={effectiveHeight}
                      hasAudioStream={hasProbedAudioStream}
                      audioBitrate={selectedAudioBitrate}
                      outputAudioTracks={outputAudioTracks}
                      estimatedOutputBytes={estimatedOutputBytes}
                      unconstrainedCrfBytes={unconstrainedCrfBytes}
                      isFrameRateAndSizeEnabled={isFrameRateAndSizeEnabled}
                      onToggleFrameRateAndSize={setIsFrameRateAndSizeEnabled}
                    />
                  ) : (
                    <div className="space-y-3">
                      <audioFormat.Panel settings={settings} set={updateSetting} />
                    </div>
                  )}

                  {isAudioOutput && audioFormat.keepVideo && hasVideoStream && (
                    <YesNoRadio
                      name="keep_video"
                      label="Output"
                      value={settings.isKeepVideo}
                      onChange={value => updateSetting('isKeepVideo', value)}
                      yesLabel="Keep the video (if applicable)"
                      noLabel="I want an audio file"
                    />
                  )}

                  {isAudioOutput && !audioFormat.copiesAudio && (
                    <div className="border-t border-edge-subtle pt-2.5">
                      <DownmixControl
                        stereoOnly={Boolean(audioFormat.stereoOnly)}
                        value={settings.downmixToStereo}
                        onChange={value => updateSetting('downmixToStereo', value)}
                      />
                    </div>
                  )}
                </div>
              </Step>

              <Step stepNumber={4} title="Name the output">
                <TextField
                  id="output_name"
                  label="Output filename"
                  value={outputName}
                  onChange={e => setOutputName(e.target.value)}
                  placeholder="output"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={200}
                  helperText={(commandPreview || estimatedOutputBytes !== null) && (
                    <span className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-edge bg-surface-recessed px-3 py-1.5 font-mono text-xs tabular-nums">
                      {commandPreview ? (
                        <span className="truncate text-fg">{commandPreview.outputFilename}</span>
                      ) : (
                        <span />
                      )}
                      {estimatedOutputBytes !== null && (
                        <span className="shrink-0 text-fg-secondary">
                          Est. ~{isVideoOutput && settings.videoQualityMode === 'size'
                            ? (settings.videoTargetUnit === 'decimal'
                                ? formatDecimalBytes(estimatedOutputBytes)
                                : formatBytes(estimatedOutputBytes, 2))
                            : formatBytes(estimatedOutputBytes)}
                        </span>
                      )}
                    </span>
                  )}
                />
              </Step>
            </>
          )}
        </fieldset>

        {isLargeForDeviceMemory && !isConverting && (
          <Alert severity="warning" className="mt-4">
            This file is large for this device&apos;s memory (about {deviceMemoryGB} GB).{' '}
            {isVideoOutput
              ? 'Converting a large video without enough browser disk storage may cause the browser to run out of memory while saving it.'
              : 'Keeping the video makes the converted file about as large, and the browser may run out of memory while saving it.'}{' '}
            Closing other tabs can help.
          </Alert>
        )}

        {!isManualMode && commandPreview && !isConverting && (
          <CommandPreview command={commandPreview.command} onEditInManualMode={handleEditInManualMode} />
        )}

        {/* Hidden rather than removed during a conversion, so the page layout doesn't jump. */}
        <div className={`mt-5 ${!isConverting ? 'block' : 'hidden'}`}>
          <Button onClick={handleConvert} className="h-11 w-full text-sm font-semibold">
            Convert
          </Button>
        </div>

        <div className={`mt-5 text-left ${isConverting ? 'block' : 'hidden'}`}>
          {runningCommand && (
            <div className="rounded-xl border border-edge bg-terminal p-3 font-mono text-xs text-accent-soft break-all">
              <span className="text-fg-muted">Running </span>
              <span className="font-semibold text-accent-bright">$</span> {runningCommand}
            </div>
          )}
        </div>

        <OperationStatus progress={progress} busy={isConverting} logs={logs} suppressLive={isConversionModalOpen} />
        {isConverting && (
          <div className="mt-3">
            <Button variant="outline" onClick={cancelConversion} className="w-full sm:w-auto">
              Cancel
            </Button>
          </div>
        )}

        {alert && <Alert severity={alert.severity} className="mt-4">{alert.message}</Alert>}

        {convertedOutput && !isConverting && (
          <OutputPreview
            output={convertedOutput}
            onUseAsInput={handleUseOutputAsInput}
            onClear={clearConvertedOutput}
          />
        )}
      </div>

      <ConversionProgressModal
        open={isConversionModalOpen}
        onClose={() => setIsConversionModalOpen(false)}
        busy={isConverting}
        progress={progress}
        logs={logs}
        runningCommand={runningCommand}
        alert={alert}
        output={convertedOutput}
        onCancel={cancelConversion}
      />
    </div>
  );
};

export default ConverterPage;
