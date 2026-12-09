import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState, type AppStateStatus } from "react-native";
import { Directory, File, Paths } from "expo-file-system";
import {
  ClipPostWriteUncertainError,
  createNativeClipPost,
} from "./surfacePosts";
import { deleteNativeR2Media, PUBLIC_R2_BASE_URL } from "./r2MediaUpload";
import { nativeSupabase } from "./supabase";
import {
  abortClipMultipart,
  completeClipMultipart,
  createClipUpload,
  createClipMultipart,
  finalizeClipUpload,
  getClipUploadPolicy,
  signClipMultipartPart,
  uploadClipDirect,
  uploadClipPart,
} from "./clipMultipart";
import { resolvePublicMediaUrl } from "../../lib/mediaReference";
import {
  CLIP_COMPRESSION_THRESHOLD_BYTES,
  CLIP_MULTIPART_PART_BYTES,
  MAX_CLIP_MULTIPART_PARTS,
  MAX_CLIP_VIDEO_BYTES,
  getClipUploadLimitMessage,
} from "./clipMediaPolicy";
import type { NativeShareAsset } from "./surfacePosts";

const JOB_STORAGE_PREFIX = "metoyou:clip-job:v2:";
const STAGING_DIRECTORY_NAME = "clip-uploads";
const PART_RETRY_DELAYS_MS = [0, 1_000, 3_000, 5_000];
const REQUIRED_STAGING_RESERVE_BYTES = 8 * 1024 * 1024;
const MAX_COMPRESSED_DURATION_DRIFT_MS = 1_000;

export type NativeClipUploadStage =
  | "preparing"
  | "compressing"
  | "uploading"
  | "finalizing"
  | "publishing"
  | null;

export type NativeClipUploadJob = {
  id: string;
  authorId: string;
  caption: string;
  fileName: string | null;
  sourceUri: string;
  uploadUri: string | null;
  sourceSizeBytes: number;
  sourceFingerprint: string;
  uploadSizeBytes: number | null;
  uploadFingerprint: string | null;
  durationMs: number;
  width: number;
  height: number;
  sourceContentType: string;
  contentType: string | null;
  objectKey: string | null;
  uploadMode?: "direct" | "multipart" | null;
  multipartUploadId: string | null;
  sessionToken: string | null;
  completedParts: number[];
  publicUrl: string | null;
  postWriteUncertain: boolean;
  status: "preparing" | "uploading" | "finalizing" | "publishing" | "completed" | "failed" | "canceled";
  stage: NativeClipUploadStage;
  progress: number;
  error: string | null;
  createdAt: number;
};

type EnqueueInput = {
  id: string;
  authorId: string;
  caption: string;
  asset: NativeShareAsset;
  onPreparationProgress?: (progress: number) => void;
};

const jobs = new Map<string, NativeClipUploadJob>();
const listeners = new Set<() => void>();
const runners = new Map<string, Promise<void>>();
const controllers = new Map<string, AbortController>();
const cancelRequested = new Set<string>();
const progressWrites = new Map<string, Promise<void>>();
const preparing = new Set<string>();
let initialized: Promise<void> | null = null;
let managerError: string | null = null;
let appForeground = AppState.currentState === "active";
let appStateSubscription: { remove(): void } | null = null;

function jobKey(id: string) {
  return `${JOB_STORAGE_PREFIX}${id}`;
}

function emit() {
  for (const listener of listeners) listener();
}

function safeError(cause: unknown) {
  return cause instanceof Error ? cause.message : "The Clip upload could not be completed.";
}

function safeErrorName(cause: unknown) {
  return cause instanceof Error ? cause.name : "UnknownError";
}

async function persist(job: NativeClipUploadJob) {
  await AsyncStorage.setItem(jobKey(job.id), JSON.stringify(job));
  jobs.set(job.id, job);
  emit();
}

async function updateJob(
  id: string,
  update: Partial<NativeClipUploadJob>,
) {
  const current = jobs.get(id);
  if (!current) throw new Error("The Clip upload job is no longer available.");
  const next = { ...current, ...update };
  await persist(next);
  return next;
}

function queueProgressUpdate(
  id: string,
  stage: NativeClipUploadStage,
  progress: number,
) {
  const previous = progressWrites.get(id) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => updateJob(id, { stage, progress }))
    .then(() => undefined);
  next.catch(() => undefined);
  progressWrites.set(id, next);
  return next;
}

function getStagingDirectory() {
  const directory = new Directory(Paths.document, STAGING_DIRECTORY_NAME);
  directory.create({ intermediates: true, idempotent: true });
  return directory;
}

