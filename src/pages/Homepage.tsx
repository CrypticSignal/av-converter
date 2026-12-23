/**
 * The converter page. The user picks a file and either a format with its settings, or types
 * their own FFmpeg command. FFmpeg (compiled to WebAssembly) then converts the file inside
 * the browser and the result is downloaded. Nothing is uploaded to a server.
 *
 * The formats and their settings are defined in src/formats.tsx; this page only shows
 * whichever format is selected.
 */
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { FFmpeg } from '@ffmpeg/ffmpeg';
import { ABORT_GRACE_MS, convertFile, loadFFmpeg, OUT_OF_MEMORY_ADVICE, type ConvertedFile } from '../utils/convertFile';
import { markConversionEnded, markConversionStarted, takeUnfinishedConversion } from '../utils/unfinishedConversion';
import OperationStatus from '../components/OperationStatus';
import { formatBytes, type OperationProgress } from '../utils/progress';
import {
  allowsAllAudioTracks,
  createFFmpegArgs,
  createImageArgs,
  createVideoArgs,
  videoHasAudio,
  type AudioTrack,
  type CropRect,
  type Trim,
} from '../utils/createFFmpegArgs';
import { formatCommand } from '../utils/parseArgs';
import { extractManualTail, manualCommandArgs, videoThreadArgs } from '../utils/manualCommand';
import { estimateOutputBytes } from '../utils/estimateOutputSize';
import { loadSettings, saveSettings } from '../utils/savedSettings';
import { probeFile, probeKeyframes, type MediaInfo, type StreamInfo } from '../utils/probeFile';
import { isImageFile, isVideoFile } from '../utils/isVideoFile';
import { decodeHeifToPng, isHeifFile } from '../utils/heif';
import { discardOutput, freeOutputSpace, removeAbandonedOutputs } from '../utils/outputStorage';
import {
  canRemuxForPreview,
  generateVideoPreview,
  shouldAutoGeneratePreview,
  type PreviewMode,
} from '../utils/videoPreview';
import MediaInfoPanel, { type MediaInfoState } from '../components/MediaInfoPanel';
import OutputPreview from '../components/OutputPreview';
import { FORMATS, type Codec, type FormatSettings, type SetSetting } from '../formats';
import { originalContainerOf, videoEncoderOf } from '../videoEncoders';
import { ImageEncoderSettings, ImageFormatPicker } from '../components/ImageSettings';
import { VideoEncoderSettings, VideoFormatPicker, useVideoAudioDefault } from '../components/VideoSettings';
// General Components
import Alert, { type AlertSeverity } from '../components/Alert';
import Button from '../components/Button';
import ChoiceGroup from '../components/ChoiceGroup';
import DownmixControl from '../components/DownmixControl';
import FileInput from '../components/FileInput';
import VideoTrimmer, {
  buildCutPoints,
  snapTrimToCutPoints,
  type FallbackVideoPreviewState,
  type IdrProbeState,
} from '../components/VideoTrimmer';
import SelectField from '../components/SelectField';
import TextField from '../components/TextField';
import YesNoRadio from '../components/YesNoRadio';
// Images
import ffmpegLogo from '../images/ffmpeg-25.png';
import webAssemblyLogo from '../images/webassembly-25.png';

/**
 * The device's RAM in GB, roughly: browsers round it to a power of two and cap it.
 * Only Chrome and Edge report it (undefined elsewhere).
 */
const deviceMemoryGB = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;

/**
 * The input filename of a conversion the tab crashed during (almost always from running out
 * of memory), read once when the page loads. Leaving the page normally clears the mark; see
 * unfinishedConversion.ts. Cleared here once the converter has shown it.
 */
let crashedDuring = takeUnfinishedConversion();

/** "song.final.wav" -> "song.final". Used as the default output filename. */
const withoutExtension = (filename: string) =>
  filename.includes('.') ? filename.slice(0, filename.lastIndexOf('.')) : filename;

/** An audio track's name in the track picker, e.g. "Stream 1 (aac) — eng, 48000 Hz, 5.1". */
const trackLabel = (stream: StreamInfo) =>
  `Stream ${stream.index}`
  + (stream.codec ? ` (${stream.codec})` : '')
  + (stream.details.length ? ` — ${stream.details.join(', ')}` : '');

/** A numbered step in the converter card. */
const Step = ({ n, title, children }: { n: number; title: string; children: React.ReactNode }) => (
  <section className="py-6 first:pt-0 border-b border-white/[0.06] last:border-b-0">
    <h2 className="flex items-center gap-3 mb-4 text-left text-base font-semibold text-slate-100">
      <span className="grid place-items-center h-7 w-7 shrink-0 rounded-full text-xs font-bold text-white bg-gradient-to-br from-violet-500 to-cyan-500 shadow-md shadow-violet-500/30">
        {n}
      </span>
      {title}
    </h2>
    {children}
  </section>
);

