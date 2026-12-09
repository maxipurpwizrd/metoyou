import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  abort: vi.fn(),
  addAppStateListener: vi.fn(),
  availableDiskSpace: 100 * 1024 * 1024 * 1024,
  complete: vi.fn(),
  compress: vi.fn(),
  createPost: vi.fn(),
  createDirect: vi.fn(),
  finalizeDirect: vi.fn(),
  getUploadPolicy: vi.fn(),
  createSession: vi.fn(),
  deleteMedia: vi.fn(),
  getSession: vi.fn(),
  getUser: vi.fn(),
  metadata: vi.fn(),
  signPart: vi.fn(),
  uploadDirect: vi.fn(),
  uploadPart: vi.fn(),
  UncertainError: class extends Error {},
  files: new Map<string, { size: number; digest: string }>(),
  storage: new Map<string, string>(),
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    async getAllKeys() {
      return [...mocks.storage.keys()];
    },
    async multiGet(keys: string[]) {
      return keys.map((key) => [key, mocks.storage.get(key) ?? null]);
    },
    async setItem(key: string, value: string) {
      mocks.storage.set(key, value);
    },
    async removeItem(key: string) {
      mocks.storage.delete(key);
    },
  },
}));

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: mocks.addAppStateListener,
  },
}));

vi.mock("expo-file-system", () => ({
  Paths: {
    document: { uri: "file:///documents" },
    get availableDiskSpace() {
      return mocks.availableDiskSpace;
    },
  },
  Directory: class {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts.map((part) => typeof part === "string" ? part : part.uri).join("/");
    }
    create() {}
  },
  File: class {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts.map((part) => typeof part === "string" ? part : part.uri).join("/");
    }
    get exists() {
      return mocks.files.has(this.uri);
    }
    get size() {
      return mocks.files.get(this.uri)?.size ?? null;
    }
    get md5() {
      return mocks.files.get(this.uri)?.digest ?? null;
    }
    async copy(destination: { uri: string }) {
      const source = mocks.files.get(this.uri);
      if (!source) throw new Error("Missing file");
      mocks.files.set(destination.uri, {
        size: source.size,
        digest: `fingerprint:${destination.uri}`,
      });
    }
    delete() {
      mocks.files.delete(this.uri);
    }
  },
}));

vi.mock("react-native-compressor", () => ({
  Video: { compress: mocks.compress },
  getVideoMetaData: mocks.metadata,
}));

vi.mock("./surfacePosts", () => ({
  ClipPostWriteUncertainError: mocks.UncertainError,
  createNativeClipPost: mocks.createPost,
}));

vi.mock("./r2MediaUpload", () => ({
  deleteNativeR2Media: mocks.deleteMedia,
}));

vi.mock("./supabase", () => ({
  nativeSupabase: { auth: { getSession: mocks.getSession, getUser: mocks.getUser } },
}));

vi.mock("./clipMultipart", () => ({
  abortClipMultipart: mocks.abort,
  completeClipMultipart: mocks.complete,
  createClipUpload: mocks.createDirect,
  createClipMultipart: mocks.createSession,
  finalizeClipUpload: mocks.finalizeDirect,
  getClipUploadPolicy: mocks.getUploadPolicy,
  signClipMultipartPart: mocks.signPart,
  uploadClipDirect: mocks.uploadDirect,
  uploadClipPart: mocks.uploadPart,
}));

import {
  cancelNativeClipUpload,
  disposeClipUploadManagerForTests,
  enqueueNativeClipUpload,
  getNativeClipUploadJobs,
  initializeNativeClipUploadManager,
  retryNativeClipUpload,
  subscribeNativeClipUploadJobs,
} from "./clipUploadManager";
import {
  CLIP_COMPRESSION_THRESHOLD_BYTES,
  getClipUploadLimitMessage,
  MAX_CLIP_VIDEO_BYTES,
} from "./clipMediaPolicy";

const reference = "https://media.metoyouvibes.com/user/clip-video/clip.mp4";

function asset(size: number) {
  const uri = "file:///picker/clip.mp4";
  mocks.files.set(uri, { size, digest: `fingerprint:${uri}` });
  return {
    uri,
    type: "video" as const,
    fileName: "clip.mp4",
    fileSize: size,
    width: 1080,
    height: 1920,
    duration: 5 * 60 * 1000,
    mimeType: "video/mp4",
  };
}

