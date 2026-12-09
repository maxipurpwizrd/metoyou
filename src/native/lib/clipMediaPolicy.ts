export const CLIP_COMPRESSION_THRESHOLD_BYTES = 20_000_000;
export const CLIP_MULTIPART_PART_BYTES = 8 * 1024 * 1024;
export const MAX_CLIP_MULTIPART_PARTS = 10_000;
export const MAX_CLIP_VIDEO_BYTES =
  CLIP_MULTIPART_PART_BYTES * MAX_CLIP_MULTIPART_PARTS;
const BYTES_PER_MB = 1_000_000;

export function getClipUploadLimitMessage(maxUploadBytes: number) {
  const maxMegabytes = maxUploadBytes / BYTES_PER_MB;
  const formattedLimit = Number.isInteger(maxMegabytes)
    ? String(maxMegabytes)
    : maxMegabytes.toFixed(1);
  return `Sorry, we can't upload videos over ${formattedLimit} MB right now. Please choose a smaller video.`;
}

export type ClipVideoMetadata = Readonly<{
  type: "image" | "video";
  durationMs: number;
  fileSize: number | null;
}>;

export function getClipVideoValidationError(asset: ClipVideoMetadata): string | null {
  if (asset.type !== "video") return "Choose a video to post a Clip.";
  if (!Number.isFinite(asset.durationMs) || asset.durationMs <= 0) {
    return "The video duration could not be determined. Choose another video.";
  }
  if (
    asset.fileSize !== null &&
    (!Number.isSafeInteger(asset.fileSize) || asset.fileSize <= 0)
  ) {
    return "The video file size could not be determined. Choose another video.";
  }
  if (asset.fileSize !== null && asset.fileSize > MAX_CLIP_VIDEO_BYTES) {
    return "This video exceeds the maximum multipart upload size.";
  }
  return null;
}
