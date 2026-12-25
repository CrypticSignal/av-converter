/**
 * The converter page. The user picks a file and either a format with its settings, or types
 * their own FFmpeg command. FFmpeg (compiled to WebAssembly) then converts the file inside
 * the browser and the result is downloaded. Nothing is uploaded to a server.
 *
 * The formats and their settings are defined in src/config/formats.tsx; this page composes the
 * converter steps and coordinates file probing, previewing, and conversion via focused hooks.
 */
import React, { useState, useRef, useEffect, useCallback } from 'react';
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
import { withoutExtension } from '../utils/filename';
import { loadSettings, saveSettings } from '../utils/savedSettings';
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
import MediaInfoPanel from '../components/converter/MediaInfoPanel';
import OutputPreview from '../components/converter/OutputPreview';
import { FORMATS, type Codec, type FormatSettings, type SetSetting } from '../config/formats';
import { originalContainerOf, videoEncoderOf } from '../config/videoEncoders';
import { ImageEncoderSettings, ImageFormatPicker } from '../components/converter/ImageSettings';
import { VideoEncoderSettings, VideoFormatPicker } from '../components/converter/VideoSettings';
// General Components
import Alert from '../components/ui/Alert';
import Button from '../components/ui/Button';
import ChoiceGroup from '../components/ui/ChoiceGroup';
import DownmixControl from '../components/converter/DownmixControl';
import FileInput from '../components/converter/FileInput';
import MediaEditor from '../components/converter/MediaEditor';
import SelectField from '../components/ui/SelectField';
import TextField from '../components/ui/TextField';
import YesNoRadio from '../components/ui/YesNoRadio';
// Images
import ffmpegLogo from '../images/ffmpeg-25.png';
import webAssemblyLogo from '../images/webassembly-25.png';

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
  <section className="py-6 first:pt-0 border-b border-white/[0.06] last:border-b-0">
    <h2 className="flex items-center gap-3 mb-4 text-left text-base font-semibold text-slate-100">
      <span className="grid place-items-center h-7 w-7 shrink-0 rounded-full text-xs font-bold text-white bg-gradient-to-br from-violet-500 to-cyan-500 shadow-md shadow-violet-500/30">
        {stepNumber}
      </span>
      {title}
    </h2>
    {children}
  </section>
);

