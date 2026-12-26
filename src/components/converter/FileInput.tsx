import React, { useState } from "react";
import { BUTTON_CLASSES } from "../ui/Button";
import { formatBytes } from "../../utils/progress";

interface FileInputProps {
  /** Called with the chosen or dropped file. */
  onFile: (file: File | undefined) => void;
  filename: string;
  /** Detected kind of the selected file so the loaded bar shows a video, audio, or image icon. */
  mediaKind?: "video" | "audio" | "image";
  /** Byte size of the selected file, shown in monospace next to the filename when loaded. */
  fileSize?: number;
  disabled?: boolean;
}

// Any audio, video, or image type, plus extensions browsers often don't map to one.
const ACCEPT = [
  "audio/*", "video/*", "image/*",
  ".3g2", ".3gp", ".aac", ".ac3", ".adpcm", ".aif", ".aifc", ".aiff", ".amr", ".amv", ".ape", ".apng", ".asf", ".au", ".avi", ".avif",
  ".bmp", ".caf", ".dts", ".dtshd", ".dv", ".eac3", ".f4v", ".flac", ".flv", ".gif", ".heic", ".heif", ".jpeg", ".jpg",
  ".m2ts", ".m4a", ".m4b", ".m4v", ".mka", ".mkv", ".mlp", ".mov", ".mp2", ".mp3", ".mp4", ".mpeg", ".mpg", ".mts", ".mxf", ".nut",
  ".oga", ".ogg", ".ogv", ".opus", ".png", ".ra", ".rm", ".roq", ".spx", ".thd", ".tif", ".tiff", ".ts", ".tta", ".vob",
  ".w64", ".wav", ".webm", ".webp", ".wma", ".wmv", ".wv",
].join(",");

const MEDIA_BADGE_STYLES: Record<"video" | "audio" | "image", { box: string; label: string }> = {
  video: { box: "bg-accent/12 text-accent-bright border-accent-bright/40", label: "Video" },
  audio: { box: "bg-[#1A211C] text-terminal-muted border-edge-hover", label: "Audio" },
  image: { box: "bg-[#16211A] text-accent-soft border-edge-hover", label: "Image" },
};

const FileKindIcon = ({ kind }: { kind: "video" | "audio" | "image" }) => {
  if (kind === "video") {
    return (
      <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.5" y="5" width="14" height="14" rx="2.5" />
        <path d="m16.5 10 4.5-2.8a.6.6 0 0 1 .9.5v8.6a.6.6 0 0 1-.9.5L16.5 14" />
      </svg>
    );
  }
  if (kind === "image") {
    return (
      <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="2.5" />
        <circle cx="8.5" cy="9.5" r="1.5" />
        <path d="m21 15.5-5-5L5 20" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 18V5l12-2v13" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="16" r="3" />
    </svg>
  );
};

const FileInput: React.FC<FileInputProps> = ({
  onFile,
  filename,
  mediaKind = "audio",
  fileSize,
  disabled = false,
}) => {
  const [dragging, setDragging] = useState(false);

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    // A disabled fieldset blocks native controls, but drag events still fire.
    // Ignore dropped files too so the visible input cannot change mid-conversion.
    if (disabled) return;
    const file = e.dataTransfer.files[0];
    if (file) onFile(file);
  };

  const fileInputEl = (
    <input
      className="sr-only"
      disabled={disabled}
      accept={ACCEPT}
      type="file"
      onChange={e => {
        onFile(e.currentTarget.files?.[0]);
        // Reset so choosing the same file again still fires a change event.
        e.currentTarget.value = "";
      }}
    />
  );

  // Compact selected-file bar once a file is loaded; still supports drag-and-drop replacement.
  if (filename) {
    const badge = MEDIA_BADGE_STYLES[mediaKind];
    return (
      <div
        data-testid="file-drop-zone"
        onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = disabled ? "none" : "copy"; }}
        onDragEnter={e => { e.preventDefault(); setDragging(!disabled); }}
        onDragLeave={e => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={onDrop}
        className={`relative flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-all ${
          dragging
            ? "border-dashed border-accent-bright bg-accent/12 ring-2 ring-accent-bright/20"
            : "border-edge bg-surface-recessed hover:border-edge-hover"
        }`}
      >
        <div className="flex min-w-0 items-center gap-3">
          <div className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg border ${badge.box}`}>
            <FileKindIcon kind={mediaKind} />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-fg" title={filename}>
              {dragging ? "Drop to replace file" : filename}
            </p>
            <p className="flex items-center gap-1.5 text-[11px] text-fg-secondary">
              <span>{badge.label}</span>
              {fileSize !== undefined && (
                <>
                  <span aria-hidden="true" className="text-fg-muted">·</span>
                  <span className="font-mono tabular-nums">{formatBytes(fileSize)}</span>
                </>
              )}
              <span className="hidden sm:inline text-fg-muted">· Drop a file here to replace</span>
            </p>
          </div>
        </div>

        <label
          className={`${BUTTON_CLASSES.outline} h-8 shrink-0 px-3 text-xs
            has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent-bright
            has-disabled:cursor-not-allowed has-disabled:bg-disabled-bg has-disabled:text-fg-disabled
            has-disabled:border-edge-subtle`}
        >
          <span>Change file</span>
          {fileInputEl}
        </label>
      </div>
    );
  }

  // Empty state: inviting dashed dropzone.
  return (
    <div
      data-testid="file-drop-zone"
      onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = disabled ? "none" : "copy"; }}
      onDragEnter={e => { e.preventDefault(); setDragging(!disabled); }}
      onDragLeave={e => {
        // Ignore leaving into a child element; only clear when the pointer leaves the zone.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
      className={`group relative flex w-full flex-col items-center justify-center rounded-xl border border-dashed px-4 py-7 sm:py-9 text-center transition-all duration-150 ${
        dragging
          ? "border-accent-bright bg-accent/12 ring-2 ring-accent-bright/20"
          : "border-edge-hover bg-surface-recessed hover:border-accent-bright/60 hover:bg-[#0D130F]"
      }`}
    >
      <div
        className={`mb-3 grid h-11 w-11 place-items-center rounded-xl border border-edge bg-surface-elevated text-fg-secondary transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:border-edge-hover group-hover:text-accent-bright ${
          dragging ? "border-accent-bright/50 text-accent-bright pulse-ring" : ""
        }`}
      >
        <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 16V4M6 10l6-6 6 6" />
          <path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
        </svg>
      </div>
      {/* A label styled as a button, around the real (visually hidden) file input, which
          stays focusable: the outline shows on the label while the input has keyboard focus. */}
      <label
        className={`${BUTTON_CLASSES.primary} h-9 px-4 text-sm max-w-full cursor-pointer
          has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent-bright
          has-disabled:cursor-not-allowed has-disabled:bg-disabled-bg has-disabled:text-fg-disabled
          has-disabled:border-edge has-disabled:shadow-none`}
      >
        <span className="truncate">Choose a file</span>
        {fileInputEl}
      </label>
      <p className="mt-2.5 text-xs text-fg-muted">
        {dragging ? "Drop to select this file" : "or drag and drop any audio, video or image file here"}
      </p>
    </div>
  );
};

export default FileInput;
