import { describe, expect, it } from "vitest";
import {
  CLIP_COMPRESSION_THRESHOLD_BYTES,
  CLIP_MULTIPART_PART_BYTES,
  MAX_CLIP_MULTIPART_PARTS,
  getClipVideoValidationError,
  MAX_CLIP_VIDEO_BYTES,
} from "./clipMediaPolicy";

describe("shared Clips media policies", () => {
  it("derives the transfer ceiling from bounded multipart chunks", () => {
    expect(CLIP_COMPRESSION_THRESHOLD_BYTES).toBe(20_000_000);
    expect(CLIP_MULTIPART_PART_BYTES).toBe(8 * 1024 * 1024);
    expect(MAX_CLIP_MULTIPART_PARTS).toBe(10_000);
    expect(MAX_CLIP_VIDEO_BYTES).toBe(8 * 1024 * 1024 * 10_000);
  });

  it("validates video type, positive duration, and optional source size", () => {
    expect(getClipVideoValidationError({
      type: "image",
      durationMs: 1_000,
      fileSize: 1,
    })).toBe("Choose a video to post a Clip.");
    expect(getClipVideoValidationError({
      type: "video",
      durationMs: 0,
      fileSize: 1,
    })).toContain("duration could not be determined");
    expect(getClipVideoValidationError({
      type: "video",
      durationMs: 5 * 60 * 1000,
      fileSize: 1,
    })).toBeNull();
    expect(getClipVideoValidationError({
      type: "video",
      durationMs: 1_000,
      fileSize: MAX_CLIP_VIDEO_BYTES + 1,
    })).toContain("maximum multipart upload size");
    expect(getClipVideoValidationError({
      type: "video",
      durationMs: 5 * 60 * 1000,
      fileSize: null,
    })).toBeNull();
  });
});