function safeExtension(asset: NativeShareAsset) {
  const source = asset.fileName ?? asset.uri;
  const extension = source.match(/\.([a-z0-9]{1,8})(?:[?#].*)?$/i)?.[1]?.toLowerCase();
  return extension && /^[a-z0-9]+$/.test(extension) ? extension : "mp4";
}

function getSourceContentType(asset: NativeShareAsset) {
  const mimeType = asset.mimeType?.split(";")[0]?.trim().toLowerCase();
  const allowedVideoTypes = ["video/mp4", "video/quicktime", "video/webm"];
  if (mimeType && allowedVideoTypes.includes(mimeType)) return mimeType;

  const extension = safeExtension(asset);
  if (extension === "mov" || extension === "qt") return "video/quicktime";
  if (extension === "webm") return "video/webm";
  if (extension === "mp4" || extension === "m4v") return "video/mp4";
  throw new Error("Choose an MP4, MOV, or WebM video to post a Clip.");
}

function assertSafeJobId(id: string) {
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(id)) {
    throw new Error("The Clip upload identifier is invalid.");
  }
}

function validatePersistedJob(value: unknown): value is NativeClipUploadJob {
  if (!value || typeof value !== "object") return false;
  const job = value as Record<string, unknown>;
  const statuses = [
    "preparing",
    "uploading",
    "finalizing",
    "publishing",
    "completed",
    "failed",
    "canceled",
  ];
  const stages = ["preparing", "compressing", "uploading", "finalizing", "publishing"];
  return typeof job.id === "string" &&
    typeof job.authorId === "string" &&
    typeof job.caption === "string" &&
    (job.fileName === null || typeof job.fileName === "string") &&
    typeof job.sourceUri === "string" &&
    typeof job.sourceFingerprint === "string" &&
    typeof job.sourceSizeBytes === "number" &&
    Number.isSafeInteger(job.sourceSizeBytes) &&
    job.sourceSizeBytes > 0 &&
    (job.uploadUri === null || typeof job.uploadUri === "string") &&
    (job.uploadSizeBytes === null ||
      (typeof job.uploadSizeBytes === "number" &&
        Number.isSafeInteger(job.uploadSizeBytes) &&
        job.uploadSizeBytes > 0)) &&
    (job.uploadFingerprint === null || typeof job.uploadFingerprint === "string") &&
    typeof job.durationMs === "number" &&
    Number.isFinite(job.durationMs) &&
    Number.isSafeInteger(job.durationMs) &&
    job.durationMs > 0 &&
    typeof job.width === "number" &&
    typeof job.height === "number" &&
    typeof job.sourceContentType === "string" &&
    (job.contentType === null || typeof job.contentType === "string") &&
    (job.objectKey === null || typeof job.objectKey === "string") &&
    (job.uploadMode === undefined || job.uploadMode === null ||
      job.uploadMode === "direct" || job.uploadMode === "multipart") &&
    (job.multipartUploadId === null || typeof job.multipartUploadId === "string") &&
    (job.sessionToken === null || typeof job.sessionToken === "string") &&
    (job.publicUrl === null || typeof job.publicUrl === "string") &&
    typeof job.progress === "number" &&
    Number.isSafeInteger(job.progress) &&
    job.progress >= 0 &&
    job.progress <= 100 &&
    typeof job.status === "string" &&
    statuses.includes(job.status) &&
    (job.stage === null || (typeof job.stage === "string" && stages.includes(job.stage))) &&
    (job.error === null || typeof job.error === "string") &&
    typeof job.postWriteUncertain === "boolean" &&
    typeof job.createdAt === "number" &&
    Number.isFinite(job.createdAt) &&
    Array.isArray(job.completedParts) &&
    job.completedParts.every((part) =>
      Number.isSafeInteger(part) &&
      Number(part) > 0 &&
      Number(part) <= MAX_CLIP_MULTIPART_PARTS
    ) &&
    new Set(job.completedParts).size === job.completedParts.length;
}

async function loadJobs() {
  const keys = (await AsyncStorage.getAllKeys()).filter((key) =>
    key.startsWith(JOB_STORAGE_PREFIX)
  );
  const values = await AsyncStorage.multiGet(keys);
  for (const [key, raw] of values) {
    if (!raw) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (cause) {
      throw new Error(`Could not restore a saved Clip upload (${key}).`, { cause });
    }
    if (!validatePersistedJob(value) || jobKey(value.id) !== key) {
      throw new Error(`The saved Clip upload has invalid state (${key}).`);
    }
    jobs.set(value.id, value);
  }
  emit();
}

function recoverableJobs() {
  return [...jobs.values()].filter((job) =>
    !cancelRequested.has(job.id) &&
    ["preparing", "uploading", "finalizing", "publishing"].includes(job.status)
  );
}

function startAppStateListener() {
  if (appStateSubscription) return;
  appStateSubscription = AppState.addEventListener(
    "change",
    (state: AppStateStatus) => {
      appForeground = state === "active";
      if (!appForeground) {
        for (const controller of controllers.values()) controller.abort();
        return;
      }
      void resumeRecoverableJobs();
    },
  );
}

async function ensureInitialized() {
  if (!initialized) {
    initialized = loadJobs()
      .then(() => {
        managerError = null;
        startAppStateListener();
      })
      .catch((cause: unknown) => {
        managerError = safeError(cause);
        emit();
        throw cause;
      });
  }
  await initialized;
}

function fingerprint(file: File) {
  const value = file.md5;
  if (!value) throw new Error("Could not fingerprint the staged Clip file.");
  return value;
}

async function loadVideoCompressor() {
  try {
    return await import("react-native-compressor");
  } catch (cause) {
    throw new Error(
      "Video compression requires a MeToYou development build with native compression support. Expo Go cannot compress this video.",
      { cause },
    );
  }
}

async function createJob(input: EnqueueInput, maxUploadBytes: number) {
  assertSafeJobId(input.id);
  if (!input.asset.uri) throw new Error("Choose a video to post a Clip.");
  const durationMs = Math.round(input.asset.duration);
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
    throw new Error("The video duration could not be determined. Choose another video.");
  }
  const source = new File(input.asset.uri);
  const sourceSizeBytes = source.size;
  if (!source.exists) {
    throw new Error("The selected video file could not be read.");
  }
  if (
    !Number.isSafeInteger(sourceSizeBytes) ||
    sourceSizeBytes === null ||
    sourceSizeBytes <= 0
  ) {
    throw new Error("The selected video size could not be determined.");
  }
  if (sourceSizeBytes > maxUploadBytes) {
    throw new Error(getClipUploadLimitMessage(maxUploadBytes));
  }
  const sourceContentType = getSourceContentType(input.asset);
  const needsCompression = sourceSizeBytes >= CLIP_COMPRESSION_THRESHOLD_BYTES;
  const requiredSpace = sourceSizeBytes +
    (needsCompression ? sourceSizeBytes : 0) +
    REQUIRED_STAGING_RESERVE_BYTES;
  const availableSpace = Paths.availableDiskSpace;
  if (availableSpace >= 0 && availableSpace < requiredSpace) {
    throw new Error("There is not enough free device storage to safely prepare this video.");
  }

  return {
    id: input.id,
    authorId: input.authorId,
    caption: input.caption,
    fileName: input.asset.fileName,
    sourceUri: source.uri,
    uploadUri: null,
    sourceSizeBytes,
    sourceFingerprint: "pending",
    uploadSizeBytes: null,
    uploadFingerprint: null,
    durationMs,
    width: input.asset.width,
    height: input.asset.height,
    sourceContentType,
    contentType: null,
    objectKey: null,
    uploadMode: null,
    multipartUploadId: null,
    sessionToken: null,
    completedParts: [],
    publicUrl: null,
    postWriteUncertain: false,
    status: "preparing" as const,
    stage: "preparing" as const,
    progress: 0,
    error: null,
    createdAt: Date.now(),
  };
}

async function prepareJob(
  job: NativeClipUploadJob,
  onProgress?: (progress: number) => void,
) {
  let source = new File(job.sourceUri);
  if (job.sourceFingerprint === "pending") {
    if (!source.exists || source.size !== job.sourceSizeBytes) {
      throw new Error("The selected Clip is no longer available.");
    }
    const stagedSource = new File(
      getStagingDirectory(),
      `${job.id}-source.${safeExtension({
        uri: job.sourceUri,
        fileName: job.fileName,
        type: "video",
        duration: job.durationMs,
        width: job.width,
        height: job.height,
        fileSize: job.sourceSizeBytes,
        mimeType: job.sourceContentType,
      })}`,
    );
    if (stagedSource.exists) stagedSource.delete();
    try {
      await source.copy(stagedSource);
    } catch (cause) {
      if (stagedSource.exists) stagedSource.delete();
      throw cause;
    }
    if (!stagedSource.exists || stagedSource.size !== job.sourceSizeBytes) {
      if (stagedSource.exists) stagedSource.delete();
      throw new Error("Could not safely stage the selected Clip video.");
    }
    const sourceFingerprint = fingerprint(stagedSource);
    job = await updateJob(job.id, {
      sourceUri: stagedSource.uri,
      sourceFingerprint,
    });
    source = stagedSource;
  }
  if (
    !source.exists ||
    source.size !== job.sourceSizeBytes ||
    fingerprint(source) !== job.sourceFingerprint
  ) {
    throw new Error("The staged original video is missing or has changed.");
  }
  const current = await updateJob(job.id, {
    status: "preparing",
    stage: job.sourceSizeBytes >= CLIP_COMPRESSION_THRESHOLD_BYTES ? "compressing" : "preparing",
    progress: 0,
    error: null,
  });
  let uploadFile: File = source;
  let contentType = current.sourceContentType;
  if (job.sourceSizeBytes >= CLIP_COMPRESSION_THRESHOLD_BYTES) {
    const { getVideoMetaData, Video } = await loadVideoCompressor();
    const metadata = await getVideoMetaData(source.uri);
    const durationMs = Math.round(Number(metadata.duration) * 1_000);
    const width = Number(metadata.width);
    const height = Number(metadata.height);
    if (
      !Number.isFinite(durationMs) ||
      durationMs <= 0 ||
      !Number.isSafeInteger(width) ||
      width <= 0 ||
      !Number.isSafeInteger(height) ||
      height <= 0
    ) {
      throw new Error("The original video metadata could not be verified for compression.");
    }
    const bitrate = Math.floor((job.sourceSizeBytes * 8 / (durationMs / 1_000)) * 0.9);
    const temporaryOutputUri = await Video.compress(
      source.uri,
      {
        compressionMethod: "manual",
        maxSize: Math.max(width, height),
        bitrate,
        preserveMetadata: false,
        minimumFileSizeForCompress: 0,
        progressDivider: 1,
      },
      (progress) => {
        const normalized = Math.max(0, Math.min(100, Math.floor(progress)));
        onProgress?.(normalized);
        queueProgressUpdate(job.id, "compressing", normalized);
      },
    );
    const temporaryOutput = new File(temporaryOutputUri);
    try {
      await progressWrites.get(job.id);
    } catch (cause) {
      if (temporaryOutput.exists && temporaryOutput.uri !== source.uri) temporaryOutput.delete();
      throw cause;
    } finally {
      progressWrites.delete(job.id);
    }
    const stagedOutput = new File(getStagingDirectory(), `${job.id}-compressed.mp4`);
    try {
      if (
        temporaryOutput.uri === source.uri ||
        !temporaryOutput.exists ||
        !Number.isSafeInteger(temporaryOutput.size) ||
        !temporaryOutput.size
      ) {
        throw new Error("Video compression did not produce a complete output file.");
      }
      if (stagedOutput.exists) stagedOutput.delete();
      await temporaryOutput.copy(stagedOutput);
      if (!stagedOutput.exists || !Number.isSafeInteger(stagedOutput.size) || !stagedOutput.size) {
        throw new Error("The compressed video could not be verified after staging.");
      }
      const outputMetadata = await getVideoMetaData(stagedOutput.uri);
      const outputDurationMs = Math.round(Number(outputMetadata.duration) * 1_000);
      const durationDrift = Math.abs(outputDurationMs - durationMs);
      const outputWidth = Number(outputMetadata.width);
      const outputHeight = Number(outputMetadata.height);
      const outputDimensionsWithinSource =
        Math.max(outputWidth, outputHeight) <= Math.max(width, height) &&
        Math.min(outputWidth, outputHeight) <= Math.min(width, height);
      if (
        !Number.isFinite(outputDurationMs) ||
        outputDurationMs <= 0 ||
        durationDrift > Math.max(MAX_COMPRESSED_DURATION_DRIFT_MS, durationMs * 0.01) ||
        !Number.isSafeInteger(outputWidth) ||
        outputWidth <= 0 ||
        !Number.isSafeInteger(outputHeight) ||
        outputHeight <= 0 ||
        !outputDimensionsWithinSource
      ) {
        throw new Error("The compressed video failed duration or resolution verification.");
      }
      if (stagedOutput.size >= source.size) {
        stagedOutput.delete();
        await updateJob(job.id, {
          durationMs,
          width,
          height,
          stage: "preparing",
          progress: 100,
        });
        uploadFile = source;
        contentType = current.sourceContentType;
      } else {
        uploadFile = stagedOutput;
        contentType = "video/mp4";
      }
    } catch (cause) {
      if (stagedOutput.exists) {
        try {
          stagedOutput.delete();
        } catch (cleanupCause) {
          console.warn("Could not remove an invalid compressed Clip file.", safeErrorName(cleanupCause));
        }
      }
      throw cause;
    } finally {
      if (temporaryOutput.exists && temporaryOutput.uri !== source.uri) {
        try {
          temporaryOutput.delete();
        } catch (cause) {
          console.warn("Could not remove a temporary compressed Clip file.", safeErrorName(cause));
        }
      }
    }
    await updateJob(job.id, {
      durationMs,
      width,
      height,
      stage: "preparing",
      progress: 100,
    });
  }
  const uploadSizeBytes = uploadFile.size;
  if (
    !Number.isSafeInteger(uploadSizeBytes) ||
    uploadSizeBytes === null ||
    uploadSizeBytes <= 0 ||
    uploadSizeBytes > MAX_CLIP_VIDEO_BYTES
  ) {
    throw new Error("The prepared video exceeds the maximum multipart upload size.");
  }
  const uploadFingerprint = fingerprint(uploadFile);
  return updateJob(job.id, {
    uploadUri: uploadFile.uri,
    uploadSizeBytes,
    uploadFingerprint,
    contentType,
    status: "uploading",
    stage: "uploading",
    progress: 0,
    error: null,
  });
}

function delay(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Clip upload was canceled.", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, milliseconds);
    const cancel = () => {
      clearTimeout(timer);
      reject(new DOMException("Clip upload was canceled.", "AbortError"));
    };
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function putPartWithRetry(
  job: NativeClipUploadJob,
  partNumber: number,
  offset: number,
  length: number,
  signal: AbortSignal,
) {
  let lastError: unknown;
  for (const delayMs of PART_RETRY_DELAYS_MS) {
    if (signal.aborted) throw new DOMException("Clip upload was canceled.", "AbortError");
    if (delayMs > 0) await delay(delayMs, signal);
    try {
      const uploadUrl = await signClipMultipartPart({
        objectKey: job.objectKey!,
        multipartUploadId: job.multipartUploadId!,
        sessionToken: job.sessionToken!,
        partNumber,
        contentType: job.contentType!,
        sizeBytes: job.uploadSizeBytes!,
        durationMs: job.durationMs,
      });
      let lastProgressUpdate = 0;
      await uploadClipPart({
        uri: job.uploadUri!,
        offset,
        length,
        totalSizeBytes: job.uploadSizeBytes!,
        partNumber,
        multipartUploadId: job.multipartUploadId!,
        uploadUrl,
        signal,
        onProgress: (sent) => {
          const now = Date.now();
          if (now - lastProgressUpdate < 250 && sent !== length) return;
          lastProgressUpdate = now;
          const bytesComplete = job.completedParts.reduce((total, completedPart) => {
            const partOffset = (completedPart - 1) * CLIP_MULTIPART_PART_BYTES;
            return total + Math.min(CLIP_MULTIPART_PART_BYTES, job.uploadSizeBytes! - partOffset);
          }, 0);
          const progress = Math.min(
            99,
            Math.floor(((bytesComplete + sent) / job.uploadSizeBytes!) * 100),
          );
          queueProgressUpdate(job.id, "uploading", progress);
        },
      });
      await progressWrites.get(job.id);
      progressWrites.delete(job.id);
      return;
    } catch (cause) {
      lastError = cause;
      if (signal.aborted) throw cause;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Clip part upload failed after retries.");
}

async function cleanupLocalFiles(job: NativeClipUploadJob) {
  for (const uri of new Set([job.sourceUri, job.uploadUri].filter((value): value is string => !!value))) {
    const file = new File(uri);
    if (!file.exists) continue;
    try {
      file.delete();
    } catch (cause) {
      console.warn("Could not remove staged Clip upload media.", safeErrorName(cause));
    }
  }
}

function clipFinalizeInput(job: NativeClipUploadJob) {
  if (!job.objectKey || !job.uploadSizeBytes || !job.contentType) {
    throw new Error("The prepared Clip upload is missing required file state.");
  }
  return {
    uploadId: job.objectKey,
    contentType: job.contentType,
    sizeBytes: job.uploadSizeBytes,
    durationMs: job.durationMs,
  };
}

async function uploadClipDirectly(
  initialJob: NativeClipUploadJob,
  signal: AbortSignal,
) {
  let job = initialJob;
  const finalizeInput = () => clipFinalizeInput(job);
  if (job.objectKey) {
    try {
      return {
        job,
        publicUrl: await finalizeClipUpload(finalizeInput()),
      };
    } catch (cause) {
      if (
        !(cause instanceof Error) ||
        cause.name !== "MediaStorageObjectNotFoundError"
      ) {
        throw cause;
      }
    }
  }

  const sizeBytes = job.uploadSizeBytes!;
  const contentType = job.contentType!;
  const upload = await createClipUpload({
    contentType,
    sizeBytes,
    durationMs: job.durationMs,
    ...(job.objectKey ? { uploadKey: job.objectKey } : {}),
  });
  job = await updateJob(job.id, {
    objectKey: upload.uploadId,
    uploadMode: "direct",
    status: "uploading",
    stage: "uploading",
    error: null,
  });

  try {
    await uploadClipDirect({
      uri: job.uploadUri!,
      uploadUrl: upload.uploadUrl,
      requiredHeaders: upload.requiredHeaders,
      contentType,
      sizeBytes,
      signal,
      onProgress: (sent) => {
        const progress = Math.min(99, Math.floor((sent / sizeBytes) * 100));
        queueProgressUpdate(job.id, "uploading", progress);
      },
    });
    await progressWrites.get(job.id);
    progressWrites.delete(job.id);
  } catch (uploadError) {
    if (signal.aborted) throw uploadError;
    try {
      const publicUrl = await finalizeClipUpload(finalizeInput());
      return { job, publicUrl };
    } catch (verificationError) {
      if (
        verificationError instanceof Error &&
        verificationError.name === "MediaStorageObjectNotFoundError"
      ) {
        throw uploadError;
      }
      throw verificationError;
    }
  }

  job = await updateJob(job.id, {
    status: "finalizing",
    stage: "finalizing",
    progress: 100,
  });
  return {
    job,
    publicUrl: await finalizeClipUpload(finalizeInput()),
  };
}

async function runJob(jobId: string, signal: AbortSignal) {
  const initialJob = jobs.get(jobId);
  if (!initialJob) return;
  let job: NativeClipUploadJob = initialJob;
  const { data: authData, error: authError } = await nativeSupabase.auth.getUser();
  if (authError) throw authError;
  if (authData.user?.id !== job.authorId) {
    throw new Error("Sign in as the account that started this Clip upload.");
  }
  const uploadPolicy = await getClipUploadPolicy();
  const sourceFile = new File(job.sourceUri);
  if (
    !sourceFile.exists ||
    sourceFile.size !== job.sourceSizeBytes ||
    sourceFile.size > uploadPolicy.maxUploadBytes
  ) {
    if (sourceFile.size !== null && sourceFile.size > uploadPolicy.maxUploadBytes) {
      throw new Error(getClipUploadLimitMessage(uploadPolicy.maxUploadBytes));
    }
    throw new Error("The staged original video is missing or has changed.");
  }
  if (job.status === "preparing") {
    job = await prepareJob(job);
  }
  if (!job.uploadUri || !job.uploadSizeBytes || !job.uploadFingerprint || !job.contentType) {
    throw new Error("The prepared Clip upload is missing required file state.");
  }
  const uploadUri = job.uploadUri;
  const uploadSizeBytes = job.uploadSizeBytes;
  const uploadFingerprint = job.uploadFingerprint;
  const contentType = job.contentType;
  const file = new File(uploadUri);
  if (
    !file.exists ||
    file.size !== uploadSizeBytes ||
    fingerprint(file) !== uploadFingerprint
  ) {
    throw new Error("The prepared Clip file is missing or has changed.");
  }
  if (uploadSizeBytes > uploadPolicy.maxUploadBytes) {
    throw new Error(getClipUploadLimitMessage(uploadPolicy.maxUploadBytes));
  }

  const existingMultipartSession = Boolean(job.multipartUploadId);
  const uploadMode = job.uploadMode ??
    (existingMultipartSession
      ? "multipart"
      : uploadPolicy.multipartEnabled &&
          uploadSizeBytes > uploadPolicy.directUploadMaxBytes
        ? "multipart"
        : "direct");
  if (uploadMode === "multipart" && !uploadPolicy.multipartEnabled) {
    throw new Error("Multipart Clip uploads are temporarily disabled.");
  }
  if (uploadMode === "direct" && uploadSizeBytes > uploadPolicy.directUploadMaxBytes) {
    throw new Error(getClipUploadLimitMessage(uploadPolicy.directUploadMaxBytes));
  }
  if (job.uploadMode !== uploadMode) {
    job = await updateJob(job.id, { uploadMode });
  }

  let publicUrl: string;
  if (uploadMode === "direct") {
    ({ job, publicUrl } = await uploadClipDirectly(job, signal));
  } else {
    if (!job.objectKey || !job.multipartUploadId || !job.sessionToken) {
      const session = await createClipMultipart({
        contentType,
        sizeBytes: uploadSizeBytes,
        durationMs: job.durationMs,
      });
      try {
        job = await updateJob(job.id, {
          objectKey: session.objectKey,
          uploadMode: "multipart",
          multipartUploadId: session.multipartUploadId,
          sessionToken: session.sessionToken,
          completedParts: [],
        });
      } catch (cause) {
        if (cause instanceof ClipPostWriteUncertainError) {
          await updateJob(job.id, { postWriteUncertain: true });
          throw cause;
        }
        try {
          await abortClipMultipart({
            objectKey: session.objectKey,
            multipartUploadId: session.multipartUploadId,
            sessionToken: session.sessionToken,
            contentType: session.contentType,
            sizeBytes: session.sizeBytes,
            durationMs: session.durationMs,
          });
        } catch (cleanupCause) {
          console.warn("Could not abort an unpersisted Clip multipart upload.", safeErrorName(cleanupCause));
        }
        throw cause;
      }
    }
    const partCount = Math.ceil(uploadSizeBytes / CLIP_MULTIPART_PART_BYTES);
    if (job.completedParts.length < partCount) {
      const completedParts = job.completedParts;
      const bytesComplete = completedParts.reduce((total, completedPart) => {
        const partOffset = (completedPart - 1) * CLIP_MULTIPART_PART_BYTES;
        return total + Math.min(CLIP_MULTIPART_PART_BYTES, uploadSizeBytes - partOffset);
      }, 0);
      job = await updateJob(job.id, {
        status: "uploading",
        stage: "uploading",
        progress: Math.min(99, Math.floor((bytesComplete / uploadSizeBytes) * 100)),
        error: null,
      });
    }
    for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
      if (signal.aborted) throw new DOMException("Clip upload was canceled.", "AbortError");
      if (job.completedParts.includes(partNumber)) continue;
      const offset = (partNumber - 1) * CLIP_MULTIPART_PART_BYTES;
      const length = Math.min(CLIP_MULTIPART_PART_BYTES, uploadSizeBytes - offset);
      await putPartWithRetry(job, partNumber, offset, length, signal);
      job = await updateJob(job.id, {
        completedParts: [...job.completedParts, partNumber],
        progress: Math.min(99, Math.floor(
          (Math.min(partNumber * CLIP_MULTIPART_PART_BYTES, uploadSizeBytes) /
            uploadSizeBytes) * 100,
        )),
      });
    }
    job = await updateJob(job.id, { status: "finalizing", stage: "finalizing", progress: 100 });
    publicUrl = await completeClipMultipart({
      objectKey: job.objectKey!,
      multipartUploadId: job.multipartUploadId!,
      sessionToken: job.sessionToken!,
      contentType,
      sizeBytes: uploadSizeBytes,
      durationMs: job.durationMs,
    });
  }
  job = await updateJob(job.id, {
    status: "publishing",
    stage: "publishing",
    publicUrl,
    postWriteUncertain: true,
    progress: 100,
  });
  try {
    await createNativeClipPost({
      authorId: job.authorId,
      caption: job.caption,
      videoUrl: publicUrl,
    });
  } catch (cause) {
    if (cause instanceof ClipPostWriteUncertainError) {
      await updateJob(job.id, {
        status: "publishing",
        stage: "publishing",
        postWriteUncertain: true,
        error: safeError(cause),
      });
      throw cause;
    }
    try {
      await deleteNativeR2Media(publicUrl);
    } catch (cleanupCause) {
      console.warn("Could not clean up a Clip after post creation failed.", safeErrorName(cleanupCause));
      throw new Error(
        `${safeError(cause)} The uploaded media could not be removed.`,
        { cause },
      );
    }
    await updateJob(job.id, {
      objectKey: null,
      uploadMode: null,
      multipartUploadId: null,
      sessionToken: null,
      completedParts: [],
      publicUrl: null,
      postWriteUncertain: false,
    });
    throw cause;
  }
  job = await updateJob(job.id, {
    status: "completed",
    stage: null,
    progress: 100,
    error: null,
    postWriteUncertain: false,
  });
  await cleanupLocalFiles(job);
}

async function resumeRecoverableJobs() {
  if (!appForeground) return;
  let sessionResult: Awaited<ReturnType<typeof nativeSupabase.auth.getSession>>;
  try {
    sessionResult = await nativeSupabase.auth.getSession();
  } catch (cause) {
    managerError = safeError(cause);
    emit();
    return;
  }
  const { data, error } = sessionResult;
  if (error) {
    managerError = safeError(error);
    emit();
    return;
  }
  if (managerError !== null) {
    managerError = null;
    emit();
  }
  const userId = data.session?.user.id;
  if (!userId) return;
  for (const job of recoverableJobs()) {
    if (job.authorId === userId) startRunner(job.id);
  }
}

function startRunner(jobId: string) {
  if (!appForeground || cancelRequested.has(jobId) || preparing.has(jobId) || runners.has(jobId)) return;
  const controller = new AbortController();
  controllers.set(jobId, controller);
  const runner = runJob(jobId, controller.signal)
    .catch(async (cause: unknown) => {
      const current = jobs.get(jobId);
      if (!current) return;
      if (cancelRequested.has(jobId)) return;
      if (!appForeground && controller.signal.aborted) {
        await updateJob(jobId, {
          status: current.status === "preparing" ? "preparing" : "uploading",
          stage: current.status === "preparing" ? current.stage : "uploading",
          error: null,
        });
        return;
      }
      await updateJob(jobId, {
        status: "failed",
        stage: current.stage,
        error: safeError(cause),
      });
    })
    .finally(() => {
      runners.delete(jobId);
      controllers.delete(jobId);
      if (appForeground) void resumeRecoverableJobs();
    });
  runners.set(jobId, runner);
}

export async function enqueueNativeClipUpload(input: EnqueueInput) {
  await ensureInitialized();
  if (!input.authorId) throw new Error("Sign in before posting a Clip.");
  if (preparing.has(input.id) || runners.has(input.id)) {
    throw new Error("This Clip upload is already in progress.");
  }
  const previous = jobs.get(input.id);
  if (previous && previous.status !== "failed") {
    throw new Error("This Clip upload has already been accepted.");
  }
  const { data: authData, error: authError } = await nativeSupabase.auth.getUser();
  if (authError) throw authError;
  if (authData.user?.id !== input.authorId) {
    throw new Error("Sign in as the account that started this Clip upload.");
  }
  if (input.asset.type !== "video") throw new Error("Choose a video to post a Clip.");
  if (!Number.isFinite(input.asset.duration) || input.asset.duration <= 0) {
    throw new Error("The video duration could not be determined. Choose another video.");
  }
  if (!input.asset.uri) throw new Error("Choose a video to post a Clip.");
  const selectedFile = new File(input.asset.uri);
  const uploadPolicy = await getClipUploadPolicy();
  if (
    !selectedFile.exists ||
    !Number.isSafeInteger(selectedFile.size) ||
    selectedFile.size === null ||
    selectedFile.size <= 0
  ) {
    throw new Error("The selected video file could not be read.");
  }
  if (selectedFile.size > uploadPolicy.maxUploadBytes) {
    throw new Error(getClipUploadLimitMessage(uploadPolicy.maxUploadBytes));
  }
  const existing = previous;
  let job = existing && existing.status === "failed"
    ? await updateJob(input.id, { caption: input.caption, error: null, status: "preparing" })
    : await createJob(input, uploadPolicy.maxUploadBytes);
  if (!existing || existing.status !== "failed") await persist(job);
  startRunner(job.id);
  return job.id;
}

export async function initializeNativeClipUploadManager() {
  await ensureInitialized();
  await resumeRecoverableJobs();
}

export async function retryNativeClipUpload(id: string) {
  await ensureInitialized();
  const job = jobs.get(id);
  if (!job || job.status !== "failed") {
    throw new Error("This Clip upload is not available to retry.");
  }
  await updateJob(id, { status: job.uploadUri ? "uploading" : "preparing", error: null });
  startRunner(id);
}

export async function cancelNativeClipUpload(id: string) {
  await ensureInitialized();
  const job = jobs.get(id);
  if (!job || job.status === "completed" || job.status === "canceled") return;
  if (
    (job.stage === "publishing" && job.status !== "failed") ||
    job.postWriteUncertain
  ) {
    throw new Error("This Clip is already being published and cannot be canceled.");
  }
  cancelRequested.add(id);
  controllers.get(id)?.abort();
  try {
    await runners.get(id);
    const current = jobs.get(id);
    if (!current) return;
    if (current.publicUrl) {
      await deleteNativeR2Media(current.publicUrl);
    } else if (current.objectKey && current.uploadMode === "direct") {
      await deleteNativeR2Media(resolvePublicMediaUrl(
        current.objectKey,
        PUBLIC_R2_BASE_URL,
      ));
    } else if (current.objectKey && current.multipartUploadId) {
      await abortClipMultipart({
        objectKey: current.objectKey,
        multipartUploadId: current.multipartUploadId,
        sessionToken: current.sessionToken!,
        contentType: current.contentType!,
        sizeBytes: current.uploadSizeBytes!,
        durationMs: current.durationMs,
      });
    }
    await cleanupLocalFiles(current);
    await updateJob(id, { status: "canceled", stage: null, error: null });
  } catch (cause) {
    await updateJob(id, {
      status: "failed",
      error: `Could not cancel the Clip upload: ${safeError(cause)}`,
    });
    throw cause;
  } finally {
    cancelRequested.delete(id);
  }
}

export async function dismissNativeClipUpload(id: string) {
  await ensureInitialized();
  const job = jobs.get(id);
  if (!job || !["completed", "failed", "canceled"].includes(job.status)) return;
  await cleanupLocalFiles(job);
  await AsyncStorage.removeItem(jobKey(id));
  jobs.delete(id);
  emit();
}

export function getNativeClipUploadJobs() {
  return [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export function getNativeClipUploadManagerError() {
  return managerError;
}

export function subscribeNativeClipUploadJobs(listener: () => void) {
  listeners.add(listener);
  void ensureInitialized().then(resumeRecoverableJobs).catch(() => undefined);
  return () => {
    listeners.delete(listener);
  };
}

export function disposeClipUploadManagerForTests() {
  appStateSubscription?.remove();
  appStateSubscription = null;
  jobs.clear();
  listeners.clear();
  runners.clear();
  controllers.clear();
  cancelRequested.clear();
  progressWrites.clear();
  preparing.clear();
  initialized = null;
  managerError = null;
}