const ConverterPage = (): React.JSX.Element => {
  // ---------------------------------------------------------------------------
  // Format & per-file editing state.
  // ---------------------------------------------------------------------------

  // The chosen audio format (e.g. 'MP3') and every format's settings (see FormatSettings).
  // Both start from what the visitor used last time.
  const [initialSavedSettings] = useState(loadSettings);
  const [audioCodec, setAudioCodec] = useState<Codec>(initialSavedSettings.codec);
  const [settings, setSettings] = useState<FormatSettings>(initialSavedSettings.settings);

  // Selected input file, output filename stem, and per-file editing choices.
  const [inputFile, setInputFile] = useState<File | undefined>(undefined);
  const [outputName, setOutputName] = useState('');
  const [selectedAudioTrack, setSelectedAudioTrack] = useState<AudioTrack | null>(null);
  // Whether the optional preview/trim/crop/rotate section is enabled for this file (opt-in so
  // media previews and fallback transcoding only run when the user wants to trim/crop/rotate).
  const [isEditorEnabled, setIsEditorEnabled] = useState(false);
  const isEditorVisibleRef = useRef(false);
  const [trim, setTrim] = useState<Trim | null>(null);
  const [useIdrFrames, setUseIdrFrames] = useState(false);
  const useIdrFramesRef = useRef(false);
  const [crop, setCrop] = useState<CropRect | null>(null);
  const [rotate, setRotate] = useState(0);
  const [frameTime, setFrameTime] = useState(0);

  // Manual mode: the user types everything after `ffmpeg -i <input>` themselves.
  const [manualCommandInput, setManualCommandInput] = useState('');
  const [isManualMode, setIsManualMode] = useState(false);
  const isManualModeRef = useRef(false);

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
    waitForIdrProbe,
    probeMediaFile,
    probeIdrKeyframes,
    decodeHeifImage,
  } = useMediaProbe({ ffmpegRef, getFFmpeg });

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

  // Remaining browser storage for disk-backed outputs (used only for the memory warning).
  const [availableDiskSpaceBytes, setAvailableDiskSpaceBytes] = useState(0);
  useEffect(() => {
    void removeAbandonedOutputs();
    void freeOutputSpace().then(setAvailableDiskSpaceBytes);
  }, []);

  // Remember the format and settings for next time, whenever they change.
  useEffect(() => saveSettings({ codec: audioCodec, settings }), [audioCodec, settings]);

  // ---------------------------------------------------------------------------
  // Derived values for the current file and settings.
  // ---------------------------------------------------------------------------

  const inputFilename = inputFile?.name ?? '';
  const audioFormat = FORMATS[audioCodec];
  const isImageInput = inputFile !== undefined && isImageFile(inputFile);
  const isImageOutput = settings.outputType === 'image';
  const isVideoOutput = settings.outputType === 'video';
  const isAudioOutput = settings.outputType === 'audio';
  const audioStreams = mediaInfo
    ? mediaInfo.streams.filter(stream => stream.type === 'audio')
    : [];
  const videoStream = mediaInfo?.streams.find(stream => stream.type === 'video');
  // False when ffprobe found no video stream: then "Keep the video" isn't offered and the
  // conversion behaves as if "I want an audio file" is selected.
  const hasVideoStream = !(mediaInfo && !videoStream);
  const isVideoInput = !isImageInput && Boolean(inputFile && (videoStream !== undefined || (hasVideoStream && isVideoFile(inputFile))));
  const originalContainer = isVideoInput ? originalContainerOf(inputFile?.name) : undefined;
  const keepsVideo = Boolean(audioFormat.keepVideo && settings.isKeepVideo && hasVideoStream);
  const effectiveSettings = hasVideoStream || !settings.isKeepVideo ? settings : { ...settings, isKeepVideo: false };
  const canKeepAllAudioTracks = allowsAllAudioTracks(
    audioCodec,
    effectiveSettings,
    isVideoOutput && !isVideoInput ? undefined : inputFile?.name,
  );

  // Warn when keeping video on a file larger than both disk quota and ~1/4 of device RAM.
  const isLargeForDeviceMemory = !isManualMode && isAudioOutput && inputFile !== undefined && keepsVideo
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
  const effectiveTrim: Trim | undefined = hasEditorStep && isEditorVisible && trim
    ? (isIdrModeActive ? trim : { start: trim.start, end: trim.end })
    : undefined;
  const effectiveCrop = isEditorVisible && canTransformMedia ? crop : null;
  const effectiveRotate = isEditorVisible && canTransformMedia ? rotate : 0;

  const editorMediaKind: 'video' | 'audio' | 'image' = isImageInput
    ? 'image'
    : isVideoInput
      ? 'video'
      : 'audio';
  const editorStepTitle = isImageInput
    ? 'Crop & rotate (optional)'
    : isFrameCaptureMode
      ? 'Pick frame, crop & rotate'
      : canTransformMedia
        ? 'Trim, crop & rotate (optional)'
        : 'Trim (optional)';
  const editorToggleLabel = isImageInput
    ? 'Crop or rotate this image'
    : canTransformMedia
      ? 'Trim, crop, or rotate this video'
      : editorMediaKind === 'video'
        ? 'Trim this video'
        : 'Trim this audio';
  const stepOffsetAfterEditor = hasEditorStep ? 1 : 0;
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

  const selectedAudioStreams = effectiveAudioTrack === 'all'
    ? audioStreams
    : audioStreams[effectiveAudioTrack] ? [audioStreams[effectiveAudioTrack]] : [];
  const hasProbedAudioStream = mediaInfo ? audioStreams.length > 0 : undefined;
  const selectedAudioBitrate = sumStreamBitrates(selectedAudioStreams);
  const outputAudioTracks = selectedAudioStreams.length > 0 ? selectedAudioStreams.length : 1;
  const activeClipDuration = effectiveTrim
    ? Math.max(0.1, effectiveTrim.end - effectiveTrim.start)
    : mediaInfo?.duration;

  /** Shared argument builder used by both the live command preview and actual conversion. */
  const buildArgsForFile = (targetFile: File, targetOutputName: string) =>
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
        width: videoStream?.width,
        height: videoStream?.height,
        fps: videoStream?.fps,
        duration: mediaInfo?.duration,
        hasAudioStream: hasProbedAudioStream,
        audioBitrate: selectedAudioBitrate,
        outputAudioTracks,
      },
    });

  // Live FFmpeg command preview computed reactively from the current UI settings.
  const commandPreview = (() => {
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
  })();

  // Rough output size estimate shown near the output filename as settings change.
  const estimateInput = inputFile && !isManualMode
    ? {
        fileSize: inputFile.size,
        codec: audioCodec,
        settings: effectiveSettings,
        hasVideoStream,
        isImageInput,
        originalContainer,
        hasAudioStream: hasProbedAudioStream,
        audioBitrate: selectedAudioBitrate,
        inputAudioBitrate: sumStreamBitrates(audioStreams),
        outputAudioTracks,
        duration: mediaInfo?.duration,
        width: videoStream?.width,
        height: videoStream?.height,
        fps: videoStream?.fps,
        trim: hasEditorStep && !isImageOutput ? (effectiveTrim ?? null) : null,
        crop: effectiveCrop,
        rotate: effectiveRotate,
      }
    : null;
  const estimatedOutputBytes = estimateInput ? estimateOutputBytes(estimateInput) : null;
  const unconstrainedCrfBytes = estimateInput && isVideoOutput && effectiveSettings.videoQualityMode === 'size'
    ? estimateUnconstrainedCrfBytes(estimateInput)
    : null;

  // ---------------------------------------------------------------------------
  // Event handlers.
  // ---------------------------------------------------------------------------

  const handleEditInManualMode = () => {
    if (!commandPreview || !inputFile) return;
    setManualCommandInput(extractManualTail(commandPreview.args, inputFile.name));
    isManualModeRef.current = true;
    setIsManualMode(true);
    if (idrProbeState?.status === 'loading' && idrProbeState.waitingForPreview) cancelIdrProbe();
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
      if (idrProbeState?.status === 'loading' && idrProbeState.waitingForPreview) cancelIdrProbe();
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
    resetProbe();
    resetPreview();
    useIdrFramesRef.current = false;
    isEditorVisibleRef.current = false;
    setSelectedAudioTrack(null);
    setIsEditorEnabled(false);
    setTrim(null);
    setUseIdrFrames(false);
    setCrop(null);
    setRotate(0);
    setFrameTime(0);
    setInputFile(selectedFile);
    if (!selectedFile) return;
    setAlert(null);
    updateSetting('outputType', isImageFile(selectedFile) ? 'image' : isVideoFile(selectedFile) ? 'video' : 'audio');
    setOutputName(withoutExtension(selectedFile.name));
    probeMediaFile(selectedFile, {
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

    if (idrProbeState?.status === 'loading') cancelIdrProbe();
    const shouldAbortPreview = hasPendingPreview();
    startConversion({
      file: inputFile,
      ffmpegArgs,
      multiPass,
      outputFilename,
      knownTimeline: !isManualMode && !isImageOutput,
      outputDuration: !isManualMode && !isImageOutput && effectiveTrim ? effectiveTrim.end - effectiveTrim.start : undefined,
      beforeStart: shouldAbortPreview ? () => abortPreview({ status: 'cancelled' }) : undefined,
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
    <div className="max-w-2xl mx-auto">
      <header className="pt-12 pb-10 sm:pt-16">
        <h1 className="text-4xl sm:text-5xl font-extrabold tracking-tight">
          <span className="gradient-text">Audio / Video</span> Converter
        </h1>
        <p className="mt-4 text-slate-400 max-w-lg mx-auto">
          Convert audio, video and images right in your browser. Fast, private, and your file is not uploaded.
        </p>
        <div className="mt-5 flex items-center justify-center gap-2 text-xs">
          <a href="https://ffmpeg.org/" target="_blank" rel="noreferrer"
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/5 ring-1 ring-white/10 text-slate-300 hover:bg-white/10 transition-colors">
            <img src={ffmpegLogo} alt="" className="h-4 w-4" /> Powered by FFmpeg
          </a>
          <a href="https://webassembly.org/" target="_blank" rel="noreferrer"
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/5 ring-1 ring-white/10 text-slate-300 hover:bg-white/10 transition-colors">
            <img src={webAssemblyLogo} alt="" className="h-4 w-4" /> WebAssembly
          </a>
        </div>
      </header>

      <div className="glass-card float-in rounded-3xl p-5 sm:p-8">
        {/* A disabled <fieldset> disables every control inside it during conversion, keeping Cancel usable. */}
        <fieldset disabled={isConverting} aria-label="Conversion settings" className="border-0 m-0 p-0 min-w-0">
          <Step stepNumber={1} title="Choose a file">
            <FileInput onFile={handleFileSelected} filename={inputFilename} disabled={isConverting} />
            {probeState && <MediaInfoPanel state={probeState} showNoAudioWarning={!isImageOutput && !isImageInput} />}
            <div className="mt-4 text-left">
              <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-slate-300 hover:text-white">
                <input
                  type="checkbox"
                  className="checkbox"
                  checked={isManualMode}
                  onChange={event => {
                    const enabled = event.target.checked;
                    isManualModeRef.current = enabled;
                    setIsManualMode(enabled);
                    if (enabled) {
                      if (idrProbeState?.status === 'loading' && idrProbeState.waitingForPreview) cancelIdrProbe();
                      if (isPreviewRunning()) void abortPreview({ status: 'cancelled' });
                    }
                  }}
                />
                Write my own FFmpeg command
              </label>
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
                className="[&_input]:font-mono [&_input]:text-sm"
              />
            </Step>
          ) : (
            <>
              <Step stepNumber={2} title="Pick a format">
                {outputTypeOptions.length > 1 && (
                  <ChoiceGroup ariaLabel="Output type" name="output_type" value={settings.outputType}
                    onChange={value => {
                      updateSetting('outputType', value);
                      if (value !== 'image' && !isEditorEnabled && hasPendingPreview()) {
                        void abortPreview(null);
                      }
                    }}
                    options={outputTypeOptions} className="mt-0 mb-4" />
                )}

                {isImageOutput ? <ImageFormatPicker settings={settings} set={updateSetting} /> : isVideoOutput ? (
                  <VideoFormatPicker settings={settings} set={updateSetting} originalContainer={originalContainer} />
                ) : (
                  <SelectField id="codecs" label="Desired format" value={audioCodec}
                    onChange={value => setAudioCodec(value as Codec)}
                    options={Object.entries(FORMATS).map(([value, { label }]) => [value, label] as const)} />
                )}

                {isAudioOutput && audioTrackPicker}
              </Step>

              {hasEditorStep && (
                <Step stepNumber={3} title={editorStepTitle}>
                  {!isFrameCaptureMode && (
                    <div className={`text-left ${isEditorEnabled ? 'mb-4' : ''}`}>
                      <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-slate-300 hover:text-white">
                        <input
                          type="checkbox"
                          className="checkbox"
                          checked={isEditorEnabled}
                          onChange={event => handleEditorToggle(event.target.checked)}
                        />
                        {editorToggleLabel}
                      </label>
                    </div>
                  )}
                  {isEditorVisible && (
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
                  )}
                </Step>
              )}

              <Step stepNumber={3 + stepOffsetAfterEditor} title="Encoder settings">
                {isImageOutput
                  ? <ImageEncoderSettings settings={settings} set={updateSetting} />
                  : isVideoOutput
                    ? <VideoEncoderSettings
                        settings={settings}
                        set={updateSetting}
                        originalContainer={originalContainer}
                        audioTrackPicker={audioTrackPicker}
                        clipDuration={activeClipDuration}
                        probedFps={videoStream?.fps}
                        probedHeight={videoStream?.height}
                        hasAudioStream={hasProbedAudioStream}
                        audioBitrate={selectedAudioBitrate}
                        outputAudioTracks={outputAudioTracks}
                        estimatedOutputBytes={estimatedOutputBytes}
                        unconstrainedCrfBytes={unconstrainedCrfBytes}
                      />
                    : <audioFormat.Panel settings={settings} set={updateSetting} />}

                {isAudioOutput && audioFormat.keepVideo && hasVideoStream && (
                  <div>
                    <YesNoRadio name="keep_video" label="Output" value={settings.isKeepVideo}
                      onChange={value => updateSetting('isKeepVideo', value)}
                      yesLabel="Keep the video (if applicable)" noLabel="I want an audio file" />
                  </div>
                )}

                {isAudioOutput && !audioFormat.copiesAudio && <DownmixControl stereoOnly={Boolean(audioFormat.stereoOnly)}
                  value={settings.downmixToStereo} onChange={value => updateSetting('downmixToStereo', value)} />}
              </Step>

              <Step stepNumber={4 + stepOffsetAfterEditor} title="Name the output">
                <TextField
                  id="output_name"
                  label="Output filename"
                  value={outputName}
                  onChange={e => setOutputName(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={200}
                  className="mx-auto my-3 max-w-80"
                  helperText={(commandPreview || estimatedOutputBytes !== null) && (
                    <span className="flex flex-wrap items-center justify-between gap-2 tabular-nums">
                      {commandPreview && <span className="font-mono text-slate-300 truncate">{commandPreview.outputFilename}</span>}
                      {estimatedOutputBytes !== null && (
                        <span className="text-slate-400">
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
          <Alert severity="warning" className="my-4">
            This file is large for this device&apos;s memory (about {deviceMemoryGB} GB). Keeping the video
            makes the converted file about as large, and the browser may run out of memory while saving it.
            Closing other tabs can help.
          </Alert>
        )}

        {!isManualMode && commandPreview && !isConverting && (
          <CommandPreview command={commandPreview.command} onEditInManualMode={handleEditInManualMode} />
        )}

        {/* Hidden rather than removed during a conversion, so the page layout doesn't jump. */}
        <div className={`mt-6 ${!isConverting ? 'block' : 'hidden'}`}>
          <Button onClick={handleConvert} className="w-full py-3 text-[1.05rem]">
            Convert
          </Button>
        </div>

        <div className={`mt-6 text-left ${isConverting ? 'block' : 'hidden'}`}>
          {runningCommand && (
            <div className="rounded-xl bg-black/50 ring-1 ring-white/10 p-3 font-mono text-xs text-slate-300 break-all">
              <span className="text-slate-500">Running </span>
              <span className="text-violet-300">$</span> {runningCommand}
            </div>
          )}
        </div>

        <OperationStatus progress={progress} busy={isConverting} logs={logs} />
        {isConverting && (
          <div className="mt-4">
            <Button variant="outline" onClick={cancelConversion}>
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
    </div>
  );
};

export default ConverterPage;
