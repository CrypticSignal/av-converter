// Extensions of video containers, for files the browser gives no MIME type (common for MKV and
// other less common formats, especially on Windows).
const VIDEO_EXTENSIONS = new Set([
  '3g2', '3gp', 'asf', 'avi', 'f4v', 'flv', 'gif', 'm2ts', 'm4v', 'mkv', 'mov', 'mp4', 'mpeg', 'mpg',
  'mts', 'ogv', 'rm', 'ts', 'vob', 'webm', 'wmv',
]);

// Extensions of still image formats (GIF is treated as animated/video above so it defaults to Video
// while still allowing Image output).
const IMAGE_EXTENSIONS = new Set([
  'avif', 'bmp', 'heic', 'heif', 'jpeg', 'jpg', 'png', 'tif', 'tiff', 'webp',
]);

const extensionOf = (filename: string): string => {
  const dot = filename.lastIndexOf('.');
  return dot === -1 ? '' : filename.slice(dot + 1).toLowerCase();
};

/**
 * Whether the file looks like a still image, from its MIME type or else its extension.
 * Used to pick the "Image" output type by default when such a file is selected.
 */
export const isImageFile = (file: Pick<File, 'name' | 'type'>): boolean => {
  if (file.type.startsWith('image/')) return file.type !== 'image/gif';
  if (file.type.startsWith('video/') || file.type.startsWith('audio/')) return false;
  return IMAGE_EXTENSIONS.has(extensionOf(file.name));
};

/**
 * Whether the file looks like a video, from its MIME type or else its extension. Used to pick
 * the "Video" output type by default when such a file is selected.
 */
export const isVideoFile = (file: Pick<File, 'name' | 'type'>): boolean => {
  if (file.type.startsWith('video/') || file.type === 'image/gif') return true;
  if (file.type.startsWith('audio/') || file.type.startsWith('image/')) return false;
  return VIDEO_EXTENSIONS.has(extensionOf(file.name));
};