async function waitForStatus(status: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const job = getNativeClipUploadJobs()[0];
    if (job?.status === status) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Clip upload did not reach ${status}.`);
}

async function waitForMultipartSession() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const job = getNativeClipUploadJobs()[0];
    if (job?.objectKey && job.multipartUploadId && job.sessionToken) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Clip upload did not persist its multipart session.");
}

describe("persistent Native Clips upload manager", () => {
  beforeEach(() => {
    disposeClipUploadManagerForTests();
    vi.clearAllMocks();
    mocks.files.clear();
    mocks.storage.clear();
    mocks.availableDiskSpace = 100 * 1024 * 1024 * 1024;
    mocks.addAppStateListener.mockReturnValue({ remove: vi.fn() });
    mocks.getUser.mockResolvedValue({
      data: { user: { id: "clips-user" } },
      error: null,
    });
    mocks.getSession.mockResolvedValue({
      data: { session: { user: { id: "clips-user" } } },
      error: null,
    });
    mocks.getUploadPolicy.mockResolvedValue({
      maxUploadBytes: MAX_CLIP_VIDEO_BYTES,
      directUploadMaxBytes: 1,
      multipartEnabled: true,
    });
    mocks.createSession.mockImplementation(async (input: { sizeBytes: number }) => ({
      objectKey: "clips-user/clip-video/clip.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "123e4567-e89b-42d3-a456-426614174000",
      partSizeBytes: 8 * 1024 * 1024,
      partCount: Math.ceil(input.sizeBytes / (8 * 1024 * 1024)),
      contentType: "video/mp4",
      sizeBytes: input.sizeBytes,
      durationMs: 300_000,
    }));
    mocks.signPart.mockResolvedValue("https://r2.example/part");
    mocks.uploadPart.mockResolvedValue(undefined);
    mocks.createDirect.mockResolvedValue({
      uploadId: "clips-user/clip-video/direct.mp4",
      uploadUrl: "https://r2.example/direct",
      requiredHeaders: {
        "Content-Type": "video/mp4",
        "If-None-Match": "*",
      },
    });
    mocks.uploadDirect.mockResolvedValue(undefined);
    mocks.finalizeDirect.mockResolvedValue(reference);
    mocks.complete.mockResolvedValue(reference);
    mocks.createPost.mockResolvedValue(undefined);
    mocks.deleteMedia.mockResolvedValue(undefined);
    mocks.abort.mockResolvedValue(undefined);
    mocks.compress.mockImplementation(async (_uri: string, _options: unknown, onProgress: (progress: number) => void) => {
      const uri = "file:///cache/compressed.mp4";
      mocks.files.set(uri, { size: 12 * 1024 * 1024, digest: `fingerprint:${uri}` });
      onProgress(45);
      onProgress(100);
      return uri;
    });
    mocks.metadata.mockResolvedValue({
      duration: 300,
      width: 1080,
      height: 1920,
      size: 20 * 1024 * 1024,
    });
  });

  it("uses a signed direct PUT for a small Clip when multipart is disabled", async () => {
    mocks.getUploadPolicy.mockResolvedValue({
      maxUploadBytes: 20_000_000,
      directUploadMaxBytes: 20_000_000,
      multipartEnabled: false,
    });
    await enqueueNativeClipUpload({
      id: "clip-direct",
      authorId: "clips-user",
      caption: "Small Clip",
      asset: asset(3),
    });

    const completed = await waitForStatus("completed");
    expect(mocks.createDirect).toHaveBeenCalledOnce();
    expect(mocks.uploadDirect).toHaveBeenCalledWith(expect.objectContaining({
      uri: expect.stringContaining("clip-direct-source.mp4"),
      sizeBytes: 3,
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    }));
    expect(mocks.finalizeDirect).toHaveBeenCalledOnce();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.signPart).not.toHaveBeenCalled();
    expect(mocks.uploadPart).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.abort).not.toHaveBeenCalled();
    expect(completed.uploadMode).toBe("direct");
    expect(mocks.createPost).toHaveBeenCalledOnce();
  });

  it.each([19_999_999, 20_000_000])(
    "accepts the configured default boundary of %i bytes",
    async (sizeBytes) => {
      mocks.getUploadPolicy.mockResolvedValue({
        maxUploadBytes: 20_000_000,
        directUploadMaxBytes: 20_000_000,
        multipartEnabled: false,
      });
      await enqueueNativeClipUpload({
        id: `clip-boundary-${sizeBytes}`,
        authorId: "clips-user",
        caption: "",
        asset: asset(sizeBytes),
      });

      const completed = await waitForStatus("completed");
      expect(completed.sourceSizeBytes).toBe(sizeBytes);
      expect(mocks.createDirect).toHaveBeenCalledOnce();
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(mocks.createPost).toHaveBeenCalledOnce();
    },
  );

  it("uses the configured direct limit when multipart is off", async () => {
    mocks.getUploadPolicy.mockResolvedValue({
      maxUploadBytes: 50_000_000,
      directUploadMaxBytes: 50_000_000,
      multipartEnabled: false,
    });
    mocks.compress.mockImplementationOnce(async (_uri: string, _options: unknown, onProgress: (progress: number) => void) => {
      const uri = "file:///cache/50mb-direct.mp4";
      mocks.files.set(uri, { size: 30_000_000, digest: `fingerprint:${uri}` });
      onProgress(100);
      return uri;
    });
    await enqueueNativeClipUpload({
      id: "clip-50mb-direct",
      authorId: "clips-user",
      caption: "",
      asset: asset(50_000_000),
    });

    const completed = await waitForStatus("completed");
    expect(completed.uploadSizeBytes).toBe(30_000_000);
    expect(completed.uploadMode).toBe("direct");
    expect(mocks.createDirect).toHaveBeenCalledWith(expect.objectContaining({
      sizeBytes: 30_000_000,
    }));
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.createPost).toHaveBeenCalledOnce();
  });

  it("routes uploads above the direct cutoff to multipart when enabled", async () => {
    mocks.getUploadPolicy.mockResolvedValue({
      maxUploadBytes: 50_000_000,
      directUploadMaxBytes: 20_000_000,
      multipartEnabled: true,
    });
    mocks.compress.mockImplementationOnce(async (_uri: string, _options: unknown, onProgress: (progress: number) => void) => {
      const uri = "file:///cache/large-compressed.mp4";
      mocks.files.set(uri, { size: 30_000_000, digest: `fingerprint:${uri}` });
      onProgress(100);
      return uri;
    });
    await enqueueNativeClipUpload({
      id: "clip-50mb-multipart",
      authorId: "clips-user",
      caption: "",
      asset: asset(50_000_000),
    });

    const completed = await waitForStatus("completed");
    expect(completed.uploadSizeBytes).toBe(30_000_000);
    expect(completed.uploadMode).toBe("multipart");
    expect(mocks.createDirect).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledOnce();
    expect(mocks.uploadPart).toHaveBeenCalled();
    expect(mocks.complete).toHaveBeenCalledOnce();
    expect(mocks.createPost).toHaveBeenCalledOnce();
  });

  it("does not publish after a failed direct PUT or failed finalization", async () => {
    mocks.getUploadPolicy.mockResolvedValue({
      maxUploadBytes: 20_000_000,
      directUploadMaxBytes: 20_000_000,
      multipartEnabled: false,
    });
    const notFound = new Error("Object not found");
    notFound.name = "MediaStorageObjectNotFoundError";
    mocks.uploadDirect.mockRejectedValueOnce(new Error("PUT failed"));
    mocks.finalizeDirect.mockRejectedValueOnce(notFound);

    await enqueueNativeClipUpload({
      id: "clip-direct-put-fails",
      authorId: "clips-user",
      caption: "",
      asset: asset(3),
    });
    const failedPutJob = await waitForStatus("failed");
    expect(failedPutJob.error).toContain("PUT failed");
    expect(mocks.createPost).not.toHaveBeenCalled();

    disposeClipUploadManagerForTests();
    mocks.files.clear();
    mocks.storage.clear();
    mocks.getUploadPolicy.mockResolvedValue({
      maxUploadBytes: 20_000_000,
      directUploadMaxBytes: 20_000_000,
      multipartEnabled: false,
    });
    mocks.uploadDirect.mockResolvedValue(undefined);
    mocks.finalizeDirect.mockRejectedValueOnce(new Error("HEAD verification failed"));
    await enqueueNativeClipUpload({
      id: "clip-finalize-fails",
      authorId: "clips-user",
      caption: "",
      asset: asset(3),
    });
    const failedFinalizeJob = await waitForStatus("failed");
    expect(failedFinalizeJob.error).toContain("HEAD verification failed");
    expect(mocks.createPost).not.toHaveBeenCalled();
  });

  it("recovers an ambiguous direct PUT only after finalization verifies the object", async () => {
    mocks.getUploadPolicy.mockResolvedValue({
      maxUploadBytes: 20_000_000,
      directUploadMaxBytes: 20_000_000,
      multipartEnabled: false,
    });
    mocks.uploadDirect.mockRejectedValueOnce(new Error("PUT response was lost"));
    mocks.finalizeDirect.mockResolvedValueOnce(reference);

    await enqueueNativeClipUpload({
      id: "clip-direct-ambiguous",
      authorId: "clips-user",
      caption: "Recovered",
      asset: asset(3),
    });

    const completed = await waitForStatus("completed");
    expect(completed.publicUrl).toBe(reference);
    expect(mocks.finalizeDirect).toHaveBeenCalledOnce();
    expect(mocks.createPost).toHaveBeenCalledOnce();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("rejects a selected source above the configured limit before persisting or starting an upload", async () => {
    mocks.getUploadPolicy.mockResolvedValue({
      maxUploadBytes: 20_000_000,
      directUploadMaxBytes: 20_000_000,
      multipartEnabled: false,
    });
    await expect(enqueueNativeClipUpload({
      id: "clip-too-large",
      authorId: "clips-user",
      caption: "",
      asset: asset(20_000_001),
    })).rejects.toThrow(getClipUploadLimitMessage(20_000_000));

    expect(mocks.storage.size).toBe(0);
    expect(mocks.createDirect).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.uploadDirect).not.toHaveBeenCalled();
  });

  it("does not compress below 20 MB and supports multi-minute video uploads", async () => {
    const selected = asset(CLIP_COMPRESSION_THRESHOLD_BYTES - 1);
    await enqueueNativeClipUpload({
      id: "clip-below-threshold",
      authorId: "clips-user",
      caption: "Long Clip",
      asset: selected,
    });
    const completed = await waitForStatus("completed");
    expect(mocks.compress).not.toHaveBeenCalled();
    expect(mocks.createPost).toHaveBeenCalledWith(expect.objectContaining({
      caption: "Long Clip",
      videoUrl: reference,
    }));
    expect(completed.durationMs).toBe(5 * 60 * 1000);
    expect(mocks.storage.has("metoyou:clip-job:v2:clip-below-threshold")).toBe(true);
  });

  it("preserves WebM source MIME when the picker omits its MIME metadata", async () => {
    const selected = {
      ...asset(CLIP_COMPRESSION_THRESHOLD_BYTES - 1),
      fileName: "clip.webm",
      mimeType: null,
    };
    await enqueueNativeClipUpload({
      id: "clip-webm",
      authorId: "clips-user",
      caption: "",
      asset: selected,
    });

    await waitForStatus("completed");
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({
      contentType: "video/webm",
    }));
  });

  it("compresses at the 20 MB threshold, verifies the output, then uploads it", async () => {
    const selected = asset(CLIP_COMPRESSION_THRESHOLD_BYTES);
    await enqueueNativeClipUpload({
      id: "clip-at-threshold",
      authorId: "clips-user",
      caption: "Compressed Clip",
      asset: selected,
    });
    await waitForStatus("completed");
    expect(mocks.compress).toHaveBeenCalledWith(
      expect.stringContaining("clip-at-threshold-source.mp4"),
      expect.objectContaining({
        compressionMethod: "manual",
        maxSize: 1920,
        bitrate: expect.any(Number),
        preserveMetadata: false,
      }),
      expect.any(Function),
    );
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({
      contentType: "video/mp4",
      sizeBytes: 12 * 1024 * 1024,
      durationMs: 300_000,
    }));
    expect(mocks.uploadPart).toHaveBeenCalled();
  });

  it("returns job acceptance before a delayed compression resolves", async () => {
    let resolveCompression: ((uri: string) => void) | undefined;
    mocks.compress.mockImplementationOnce(() => new Promise<string>((resolve) => {
      resolveCompression = resolve;
    }));
    const selected = asset(CLIP_COMPRESSION_THRESHOLD_BYTES);
    const jobId = await enqueueNativeClipUpload({
      id: "clip-delayed-compression",
      authorId: "clips-user",
      caption: "",
      asset: selected,
    });
    expect(jobId).toBe("clip-delayed-compression");
    expect(getNativeClipUploadJobs()[0].status).toBe("preparing");
    const outputUri = "file:///cache/delayed-compressed.mp4";
    mocks.files.set(outputUri, { size: 12 * 1024 * 1024, digest: `fingerprint:${outputUri}` });
    resolveCompression?.(outputUri);
  });

  it("falls back to the original when compressed output is larger", async () => {
    mocks.compress.mockImplementationOnce(async () => {
      const uri = "file:///cache/larger-compressed.mp4";
      mocks.files.set(uri, { size: 21 * 1024 * 1024, digest: `fingerprint:${uri}` });
      return uri;
    });
    await enqueueNativeClipUpload({
      id: "clip-larger-output",
      authorId: "clips-user",
      caption: "",
      asset: asset(CLIP_COMPRESSION_THRESHOLD_BYTES),
    });
    await waitForStatus("completed");
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({
      sizeBytes: CLIP_COMPRESSION_THRESHOLD_BYTES,
    }));
  });

  it("requests a fresh part URL after a failed PUT without creating another multipart session", async () => {
    mocks.uploadPart
      .mockRejectedValueOnce(new Error("Clip part PUT failed: HTTP 403 (signature, expiry, or authorization rejection)"))
      .mockResolvedValueOnce(undefined);

    await enqueueNativeClipUpload({
      id: "clip-fresh-part-url",
      authorId: "clips-user",
      caption: "",
      asset: asset(3),
    });
    await waitForStatus("completed");

    expect(mocks.createSession).toHaveBeenCalledOnce();
    expect(mocks.signPart).toHaveBeenCalledTimes(2);
    expect(mocks.signPart.mock.calls[0][0]).toMatchObject({
      multipartUploadId: "multipart-id",
      partNumber: 1,
    });
    expect(mocks.signPart.mock.calls[1][0]).toEqual(mocks.signPart.mock.calls[0][0]);
  });

  it("recovers an uncertain multipart completion without reuploading parts or creating a new session", async () => {
    mocks.complete.mockRejectedValueOnce(
      new Error("Clip completion failed — HTTP 503: completion response was lost"),
    );
    await enqueueNativeClipUpload({
      id: "clip-recover-completion",
      authorId: "clips-user",
      caption: "Recover completion",
      asset: asset(3),
    });

    const failed = await waitForStatus("failed");
    expect(failed.stage).toBe("finalizing");
    expect(failed.completedParts).toEqual([1]);
    expect(failed.objectKey).toBeTruthy();
    expect(failed.multipartUploadId).toBe("multipart-id");

    await retryNativeClipUpload(failed.id);
    await waitForStatus("completed");

    expect(mocks.createSession).toHaveBeenCalledOnce();
    expect(mocks.uploadPart).toHaveBeenCalledOnce();
    expect(mocks.complete).toHaveBeenCalledTimes(2);
    expect(mocks.createPost).toHaveBeenCalledOnce();
  });

  it("surfaces compression failures and retains the original staged file for retry", async () => {
    mocks.compress.mockRejectedValueOnce(new Error("Native compression failed"));
    await enqueueNativeClipUpload({
      id: "clip-compression-failed",
      authorId: "clips-user",
      caption: "Retry me",
      asset: asset(CLIP_COMPRESSION_THRESHOLD_BYTES),
    });
    const failed = await waitForStatus("failed");
    expect(failed.error).toContain("Native compression failed");
    expect(failed.status).toBe("failed");
    expect(mocks.files.has(failed.sourceUri)).toBe(true);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("does not treat the original staged video as compressed output", async () => {
    mocks.compress.mockImplementationOnce(async (uri: string) => uri);
    await enqueueNativeClipUpload({
      id: "clip-invalid-compression-output",
      authorId: "clips-user",
      caption: "",
      asset: asset(CLIP_COMPRESSION_THRESHOLD_BYTES),
    });
    const failed = await waitForStatus("failed");
    expect(failed.error).toContain("Video compression did not produce a complete output file.");
    expect(mocks.files.has(failed.sourceUri)).toBe(true);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("deletes the uploaded R2 object if Clip post creation fails", async () => {
    mocks.createPost.mockRejectedValue(new Error("Database insert failed"));
    await enqueueNativeClipUpload({
      id: "clip-db-failed",
      authorId: "clips-user",
      caption: "Database failure",
      asset: asset(CLIP_COMPRESSION_THRESHOLD_BYTES - 1),
    });
    const failed = await waitForStatus("failed");
    expect(mocks.deleteMedia).toHaveBeenCalledWith(reference);
    expect(failed.objectKey).toBeNull();
    expect(failed.multipartUploadId).toBeNull();
  });

  it("cancels the multipart session through the authorized backend operation", async () => {
    mocks.uploadPart.mockImplementation(({ signal }: { signal: AbortSignal }) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new DOMException("Clip upload was canceled.", "AbortError"));
        }, { once: true });
      })
    );
    await enqueueNativeClipUpload({
      id: "clip-canceled",
      authorId: "clips-user",
      caption: "",
      asset: asset(CLIP_COMPRESSION_THRESHOLD_BYTES - 1),
    });
    const uploading = await waitForMultipartSession();

    await cancelNativeClipUpload(uploading.id);

    expect(mocks.abort).toHaveBeenCalledWith({
      objectKey: uploading.objectKey,
      multipartUploadId: uploading.multipartUploadId,
      sessionToken: uploading.sessionToken,
      contentType: uploading.contentType,
      sizeBytes: uploading.uploadSizeBytes,
      durationMs: uploading.durationMs,
    });
    expect(getNativeClipUploadJobs()[0].status).toBe("canceled");
    expect(mocks.files.has(uploading.sourceUri)).toBe(false);
  });

  it("retains media when Clip post creation has an uncertain outcome", async () => {
    mocks.createPost.mockRejectedValue(new mocks.UncertainError("Database outcome uncertain"));
    await enqueueNativeClipUpload({
      id: "clip-db-uncertain",
      authorId: "clips-user",
      caption: "Do not orphan a possibly-published Clip",
      asset: asset(CLIP_COMPRESSION_THRESHOLD_BYTES - 1),
    });

    const failed = await waitForStatus("failed");
    expect(mocks.deleteMedia).not.toHaveBeenCalled();
    expect(failed.postWriteUncertain).toBe(true);
    expect(failed.publicUrl).toBe(reference);
    expect(failed.stage).toBe("publishing");
  });

  it("prevents cancellation once the Clip post write can have started", async () => {
    let confirmPost: (() => void) | undefined;
    mocks.createPost.mockImplementation(() => new Promise<void>((resolve) => {
      confirmPost = resolve;
    }));
    await enqueueNativeClipUpload({
      id: "clip-publishing",
      authorId: "clips-user",
      caption: "",
      asset: asset(CLIP_COMPRESSION_THRESHOLD_BYTES - 1),
    });

    const publishing = await waitForStatus("publishing");
    expect(publishing.postWriteUncertain).toBe(true);
    await expect(cancelNativeClipUpload(publishing.id)).rejects.toThrow("cannot be canceled");
    confirmPost?.();
    await waitForStatus("completed");
  });

  it("exposes persisted jobs through subscriptions without screen-owned cancellation", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeNativeClipUploadJobs(listener);
    await enqueueNativeClipUpload({
      id: "clip-subscribed",
      authorId: "clips-user",
      caption: "",
      asset: asset(CLIP_COMPRESSION_THRESHOLD_BYTES - 1),
    });
    await waitForStatus("completed");
    expect(listener).toHaveBeenCalled();
    expect(JSON.parse(mocks.storage.get("metoyou:clip-job:v2:clip-subscribed")!).status)
      .toBe("completed");
    unsubscribe();
  });

  it("resumes persisted jobs from the app bootstrap without a Clips screen subscription", async () => {
    const uploadUri = "file:///documents/clip-uploads/restored.mp4";
    const job = {
      id: "clip-restored",
      authorId: "clips-user",
      caption: "Recovered",
      fileName: "restored.mp4",
      sourceUri: "file:///documents/clip-uploads/restored-source.mp4",
      uploadUri,
      sourceSizeBytes: 3,
      sourceFingerprint: "source-fingerprint",
      uploadSizeBytes: 3,
      uploadFingerprint: `fingerprint:${uploadUri}`,
      durationMs: 300_000,
      width: 1080,
      height: 1920,
      sourceContentType: "video/mp4",
      contentType: "video/mp4",
      objectKey: "clips-user/clip-video/restored.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "123e4567-e89b-42d3-a456-426614174000",
      completedParts: [],
      publicUrl: null,
      postWriteUncertain: false,
      status: "uploading",
      stage: "uploading",
      progress: 0,
      error: null,
      createdAt: Date.now(),
    };
    mocks.files.set(job.sourceUri, { size: 3, digest: `fingerprint:${job.sourceUri}` });
    mocks.files.set(uploadUri, { size: 3, digest: `fingerprint:${uploadUri}` });
    mocks.storage.set("metoyou:clip-job:v2:clip-restored", JSON.stringify(job));

    await initializeNativeClipUploadManager();

    await waitForStatus("completed");
    expect(mocks.uploadPart).toHaveBeenCalledOnce();
    expect(mocks.createPost).toHaveBeenCalledWith(expect.objectContaining({
      videoUrl: reference,
    }));
  });

  it("preserves a persisted multipart job while disabled and resumes it when re-enabled", async () => {
    const uploadUri = "file:///documents/clip-uploads/legacy-multipart.mp4";
    const job = {
      id: "clip-legacy-multipart",
      authorId: "clips-user",
      caption: "Keep this multipart session",
      fileName: "legacy-multipart.mp4",
      sourceUri: "file:///documents/clip-uploads/legacy-multipart-source.mp4",
      uploadUri,
      sourceSizeBytes: 3,
      sourceFingerprint: "source-fingerprint",
      uploadSizeBytes: 3,
      uploadFingerprint: `fingerprint:${uploadUri}`,
      durationMs: 300_000,
      width: 1080,
      height: 1920,
      sourceContentType: "video/mp4",
      contentType: "video/mp4",
      objectKey: "clips-user/clip-video/legacy-multipart.mp4",
      multipartUploadId: "legacy-multipart-id",
      sessionToken: "123e4567-e89b-42d3-a456-426614174000",
      completedParts: [],
      publicUrl: null,
      postWriteUncertain: false,
      status: "uploading",
      stage: "uploading",
      progress: 0,
      error: null,
      createdAt: Date.now(),
    };
    const storageKey = `metoyou:clip-job:v2:${job.id}`;
    mocks.files.set(job.sourceUri, { size: 3, digest: `fingerprint:${job.sourceUri}` });
    mocks.files.set(uploadUri, { size: 3, digest: `fingerprint:${uploadUri}` });
    mocks.storage.set(storageKey, JSON.stringify(job));
    mocks.getUploadPolicy
      .mockResolvedValueOnce({
        maxUploadBytes: 20_000_000,
        directUploadMaxBytes: 20_000_000,
        multipartEnabled: false,
      })
      .mockResolvedValueOnce({
        maxUploadBytes: 50_000_000,
        directUploadMaxBytes: 20_000_000,
        multipartEnabled: true,
      });

    await initializeNativeClipUploadManager();

    const disabledJob = await waitForStatus("failed");
    expect(disabledJob.objectKey).toBe(job.objectKey);
    expect(disabledJob.multipartUploadId).toBe(job.multipartUploadId);
    expect(disabledJob.sessionToken).toBe(job.sessionToken);
    expect(mocks.storage.has(storageKey)).toBe(true);
    expect(mocks.createDirect).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.abort).not.toHaveBeenCalled();

    await retryNativeClipUpload(job.id);
    const resumedJob = await waitForStatus("completed");
    expect(resumedJob.uploadMode).toBe("multipart");
    expect(resumedJob.objectKey).toBe(job.objectKey);
    expect(resumedJob.multipartUploadId).toBe(job.multipartUploadId);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.uploadPart).toHaveBeenCalledOnce();
    expect(mocks.complete).toHaveBeenCalledOnce();
    expect(mocks.createPost).toHaveBeenCalledOnce();
  });
});
