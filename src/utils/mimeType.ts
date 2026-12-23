/** MIME types for common audio, video, and image containers produced by FFmpeg. */
const MIME_TYPES: Record<string, string> = {
  // Video
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  ogv: 'video/ogg',
  flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  ts: 'video/mp2t',
  '3gp': 'video/3gpp',
  // Audio
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  aac: 'audio/aac',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  ac3: 'audio/ac3',
  dts: 'audio/vnd.dts',
  caf: 'audio/x-caf',
  mka: 'audio/x-matroska',
  wma: 'audio/x-ms-wma',
  // Image / animated image
  gif: 'image/gif',
  webp: 'image/webp',
  apng: 'image/apng',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

const extensionOf = (filename: string): string => {
  const dot = filename.lastIndexOf('.');
  return dot === -1 ? '' : filename.slice(dot + 1).toLowerCase();
};

/** Best-effort MIME type for a filename, or empty string if unknown. */
export const mimeTypeFor = (filename: string): string => MIME_TYPES[extensionOf(filename)] ?? '';

export type PreviewKind = 'video' | 'audio' | 'image' | 'other';

/** Which browser preview element fits this output file, if any. */
export const previewKindFor = (filename: string, mimeType?: string): PreviewKind => {
  const type = (mimeType || mimeTypeFor(filename)).toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  return 'other';
};
