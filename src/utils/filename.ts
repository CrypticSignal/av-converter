/** Lowercase filename extension without the leading dot, or '' when there is no extension. */
export const extensionOf = (filename: string): string => {
  const dot = filename.lastIndexOf('.');
  return dot <= 0 ? '' : filename.slice(dot + 1).toLowerCase();
};

/** "song.final.wav" -> "song.final". Used as the default output filename. */
export const withoutExtension = (filename: string): string => {
  const dot = filename.lastIndexOf('.');
  return dot <= 0 ? filename : filename.slice(0, dot);
};