const Homepage = (): React.JSX.Element => {
  // ---------------------------------------------------------------------------
  // State. Changing any of these re-renders the page.
  // ---------------------------------------------------------------------------

  // The message box under the status (an error, "Converting", "Done!", ...).
  // It starts by saying so if the tab crashed during a conversion (see crashedDuring).
  const [alert, setAlert] = useState<{ severity: AlertSeverity; message: string } | null>(() => crashedDuring
    ? { severity: 'error', message: `The conversion of ${crashedDuring} stopped because the browser ran out of memory. ${OUT_OF_MEMORY_ADVICE}` }
    : null);

  // The chosen format (e.g. 'MP3') and every format's settings (see FormatSettings in formats.tsx).
  // Both start from what the visitor used last time. Passing loadSettings itself (not
  // loadSettings()) makes React call it only on the first render.
  const [saved] = useState(loadSettings);
  const [codec, setCodec] = useState<Codec>(saved.codec);
  const [settings, setSettings] = useState<FormatSettings>(saved.settings);

  // The command being run, shown while converting.
  const [ffmpegCommand, setFfmpegCommand] = useState('');
  // The selected input file.
  const [file, setFile] = useState<File | undefined>(undefined);
  // The output filename without its extension; the extension comes from the format.
  const [outputName, setOutputName] = useState('');
  // The audio track the user picked, or null for the format's default (see audioTrack below).
  // Track numbers only make sense for this file, so unlike the settings this isn't saved.
  const [chosenTrack, setChosenTrack] = useState<AudioTrack | null>(null);
  // Whether the optional preview/trim/crop/rotate section is enabled for this file (opt-in so
  // media previews and fallback transcoding only run when the user wants to trim/crop/rotate).
  const [trimEnabled, setTrimEnabled] = useState(false);
  const trimActiveRef = useRef(false);
  // The part of the file to convert, or null for all of it. Like the track, only for this file.
  const [trim, setTrim] = useState<Trim | null>(null);
  // Whether video trimming is restricted to exact IDR frames for lossless cutting.
  const [useIdrFrames, setUseIdrFrames] = useState(false);
  // Cached strict-IDR probe result for the selected video file (loaded lazily when Use IDR frames is checked).
  const [idrState, setIdrState] = useState<IdrProbeState | null>(null);
  // Visual edits for re-encoded video and image outputs, per file.
  const [crop, setCrop] = useState<CropRect | null>(null);
  const [rotate, setRotate] = useState(0);
  // Timestamp (in seconds) of the single video frame to capture when outputType === 'image'.
  const [frameTime, setFrameTime] = useState(0);
  const [isConverting, setIsConverting] = useState(false);

  // Manual mode: the user types everything after `ffmpeg -i <input>` themselves.
  const [manualCommandInput, setManualCommandInput] = useState('');
  const [manualMode, setManualMode] = useState(false);
  const manualModeRef = useRef(false);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
  }, []);

  // Conversion progress and FFmpeg's log output, shown by <OperationStatus>.
  const [status, setStatus] = useState<OperationProgress>({ stage: 'Ready' });
  const [logs, setLogs] = useState('');

  // What ffprobe found in the selected file (duration, format, streams).
  const [mediaInfo, setMediaInfo] = useState<MediaInfoState | null>(null);
  // Identifies the latest probe, so a slow probe of a previous file can't overwrite the
  // current file's information. (useRef holds a value without re-rendering when it changes.)
  const probeToken = useRef<object | null>(null);
  const idrToken = useRef<object | null>(null);
  const useIdrFramesRef = useRef(false);
  const probedDurationRef = useRef<number | undefined>(undefined);

  // Fallback browser-playable MP4 preview generated for formats <video> can't play natively (e.g. WMV).
  // Strictly for preview/trimming: the original `file` is always used for probing and conversion.
  const [videoPreview, setVideoPreview] = useState<FallbackVideoPreviewState | null>(null);
  const [previewAsset, setPreviewAsset] = useState<{
    url: string;
    mode: PreviewMode;
    storageFolder?: string[];
  } | null>(null);
  const nativeVideoFailedRef = useRef(false);
  const previewToken = useRef<object | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewPromiseRef = useRef<Promise<void> | null>(null);
  // Release any generated preview URL and OPFS folder when replaced or unmounted.
  useEffect(() => () => {
    if (!previewAsset) return;
    URL.revokeObjectURL(previewAsset.url);
    if (previewAsset.storageFolder) void discardOutput(previewAsset.storageFolder);
  }, [previewAsset]);

  // The last converted file (whether kept on disk in OPFS or held in memory), shown in
  // <OutputPreview> for playback, re-download, or chaining as the next input.
  const [output, setOutput] = useState<ConvertedFile | null>(null);
  // If the user clicked "Use as input" on an OPFS-backed output, its folder is kept here so
  // the output cleanup effect won't delete it while it's still being read as the input.
  const inputStorageFolderRef = useRef<string[] | undefined>(undefined);
  // Release the output's object URL and OPFS folder (unless promoted to input) when replaced or unmounted.
  useEffect(() => () => {
    if (!output) return;
    URL.revokeObjectURL(output.url);
    if (output.storageFolder && output.storageFolder !== inputStorageFolderRef.current) {
      void discardOutput(output.storageFolder);
    }
  }, [output]);
  // Release any OPFS folder still backing a chained input when the page unmounts.
  useEffect(() => () => {
    if (inputStorageFolderRef.current) {
      void discardOutput(inputStorageFolderRef.current);
      inputStorageFolderRef.current = undefined;
    }
  }, []);

  // The FFmpeg instance, which runs in a background worker.
  const ffmpegRef = useRef<FFmpeg | null>(null);
  // Identifies the running conversion. Cancelling sets it to null, and from then on
  // that conversion's progress updates are ignored (see isActive in onConvertClicked).
  const session = useRef<object | null>(null);
  // Cooperative cancellation signal for the running conversion, plus a fallback timer that
  // terminates the worker only if the core fails to unwind promptly.
  const abortControllerRef = useRef<AbortController | null>(null);
  const cancelFallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCancelFallback = useCallback(() => {
    if (cancelFallbackRef.current !== null) {
      clearTimeout(cancelFallbackRef.current);
      cancelFallbackRef.current = null;
    }
  }, []);

  /** Terminate the current FFmpeg worker without touching conversion session state. */
  const resetWorker = useCallback(() => {
    const current = ffmpegRef.current;
    ffmpegRef.current = null;
    current?.terminate();
  }, []);

  /** Terminate the FFmpeg worker immediately (used on unmount, non-isolated cancel, or abort timeout). */
  const stopWorker = useCallback(() => {
    clearCancelFallback();
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    previewToken.current = null;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    previewPromiseRef.current = null;
    session.current = null;
    resetWorker();
  }, [clearCancelFallback, resetWorker]);

  /**
   * Cancel any in-progress fallback preview generation. Uses cooperative AbortSignal when
   * cross-origin isolated so the WASM core stays warm; terminates the worker if it doesn't
   * unwind promptly or when SharedArrayBuffer is unavailable.
   */
  const abortPreview = useCallback(async (nextState: FallbackVideoPreviewState | null = null) => {
    previewToken.current = null;
    const controller = previewAbortRef.current;
    const pending = previewPromiseRef.current;
    previewAbortRef.current = null;
    previewPromiseRef.current = null;
    setVideoPreview(nextState);
    if (!controller && !pending) return;

    const canAbortCooperatively = Boolean(
      controller && globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined',
    );
    if (canAbortCooperatively && controller) {
      controller.abort();
      if (pending) {
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          pending,
          new Promise<void>(resolve => {
            timer = setTimeout(() => { timedOut = true; resolve(); }, ABORT_GRACE_MS);
          }),
        ]);
        clearTimeout(timer);
        if (timedOut) resetWorker();
      }
    } else if (pending) {
      resetWorker();
    }
  }, [resetWorker]);

  // Create FFmpeg when the page opens, and stop it when the visitor leaves the page.
  useEffect(() => {
    ffmpegRef.current = new FFmpeg();
    return stopWorker;
  }, [stopWorker]);

  // The crash has been reported, so coming back to this page later doesn't report it again.
  // Then clear the mark whenever the visitor leaves the page normally.
  useEffect(() => {
    crashedDuring = null;
    window.addEventListener('pagehide', markConversionEnded);
    return () => window.removeEventListener('pagehide', markConversionEnded);
  }, []);

  // How much the browser says this site may still store on disk, in bytes, which is where
  // converted files are kept (see outputStorage.ts). 0 if it can't keep them there, and until
  // it's known, and Infinity if the browser only says it's plenty (Chrome never reports more than
  // 10 GiB, however much it really allows; see freeOutputSpace). It's only used for the warning
  // below (see largeForDevice).
  const [outputSpace, setOutputSpace] = useState(0);
  // When the page opens: find that out, and delete the converted files left on disk by tabs
  // that have since closed (nothing can be relied on to run when a tab closes).
  useEffect(() => {
    void removeAbandonedOutputs();
    void freeOutputSpace().then(setOutputSpace);
  }, []);

  // Remember the format and settings for next time, whenever they change.
  useEffect(() => saveSettings({ codec, settings }), [codec, settings]);

  // ---------------------------------------------------------------------------
  // Values worked out from the state on every render.
  // ---------------------------------------------------------------------------

  const inputFilename = file?.name ?? '';
  // The selected format's entry in formats.tsx: its label, extension, args, Panel and flags.
  const format = FORMATS[codec];
  // Whether the output is re-encoded/copied video, still image / frame capture, or audio.
  const isImageInput = file !== undefined && isImageFile(file);
  const isImage = settings.outputType === 'image';
  const isVideo = settings.outputType === 'video';
  const isAudio = settings.outputType === 'audio';
  // The selected file's streams and duration, once ffprobe has read them.
  const probedInfo = mediaInfo?.status === 'ready' ? mediaInfo.info : undefined;
  const audioStreams = probedInfo
    ? probedInfo.streams.filter(stream => stream.type === 'audio') : [];
  const videoStream = probedInfo?.streams.find(stream => stream.type === 'video');
  // False when ffprobe found no video stream: then "Keep the video" isn't offered and the
  // conversion behaves as if "I want an audio file" is selected.
  const hasVideoStream = !(probedInfo && !videoStream);
  const isVideoInput = !isImageInput && Boolean(file && (videoStream !== undefined || (hasVideoStream && isVideoFile(file))));
  const originalContainer = isVideoInput ? originalContainerOf(file?.name) : undefined;
  const keepsVideo = Boolean(format.keepVideo && settings.isKeepVideo && hasVideoStream);
  // Settings with that applied, for working out the arguments.
  const effectiveSettings = hasVideoStream || !settings.isKeepVideo ? settings : { ...settings, isKeepVideo: false };
  // Whether the output can hold every audio track (MKA, or when keeping the video).
  const allowsAll = allowsAllAudioTracks(codec, effectiveSettings, isVideo && !isVideoInput ? undefined : file?.name);
  // Keeping the video makes the output about as large as the input. The converted file is
  // written to disk, in the browser's private storage, so its size doesn't matter to memory.
  // But where the browser can't keep it there, or says it hasn't the space for it (as in a
  // private window), it's held in memory until it's downloaded, so warn when it's large for
  // this device's memory. (A browser that only says it has plenty of space, however large the
  // file, never gets the warning: outputSpace is then Infinity.) Keeping the video of a 600 MB MP4 in Chromium took about 3.8 times
  // the output's size in memory at the peak (see "File size and memory" in the README).
  const largeForDevice = !manualMode && isAudio && file !== undefined && keepsVideo
    && file.size > outputSpace
    && deviceMemoryGB !== undefined && file.size > deviceMemoryGB * 1024 ** 3 / 4;
  // The audio track that will be converted: the user's choice, else all tracks for MKA and the
  // first track for every other format. "All" falls back to the first track if the user then
  // switches to a format that holds only one.
  const audioTrack: AudioTrack = chosenTrack === 'all' && !allowsAll ? 0
    : chosenTrack ?? (isAudio && format.allAudioTracks ? 'all' : 0);
  // Offer preview/trim/crop step whenever a file is selected.
  const offersTrim = file !== undefined;
  // Video-to-image captures a single frame at `frameTime` instead of trimming a range.
  const frameCaptureMode = isImage && !isImageInput && hasVideoStream;
  // Show the trimmer/preview when the user opts in, or automatically in video frame-capture mode.
  const showTrimmer = trimEnabled || frameCaptureMode;
  useEffect(() => {
    trimActiveRef.current = showTrimmer;
  }, [showTrimmer]);
  // Offer interactive crop & rotate for images and re-encoded video outputs (not stream copy).
  const allowTransform = (isImage || (isVideo && videoEncoderOf(settings) !== 'copy')) && (isImageInput || hasVideoStream);
  // Offer strict IDR-frame trimming whenever trimming a video stream for video or keep-video output.
  const allowIdrMode = !frameCaptureMode && !isImageInput && hasVideoStream && (isVideo || keepsVideo);
  const idrModeActive = showTrimmer && allowIdrMode && useIdrFrames;
  // Strip IDR-only flags when IDR mode isn't active (e.g. switched to audio-only output).
  const effectiveTrim: Trim | undefined = offersTrim && showTrimmer && trim
    ? (idrModeActive ? trim : { start: trim.start, end: trim.end })
    : undefined;
  const effectiveCrop = showTrimmer && allowTransform ? crop : null;
  const effectiveRotate = showTrimmer && allowTransform ? rotate : 0;
  // Preview player kind for the selected input.
  const trimMediaKind: 'video' | 'audio' | 'image' = isImageInput
    ? 'image'
    : isVideoInput
      ? 'video' : 'audio';
  const previewStepTitle = isImageInput
    ? 'Crop & rotate (optional)'
    : frameCaptureMode
      ? 'Pick frame, crop & rotate'
      : allowTransform
        ? 'Trim, crop & rotate (optional)'
        : 'Trim (optional)';
  const trimToggleLabel = isImageInput
    ? 'Crop or rotate this image'
    : allowTransform
      ? 'Trim, crop, or rotate this video'
      : trimMediaKind === 'video'
        ? 'Trim this video'
        : 'Trim this audio';
  // The steps after "Pick a format" move down one when the preview/trim step is shown.
  const afterTrim = offersTrim ? 1 : 0;
  // Whether there's audio in the output to pick a track for.
  const hasAudio = isAudio || (isVideo && videoHasAudio(settings, originalContainer));
  // Output type choices adapt to the input: still images only offer Image, while videos also offer frame capture.
  const outputTypeOptions: readonly (readonly ['audio' | 'video' | 'image', string])[] = isImageInput
    ? [['image', 'Image']]
    : file && !hasVideoStream
      ? [['audio', 'Audio'], ['video', 'Video']]
      : [['audio', 'Audio'], ['video', 'Video'], ['image', file ? 'Image (frame)' : 'Image']];
  // Change one setting, e.g. update('mp3Bitrate', '256'). It copies the settings object
  // rather than editing it, because React only notices a change when it gets a new object.
  const update = useCallback<SetSetting>((key, value) => setSettings(previous => ({ ...previous, [key]: value })), []);

  // Picking a video container sets its default audio handling.
  useVideoAudioDefault(settings, update, originalContainer);

  // Live FFmpeg command preview computed reactively from the current UI settings.
  const livePreview = (() => {
    if (!file || manualMode || !outputName.trim()) return null;
    try {
      const result = isImage
        ? createImageArgs(file.name, settings, outputName.trim(), {
            isVideoInput: !isImageInput,
            frameTime: frameCaptureMode ? frameTime : undefined,
            crop: effectiveCrop,
            rotate: effectiveRotate,
            width: videoStream?.width,
            height: videoStream?.height,
          })
        : isVideo
          ? createVideoArgs(
              file.name,
              settings,
              outputName.trim(),
              audioTrack,
              videoThreadArgs(),
              effectiveTrim,
              {
                crop: effectiveCrop,
                rotate: effectiveRotate,
                width: videoStream?.width,
                height: videoStream?.height,
                fps: videoStream?.fps,
                duration: probedInfo?.duration,
              },
            )
          : createFFmpegArgs(file.name, codec, effectiveSettings, outputName.trim(), audioTrack, effectiveTrim);
      return {
        args: result.ffmpegArgs,
        outputFilename: result.outputFilename,
        command: `ffmpeg ${formatCommand(result.ffmpegArgs)}`,
      };
    } catch {
      return null;
    }
  })();

  // Rough output size estimate shown near the output filename as settings change.
  const selectedAudioStreams = audioTrack === 'all'
    ? audioStreams
    : audioStreams[audioTrack] ? [audioStreams[audioTrack]] : [];
  const sumBitrates = (streams: readonly StreamInfo[]): number | undefined => {
    if (streams.length === 0) return undefined;
    let total = 0;
    for (const stream of streams) {
      if (!stream.bitrate || stream.bitrate <= 0) return undefined;
      total += stream.bitrate;
    }
    return total;
  };
  const estimatedBytes = file && !manualMode
    ? estimateOutputBytes({
        fileSize: file.size,
        codec,
        settings: effectiveSettings,
        hasVideoStream,
        isImageInput,
        originalContainer,
        hasAudioStream: probedInfo ? audioStreams.length > 0 : undefined,
        audioBitrate: sumBitrates(selectedAudioStreams),
        inputAudioBitrate: sumBitrates(audioStreams),
        outputAudioTracks: selectedAudioStreams.length > 0 ? selectedAudioStreams.length : 1,
        duration: probedInfo?.duration,
        width: videoStream?.width,
        height: videoStream?.height,
        fps: videoStream?.fps,
        trim: offersTrim && !isImage ? (effectiveTrim ?? null) : null,
        crop: effectiveCrop,
        rotate: effectiveRotate,
      })
    : null;

  const copyPreviewCommand = () => {
    if (!livePreview) return;
    void navigator.clipboard?.writeText(livePreview.command).then(() => {
      setCopiedCommand(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedCommand(false);
        copyTimerRef.current = null;
      }, 1500);
    }).catch(() => {});
  };

  const editInManualMode = () => {
    if (!livePreview || !file) return;
    setManualCommandInput(extractManualTail(livePreview.args, file.name));
    manualModeRef.current = true;
    setManualMode(true);
    if (previewPromiseRef.current) void abortPreview({ status: 'cancelled' });
  };

  // ---------------------------------------------------------------------------
  // Event handlers.
  // ---------------------------------------------------------------------------

  /** Generate a browser-playable MP4 preview (with audio) for a video the browser can't decode natively. */
  const startVideoPreview = useCallback((
    targetFile: File,
    info: MediaInfo | undefined,
    { forceTranscode = false }: { forceTranscode?: boolean } = {},
  ) => {
    if (session.current) return;
    const instance = ffmpegRef.current ?? new FFmpeg();
    ffmpegRef.current = instance;
    const token = {};
    previewToken.current = token;
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const videoCodec = info?.streams.find(stream => stream.type === 'video')?.codec;
    const initialMode: PreviewMode = !forceTranscode && canRemuxForPreview(videoCodec) ? 'remux' : 'transcode';
    setPreviewAsset(null);
    setVideoPreview({ status: 'generating', mode: initialMode });

    const isActive = () => previewToken.current === token && ffmpegRef.current === instance && !session.current;
    const run = generateVideoPreview(instance, {
      file: targetFile,
      duration: info?.duration,
      videoCodec,
      forceTranscode,
      signal: controller.signal,
      isActive,
      onProgress: ({ mode, percent }) => {
        if (!isActive()) return;
        setVideoPreview(previous =>
          previous?.status === 'generating' && previous.mode === mode && previous.percent === percent
            ? previous
            : { status: 'generating', mode, percent },
        );
      },
    }).then(
      generated => {
        if (!isActive()) {
          URL.revokeObjectURL(generated.url);
          if (generated.storageFolder) void discardOutput(generated.storageFolder);
          return;
        }
        setPreviewAsset({ url: generated.url, mode: generated.mode, storageFolder: generated.storageFolder });
        setVideoPreview({ status: 'ready', url: generated.url, mode: generated.mode });
      },
      () => {
        if (!isActive()) return;
        if (!instance.loaded) ffmpegRef.current = null;
        setVideoPreview({ status: 'failed' });
      },
    ).finally(() => {
      if (previewToken.current === token) {
        previewAbortRef.current = null;
        previewPromiseRef.current = null;
      }
    });
    previewPromiseRef.current = run;
  }, []);

  /** Auto-start fallback preview generation for short/remuxable videos, or prompt for very long ones. */
  const maybeStartVideoPreview = useCallback((targetFile: File, info: MediaInfo | undefined) => {
    if (session.current || manualModeRef.current || !trimActiveRef.current) return;
    if (shouldAutoGeneratePreview(targetFile, info)) {
      startVideoPreview(targetFile, info);
    } else {
      setVideoPreview({ status: 'prompt' });
    }
  }, [startVideoPreview]);

  /** Toggle the optional trimmer/preview section; abort any in-flight preview when collapsed. */
  const onTrimEnabledChange = (enabled: boolean) => {
    setTrimEnabled(enabled);
    trimActiveRef.current = enabled || frameCaptureMode;
    if (!enabled) {
      // Abort an in-progress fallback preview so FFmpeg isn't busy in the background; keep an
      // already-finished preview cached in case the user re-enables trimming for the same file.
      if (previewPromiseRef.current !== null || videoPreview?.status === 'preparing') {
        void abortPreview(null);
      } else if (videoPreview?.status === 'cancelled' || videoPreview?.status === 'failed') {
        setVideoPreview(null);
      }
    }
  };

  /** Called when the browser's native <video> element cannot decode the selected file (e.g. WMV). */
  const onNativePreviewError = () => {
    if (!file || isImageFile(file)) return;
    nativeVideoFailedRef.current = true;
    if (videoPreview !== null) return;
    if (!mediaInfo || mediaInfo.status === 'loading') {
      setVideoPreview({ status: 'preparing' });
      return;
    }
    maybeStartVideoPreview(file, probedInfo);
  };

  /** If a fast-remuxed MP4 preview wasn't playable either (e.g. 10-bit H.264), retry with full transcode. */
  const onFallbackPreviewError = () => {
    if (file && videoPreview?.status === 'ready' && videoPreview.mode === 'remux') {
      startVideoPreview(file, probedInfo, { forceTranscode: true });
      return;
    }
    setPreviewAsset(null);
    setVideoPreview({ status: 'failed' });
  };

  const onGeneratePreview = () => {
    if (!file || session.current) return;
    startVideoPreview(file, probedInfo);
  };

  const onCancelPreview = () => {
    void abortPreview({ status: 'cancelled' });
  };

  /** Toggle strict IDR-frame trimming; enabling switches Video encoder to Copy video (still changeable). */
  const onUseIdrFramesChange = (enabled: boolean) => {
    useIdrFramesRef.current = enabled;
    setUseIdrFrames(enabled);
    if (!enabled) {
      setTrim(current => (current ? { start: current.start, end: current.end } : null));
      return;
    }
    if (isVideo) update('videoEncoder', 'copy');
    if (!file) return;
    if (idrState?.status === 'ready') {
      const snapDuration = probedDurationRef.current;
      if (snapDuration) {
        const points = buildCutPoints(idrState.result.keyframes, snapDuration);
        if (points.length >= 2) {
          setTrim(current => (current ? snapTrimToCutPoints(points, current.start, current.end) : null));
        }
      }
      return;
    }
    if (idrState?.status === 'loading') return;

    const targetFile = file;
    const codecHint = videoStream?.codec;
    const token = {};
    idrToken.current = token;
    setIdrState({ status: 'loading' });
    void (async () => {
      if (previewPromiseRef.current) await abortPreview({ status: 'cancelled' });
      if (idrToken.current !== token) return;
      const instance = ffmpegRef.current ?? new FFmpeg();
      ffmpegRef.current = instance;
      const active = () => idrToken.current === token && ffmpegRef.current === instance;
      probeKeyframes(instance, targetFile, codecHint, active).then(
        result => {
          if (!active()) return;
          setIdrState({ status: 'ready', result });
          if (!useIdrFramesRef.current) return;
          setTrim(current => {
            if (!current) return null;
            const snapDuration = probedDurationRef.current ?? Math.max(current.end, result.keyframes.at(-1)?.time ?? 0);
            const points = buildCutPoints(result.keyframes, snapDuration);
            return points.length >= 2 ? snapTrimToCutPoints(points, current.start, current.end) : null;
          });
        },
        () => { if (active()) setIdrState({ status: 'failed' }); },
      );
    })();
  };

  /** Select a browser-readable `currentFile` as the active input and start probing it. */
  const activateFile = (currentFile: File | undefined) => {
    // Forget the previous file's information, preview, track choice, and visual edits.
    probeToken.current = null;
    idrToken.current = null;
    useIdrFramesRef.current = false;
    probedDurationRef.current = undefined;
    nativeVideoFailedRef.current = false;
    trimActiveRef.current = false;
    void abortPreview(null);
    setPreviewAsset(null);
    setMediaInfo(null);
    setChosenTrack(null);
    setTrimEnabled(false);
    setTrim(null);
    setUseIdrFrames(false);
    setIdrState(null);
    setCrop(null);
    setRotate(0);
    setFrameTime(0);
    setFile(currentFile);
    if (!currentFile) return;
    setAlert(null);
    // Pick a sensible default output type for the chosen file.
    update('outputType', isImageFile(currentFile) ? 'image' : isVideoFile(currentFile) ? 'video' : 'audio');
    // Suggest the input's name as the output name, e.g. "song.wav" -> "song".
    setOutputName(withoutExtension(currentFile.name));
    // Start downloading FFmpeg (about 12 MB compressed) while the user picks settings. If it fails,
    // it's tried again when they click Convert.
    const instance = ffmpegRef.current ?? new FFmpeg();
    ffmpegRef.current = instance;
    void loadFFmpeg(instance, () => ffmpegRef.current === instance).catch(() => {});
    // Then read the file's duration and streams with ffprobe. This can't interfere with a
    // conversion: FFmpeg runs one command at a time, and the probe uses its own files.
    const token = {};
    probeToken.current = token;
    // False once another file is chosen or FFmpeg is stopped, so stale results are dropped.
    const probeActive = () => probeToken.current === token && ffmpegRef.current === instance;
    setMediaInfo({ status: 'loading' });
    probeFile(instance, currentFile, probeActive).then(
      info => {
        if (!probeActive()) return;
        probedDurationRef.current = info.duration;
        setMediaInfo({ status: 'ready', info });
        if (nativeVideoFailedRef.current) {
          if (info.streams.some(stream => stream.type === 'video')) {
            maybeStartVideoPreview(currentFile, info);
          } else {
            setVideoPreview(null);
          }
        }
      },
      () => {
        if (!probeActive()) return;
        setMediaInfo({ status: 'failed' });
        if (nativeVideoFailedRef.current && isVideoFile(currentFile)) {
          maybeStartVideoPreview(currentFile, undefined);
        }
      },
    );
  };

  /** Select `currentFile`, decoding HEIC/HEIF images to PNG on demand first. */
  const selectFile = (currentFile: File | undefined) => {
    if (currentFile && isHeifFile(currentFile)) {
      const token = {};
      probeToken.current = token;
      setAlert({ severity: 'info', message: 'Decoding HEIC image…' });
      void decodeHeifToPng(currentFile).then(
        decoded => { if (probeToken.current === token) activateFile(decoded); },
        error => {
          if (probeToken.current === token) {
            setAlert({
              severity: 'error',
              message: `Could not decode HEIC image: ${error instanceof Error ? error.message : String(error)}`,
            });
          }
        },
      );
      return;
    }
    activateFile(currentFile);
  };

  /** Called when a file is picked or dropped. */
  const onFile = (currentFile: File | undefined) => {
    // The input can't change during a conversion.
    if (session.current) return;
    if (inputStorageFolderRef.current) {
      void discardOutput(inputStorageFolderRef.current);
      inputStorageFolderRef.current = undefined;
    }
    selectFile(currentFile);
  };

  /** Chain the completed conversion directly as the next input without copying it into memory. */
  const onUseOutputAsInput = (converted: ConvertedFile) => {
    if (session.current) return;
    const previousInputFolder = inputStorageFolderRef.current;
    // Transfer OPFS ownership to the input slot before clearing `output`, so the cleanup
    // effect keeps this folder alive while it backs the new input.
    inputStorageFolderRef.current = converted.storageFolder;
    if (previousInputFolder && previousInputFolder !== converted.storageFolder) {
      void discardOutput(previousInputFolder);
    }
    setOutput(null);
    selectFile(converted.file);
  };

  /**
   * Cancel the running conversion cooperatively via AbortSignal when cross-origin isolated so
   * the loaded WASM core stays warm for the next conversion, falling back to terminating the
   * worker if it doesn't unwind within ABORT_GRACE_MS (or when SharedArrayBuffer is unavailable).
   */
  const cancel = () => {
    session.current = null;
    const controller = abortControllerRef.current;
    const canAbortCooperatively = Boolean(
      controller && globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined',
    );
    if (canAbortCooperatively && controller) {
      controller.abort();
      clearCancelFallback();
      cancelFallbackRef.current = setTimeout(() => {
        cancelFallbackRef.current = null;
        stopWorker();
      }, ABORT_GRACE_MS);
    } else {
      stopWorker();
    }
    markConversionEnded();
    setIsConverting(false);
    setAlert({ severity: 'info', message: 'Conversion cancelled.' });
    setStatus({ stage: 'Cancelled' });
  };

  const onConvertClicked = () => {
    // Ignore clicks while a conversion is running.
    if (session.current) return;
    if (file === undefined) {
      setAlert({ severity: 'error', message: 'You must select an input file.' });
      return;
    }
    if (!manualMode && !outputName.trim()) {
      setAlert({ severity: 'error', message: 'Please enter an output filename.' });
      return;
    }
    if (!manualMode && idrModeActive && idrState?.status === 'loading') {
      setAlert({ severity: 'info', message: 'Wait for IDR frames to finish loading before converting.' });
      return;
    }

    setAlert(null);
    setFfmpegCommand('');

    // Work out the FFmpeg arguments: from the user's own command in manual mode,
    // otherwise from the chosen format and settings. Both throw an Error with a message
    // for the user if something is wrong (e.g. an invalid output filename).
    let ffmpegArgs: string[];
    let outputFilename: string;
    try {
      ({ ffmpegArgs, outputFilename } = manualMode
        ? manualCommandArgs(file.name, manualCommandInput)
        : isImage
          ? createImageArgs(file.name, settings, outputName.trim(), {
              isVideoInput: !isImageInput,
              frameTime: frameCaptureMode ? frameTime : undefined,
              crop: effectiveCrop,
              rotate: effectiveRotate,
              width: videoStream?.width,
              height: videoStream?.height,
            })
          : isVideo
            ? createVideoArgs(
                file.name,
                settings,
                outputName.trim(),
                audioTrack,
                videoThreadArgs(),
                effectiveTrim,
                {
                  crop: effectiveCrop,
                  rotate: effectiveRotate,
                  width: videoStream?.width,
                  height: videoStream?.height,
                  fps: videoStream?.fps,
                  duration: probedInfo?.duration,
                },
              )
            : createFFmpegArgs(file.name, codec, effectiveSettings, outputName.trim(), audioTrack, effectiveTrim));
    } catch (error) {
      setAlert({ severity: 'error', message: (error as Error).message });
      return;
    }

    // If a previous cooperative cancel hasn't finished unwinding yet, replace the worker cleanly.
    if (cancelFallbackRef.current !== null) stopWorker();

    // Show the command as it would be typed in a terminal.
    setFfmpegCommand(`ffmpeg ${formatCommand(ffmpegArgs)}`);
    // Mark this conversion as the current one. isActive() turns false if it's cancelled
    // or the page closes, and convertFile then stops reporting progress.
    const currentSession = {};
    session.current = currentSession;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const targetFile = file;
    const knownTimeline = !manualMode && !isImage;
    const outputDuration = !manualMode && !isImage && effectiveTrim ? effectiveTrim.end - effectiveTrim.start : undefined;
    const shouldAbortPreview = previewPromiseRef.current !== null || videoPreview?.status === 'preparing';
    setLogs('');
    setOutput(null);
    setIsConverting(true);
    markConversionStarted(targetFile.name);

    void (async () => {
      if (shouldAbortPreview) {
        await abortPreview({ status: 'cancelled' });
        if (session.current !== currentSession) return;
      }
      // Reuse the loaded worker when available; create a new one after a hard stop or crash.
      const ffmpeg = ffmpegRef.current ?? new FFmpeg();
      ffmpegRef.current = ffmpeg;
      const isActive = () => session.current === currentSession && ffmpegRef.current === ffmpeg;
      try {
        // Run the conversion in the background against the original input file (never the preview).
        await convertFile(ffmpeg, {
          file: targetFile,
          ffmpegArgs,
          outputFilename,
          // Manual commands and single-image outputs don't have a meaningful duration percentage.
          knownTimeline,
          // When trimmed, a percentage is of the trimmed part.
          outputDuration,
          signal: controller.signal,
          isActive,
          onAlert: (severity, message) => setAlert({ severity, message }),
          onStatus: setStatus,
          // Keep only the last 100,000 characters of the log, so a long conversion can't use up memory.
          onLog: message => setLogs(previous => (previous + message + '\n').slice(-100_000)),
          onOutput: converted => {
            // Keep the converted file for preview, re-download, and chaining, or free it if this
            // conversion was cancelled meanwhile.
            if (isActive()) {
              setOutput(converted);
            } else {
              URL.revokeObjectURL(converted.url);
              if (converted.storageFolder) void discardOutput(converted.storageFolder);
            }
          },
        });
      } finally {
        // Cooperative cancel finished unwinding cleanly: keep the worker warm and cancel the kill timer.
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          clearCancelFallback();
        }
        if (isActive()) {
          markConversionEnded();
          session.current = null;
          setIsConverting(false);
          // If FFmpeg stopped responding, convertFile stopped its worker: start a fresh one next time.
          if (!ffmpeg.loaded) ffmpegRef.current = null;
        }
      }
    })();
  };

  // ---------------------------------------------------------------------------
  // What's shown on the page.
  // ---------------------------------------------------------------------------

  // Audio track picker. Shown when ffprobe has found more than one audio track.
  // Otherwise (or before ffprobe finishes, or if it fails) the default is used.
  const audioTrackPicker = hasAudio && audioStreams.length > 1 && (
    <SelectField id="audio_track" label="Audio track" value={String(audioTrack)}
      onChange={value => setChosenTrack(value === 'all' ? 'all' : Number(value))}
      options={[
        ...(allowsAll ? [['all', 'All audio tracks'] as const] : []),
        // The value is the track's position among the audio tracks (0 is the first): -map 0:a:<position>.
        ...audioStreams.map((stream, position) => [String(position), trackLabel(stream)] as const),
      ]} />
  );

  return (
    <div className="max-w-2xl mx-auto">
      {/* Page header. */}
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
        {/* All the inputs. A disabled <fieldset> disables every control inside it, so nothing can
            change during a conversion. Status and Cancel are outside it, so Cancel stays usable. */}
        <fieldset disabled={isConverting} aria-label="Conversion settings" className="border-0 m-0 p-0 min-w-0">
          {/* File picker, and the file's duration and streams once ffprobe has read them. */}
          <Step n={1} title="Choose a file">
            <FileInput onFile={onFile} filename={inputFilename} disabled={isConverting} />
            {mediaInfo && <MediaInfoPanel state={mediaInfo} showNoAudioWarning={!isImage && !isImageInput} />}
            <div className="mt-4 text-left">
              <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-slate-300 hover:text-white">
                <input
                  type="checkbox"
                  className="checkbox"
                  checked={manualMode}
                  onChange={event => {
                    const enabled = event.target.checked;
                    manualModeRef.current = enabled;
                    setManualMode(enabled);
                    if (enabled && previewPromiseRef.current) void abortPreview({ status: 'cancelled' });
                  }}
                />
                Write my own FFmpeg command
              </label>
            </div>
          </Step>

          {manualMode ? (
            // Manual mode: one text box for the rest of the command. The fixed start,
            // "ffmpeg -i <input>", is shown in front of it.
            <Step n={2} title="Enter FFmpeg command">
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
            // Normal mode: choose a format and its settings.
            <>
              <Step n={2} title="Pick a format">
                {outputTypeOptions.length > 1 && (
                  <ChoiceGroup ariaLabel="Output type" name="output_type" value={settings.outputType}
                    onChange={value => {
                      update('outputType', value);
                      if (value !== 'image' && !trimEnabled && (previewPromiseRef.current !== null || videoPreview?.status === 'preparing')) {
                        void abortPreview(null);
                      }
                    }}
                    options={outputTypeOptions} className="mt-0 mb-4" />
                )}

                {isImage ? <ImageFormatPicker settings={settings} set={update} /> : isVideo ? (
                  <VideoFormatPicker settings={settings} set={update} originalContainer={originalContainer} />
                ) : (
                  // "Desired format" dropdown, with one option per entry in FORMATS, e.g. ['MP3', 'MP3 (.mp3)'].
                  <SelectField id="codecs" label="Desired format" value={codec}
                    onChange={value => setCodec(value as Codec)}
                    options={Object.entries(FORMATS).map(([value, { label }]) => [value, label] as const)} />
                )}

                {/* For video, the track picker is in the Audio subsection of "Encoder settings" instead. */}
                {isAudio && audioTrackPicker}
              </Step>

              {/* Preview, trim / frame picker, and interactive crop & rotate (opt-in unless picking a frame). */}
              {offersTrim && (
                <Step n={3} title={previewStepTitle}>
                  {!frameCaptureMode && (
                    <div className={`text-left ${trimEnabled ? 'mb-4' : ''}`}>
                      <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-slate-300 hover:text-white">
                        <input
                          type="checkbox"
                          className="checkbox"
                          checked={trimEnabled}
                          onChange={event => onTrimEnabledChange(event.target.checked)}
                        />
                        {trimToggleLabel}
                      </label>
                    </div>
                  )}
                  {showTrimmer && (
                    <VideoTrimmer
                      file={file}
                      mediaKind={trimMediaKind}
                      trim={trim}
                      onChange={setTrim}
                      allowIdrMode={allowIdrMode}
                      useIdrFrames={useIdrFrames}
                      onUseIdrFramesChange={onUseIdrFramesChange}
                      idrState={idrState}
                      frameCaptureMode={frameCaptureMode}
                      frameTime={frameTime}
                      onFrameTimeChange={setFrameTime}
                      duration={probedInfo?.duration}
                      width={videoStream?.width}
                      height={videoStream?.height}
                      fps={videoStream?.fps}
                      // Failed, or read the file but found no duration.
                      probeFailed={mediaInfo?.status === 'failed' || (mediaInfo?.status === 'ready' && !mediaInfo.info.duration)}
                      allowTransform={allowTransform}
                      crop={crop}
                      onCropChange={setCrop}
                      rotate={rotate}
                      onRotateChange={setRotate}
                      fallbackPreview={videoPreview}
                      onNativePreviewError={onNativePreviewError}
                      onFallbackPreviewError={onFallbackPreviewError}
                      onGeneratePreview={onGeneratePreview}
                      onCancelPreview={onCancelPreview}
                    />
                  )}
                </Step>
              )}

              <Step n={3 + afterTrim} title="Encoder settings">
                {isImage
                  ? <ImageEncoderSettings settings={settings} set={update} />
                  : isVideo
                    ? <VideoEncoderSettings
                        settings={settings}
                        set={update}
                        originalContainer={originalContainer}
                        audioTrackPicker={audioTrackPicker}
                        hasDuration={Boolean(effectiveTrim || probedInfo?.duration)}
                      />
                    : <format.Panel settings={settings} set={update} />}

                {/* Options every format shares, shown only where they apply. */}
                {/* Keep the input's video: only for formats that can go into a video file (keepVideo). */}
                {isAudio && format.keepVideo && hasVideoStream && (
                  <div>
                    <YesNoRadio name="keep_video" label="Output" value={settings.isKeepVideo}
                      onChange={value => update('isKeepVideo', value)}
                      yesLabel="Keep the video (if applicable)" noLabel="I want an audio file" />
                  </div>
                )}

                {/* Downmix to stereo, when the audio is encoded rather than copied. */}
                {isAudio && !format.copiesAudio && <DownmixControl stereoOnly={Boolean(format.stereoOnly)}
                  value={settings.downmixToStereo} onChange={value => update('downmixToStereo', value)} />}
              </Step>

              <Step n={4 + afterTrim} title="Name the output">
                {/* Output filename, without the extension; createFFmpegArgs adds the format's or container's. */}
                <TextField
                  id="output_name"
                  label="Output filename"
                  value={outputName}
                  onChange={e => setOutputName(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={200}
                  className="mx-auto my-3 max-w-80"
                  helperText={(livePreview || estimatedBytes !== null) && (
                    <span className="flex flex-wrap items-center justify-between gap-2 tabular-nums">
                      {livePreview && <span className="font-mono text-slate-300 truncate">{livePreview.outputFilename}</span>}
                      {estimatedBytes !== null && (
                        <span className="text-slate-400">Est. ~{formatBytes(estimatedBytes)}</span>
                      )}
                    </span>
                  )}
                />
              </Step>
            </>
          )}
        </fieldset>

        {largeForDevice && !isConverting && (
          <Alert severity="warning" className="my-4">
            This file is large for this device's memory (about {deviceMemoryGB} GB). Keeping the video
            makes the converted file about as large, and the browser may run out of memory while saving it.
            Closing other tabs can help.
          </Alert>
        )}

        {/* Live FFmpeg command preview before converting, with Copy and "Edit in manual mode". */}
        {!manualMode && livePreview && !isConverting && (
          <section aria-label="Command preview" className="mt-5 text-left rounded-xl bg-black/40 ring-1 ring-white/10 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <span className="text-xs font-medium text-slate-400">Command preview</span>
              <div className="flex items-center gap-1">
                <Button variant="text" onClick={copyPreviewCommand} className="px-2.5 py-0.5 text-xs">
                  {copiedCommand ? 'Copied!' : 'Copy'}
                </Button>
                <Button variant="text" onClick={editInManualMode} className="px-2.5 py-0.5 text-xs">
                  Edit in manual mode
                </Button>
              </div>
            </div>
            <pre className="font-mono text-xs text-slate-300 whitespace-pre-wrap break-all leading-relaxed">
              <span className="text-violet-300">$</span> {livePreview.command}
            </pre>
          </section>
        )}

        {/* Hidden rather than removed during a conversion, so the page layout doesn't jump. */}
        <div className={`mt-6 ${!isConverting ? 'block' : 'hidden'}`}>
          <Button onClick={onConvertClicked} className="w-full py-3 text-[1.05rem]">
            Convert
          </Button>
        </div>

        {/* The command being run, shown only while converting. */}
        <div className={`mt-6 text-left ${isConverting ? 'block' : 'hidden'}`}>
          {ffmpegCommand && (
            <div className="rounded-xl bg-black/50 ring-1 ring-white/10 p-3 font-mono text-xs text-slate-300 break-all">
              <span className="text-slate-500">Running </span>
              <span className="text-violet-300">$</span> {ffmpegCommand}
            </div>
          )}
        </div>

        {/* Progress (stage, percentage, speed, ETA) and the FFmpeg log. */}
        <OperationStatus progress={status} busy={isConverting} logs={logs} />
        {isConverting && (
          <div className="mt-4">
            <Button variant="outline" onClick={cancel}>
              Cancel
            </Button>
          </div>
        )}

        {alert && <Alert severity={alert.severity} className="mt-4">{alert.message}</Alert>}

        {output && !isConverting && (
          <OutputPreview
            output={output}
            onUseAsInput={onUseOutputAsInput}
            onClear={() => setOutput(null)}
          />
        )}
      </div>
    </div>
  );
};

export default Homepage;
