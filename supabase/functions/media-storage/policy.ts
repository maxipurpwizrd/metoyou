import {
  PRIVATE_MEDIA_CATEGORIES,
  type PrivateMediaCategory,
} from "../../../src/lib/mediaReference.ts";

export const MEDIA_URL_TTL_SECONDS = 300;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
export const CLIP_MULTIPART_PART_BYTES = 8 * MIB;
export const MAX_CLIP_MULTIPART_PARTS = 10_000;
export const MAX_CLIP_VIDEO_BYTES =
  CLIP_MULTIPART_PART_BYTES * MAX_CLIP_MULTIPART_PARTS;
export const DEFAULT_CLIP_UPLOAD_MAX_BYTES = 20_000_000;
// Cloudflare R2's documented single-part upload ceiling is 5 GiB minus 5 MiB.
export const MAX_CLIP_DIRECT_UPLOAD_BYTES = 5 * GIB - 5 * MIB;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
] as const;
const AUDIO_TYPES = [
  "audio/aac",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "audio/x-m4a",
] as const;
const VIDEO_TYPES = [
  "video/mp4",
  "video/quicktime",
  "video/webm",
] as const;
const ATTACHMENT_TYPES = [
  ...IMAGE_TYPES,
  ...AUDIO_TYPES,
  ...VIDEO_TYPES,
  "application/octet-stream",
  "application/pdf",
  "application/rtf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/csv",
  "text/plain",
] as const;

export const MEDIA_CATEGORIES = {
  "profile-image": { access: "public", maxBytes: 25 * MIB, mimeTypes: IMAGE_TYPES },
  "profile-original": { access: "public", maxBytes: 25 * MIB, mimeTypes: IMAGE_TYPES },
  "vibespro-portrait": { access: "public", maxBytes: 25 * MIB, mimeTypes: IMAGE_TYPES },
  "post-image": { access: "public", maxBytes: 5 * MIB, mimeTypes: IMAGE_TYPES },
  "post-audio": { access: "public", maxBytes: 20 * MIB, mimeTypes: AUDIO_TYPES },
  "story-image": { access: "public", maxBytes: 5 * MIB, mimeTypes: IMAGE_TYPES },
  "flick-image": { access: "public", maxBytes: 15 * MIB, mimeTypes: IMAGE_TYPES },
  "clip-video": { access: "public", maxBytes: MAX_CLIP_VIDEO_BYTES, mimeTypes: VIDEO_TYPES },
  "track-audio": { access: "public", maxBytes: 100 * MIB, mimeTypes: AUDIO_TYPES },
  "message-attachment": {
    access: "private",
    maxBytes: 25 * MIB,
    mimeTypes: ATTACHMENT_TYPES,
  },
  "support-attachment": {
    access: "private",
    maxBytes: 25 * MIB,
    mimeTypes: ATTACHMENT_TYPES,
  },
} as const;

export type MediaCategory = keyof typeof MEDIA_CATEGORIES;
export type MediaAccess = "public" | "private";

export class MediaPolicyError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "MediaPolicyError";
  }
}

export function resolveClipUploadMaxBytes(configured: string | undefined) {
  if (configured === undefined || configured.trim() === "") {
    return DEFAULT_CLIP_UPLOAD_MAX_BYTES;
  }
  const value = configured.trim();
  if (!/^[1-9]\d*$/.test(value)) {
    throw new MediaPolicyError("CLIP_MAX_UPLOAD_BYTES must be a positive whole number.", 503);
  }
  const sizeBytes = Number(value);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes > MAX_CLIP_VIDEO_BYTES) {
    throw new MediaPolicyError(
      "CLIP_MAX_UPLOAD_BYTES is outside the supported Clip size range.",
      503,
    );
  }
  return sizeBytes;
}

export function resolveClipUploadSettings(
  configuredMaxBytes: string | undefined,
  configuredMultipartEnabled: string | undefined,
) {
  const configuredMax = resolveClipUploadMaxBytes(configuredMaxBytes);
  const multipartEnabled = configuredMultipartEnabled === "true";
  const maxUploadBytes = multipartEnabled
    ? configuredMax
    : Math.min(configuredMax, MAX_CLIP_DIRECT_UPLOAD_BYTES);
  return {
    maxUploadBytes,
    directUploadMaxBytes: multipartEnabled
      ? Math.min(maxUploadBytes, DEFAULT_CLIP_UPLOAD_MAX_BYTES)
      : maxUploadBytes,
    multipartEnabled,
  };
}

export function assertClipUploadSizeAllowed(sizeBytes: number, maxUploadBytes: number) {
  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > maxUploadBytes
  ) {
    throw new MediaPolicyError("The Clip exceeds the configured upload limit.", 413);
  }
}

export function assertClipMultipartIsEnabled(enabled: boolean) {
  if (!enabled) {
    throw new MediaPolicyError("Multipart Clip uploads are temporarily disabled.", 403);
  }
}

export function getMediaCategory(value: unknown) {
  if (
    typeof value !== "string" ||
    !Object.prototype.hasOwnProperty.call(MEDIA_CATEGORIES, value)
  ) {
    throw new MediaPolicyError("Unsupported media category.");
  }
  return value as MediaCategory;
}

export function rejectArbitraryTargetFields(body: Record<string, unknown>) {
  if (
    Object.hasOwn(body, "bucket") ||
    Object.hasOwn(body, "bucketName") ||
    Object.hasOwn(body, "Bucket") ||
    Object.hasOwn(body, "key") ||
    Object.hasOwn(body, "objectKey") ||
    Object.hasOwn(body, "ownerId")
  ) {
    throw new MediaPolicyError("Bucket, object key, and owner are server controlled.");
  }
}

export function normalizeAndValidateUpload(
  category: MediaCategory,
  contentType: unknown,
  sizeBytes: unknown,
  durationMs?: unknown,
) {
  if (typeof contentType !== "string") {
    throw new MediaPolicyError("A valid content type is required.");
  }
  const normalizedType = contentType.split(";")[0].trim().toLowerCase();
  const policy = MEDIA_CATEGORIES[category];
  if (!(policy.mimeTypes as readonly string[]).includes(normalizedType)) {
    throw new MediaPolicyError(`Content type is not allowed for ${category}.`);
  }
  if (
    typeof sizeBytes !== "number" ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > policy.maxBytes
  ) {
    throw new MediaPolicyError(
      `File size must be between 1 byte and ${policy.maxBytes} bytes for ${category}.`,
    );
  }
  if (category === "clip-video") {
    if (
      typeof durationMs !== "number" ||
      !Number.isSafeInteger(durationMs) ||
      durationMs <= 0
    ) {
      throw new MediaPolicyError("Clip duration must be a positive number of milliseconds.");
    }
  } else if (durationMs !== undefined) {
    throw new MediaPolicyError("Duration is only supported for Clip videos.");
  }
  return { contentType: normalizedType, sizeBytes };
}

export async function validateFinalizedUpload(input: {
  category: MediaCategory;
  expectedContentType: unknown;
  expectedSizeBytes: unknown;
  actualContentType: unknown;
  actualSizeBytes: unknown;
  durationMs?: unknown;
  deleteInvalidObject: () => Promise<void>;
}) {
  let actual: { contentType: string; sizeBytes: number };
  try {
    actual = normalizeAndValidateUpload(
      input.category,
      input.actualContentType,
      input.actualSizeBytes,
      input.durationMs,
    );
  } catch (error) {
    if (!(error instanceof MediaPolicyError)) throw error;
    await deleteInvalidUpload(input.deleteInvalidObject);
    throw new MediaPolicyError(
      "The uploaded object failed validation and was deleted.",
      422,
    );
  }
  const expected = normalizeAndValidateUpload(
    input.category,
    input.expectedContentType,
    input.expectedSizeBytes,
    input.durationMs,
  );
  if (
    actual.contentType !== expected.contentType ||
    actual.sizeBytes !== expected.sizeBytes
  ) {
    await deleteInvalidUpload(input.deleteInvalidObject);
    throw new MediaPolicyError(
      "The uploaded object does not match its declared type or size and was deleted.",
      422,
    );
  }
  return actual;
}

export function expectedClipMultipartPartCount(sizeBytes: number) {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_CLIP_VIDEO_BYTES) {
    throw new MediaPolicyError("The Clip size is outside the multipart upload limit.");
  }
  return Math.ceil(sizeBytes / CLIP_MULTIPART_PART_BYTES);
}

export function validateClipMultipartParts(
  sizeBytes: number,
  parts: readonly { PartNumber?: number; Size?: number; ETag?: string }[],
) {
  const expectedPartCount = expectedClipMultipartPartCount(sizeBytes);
  if (parts.length !== expectedPartCount) {
    throw new MediaPolicyError("The multipart upload is missing one or more Clip parts.");
  }
  return parts.map((part, index) => {
    const expectedSize = index === expectedPartCount - 1
      ? sizeBytes - index * CLIP_MULTIPART_PART_BYTES
      : CLIP_MULTIPART_PART_BYTES;
    if (
      part.PartNumber !== index + 1 ||
      part.Size !== expectedSize ||
      typeof part.ETag !== "string" ||
      !part.ETag
    ) {
      throw new MediaPolicyError("The multipart upload contains an invalid Clip part.");
    }
    return { PartNumber: part.PartNumber, ETag: part.ETag };
  });
}

function bytesToBase64Url(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(value: string) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(
    Math.ceil(value.length / 4) * 4,
    "=",
  );
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export async function createClipMultipartSessionToken(input: {
  secret: string;
  userId: string;
  objectKey: string;
  multipartUploadId: string;
  contentType: string;
  sizeBytes: number;
  durationMs: number;
}) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(input.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const uuid = crypto.randomUUID();
  const payload = [
    input.userId,
    input.objectKey,
    input.multipartUploadId,
    input.contentType,
    input.sizeBytes,
    input.durationMs,
  ].join("|");
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `${uuid}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

export async function verifyClipMultipartSessionToken(input: {
  secret: string;
  token: unknown;
  userId: string;
  objectKey: string;
  multipartUploadId: string;
  contentType: string;
  sizeBytes: number;
  durationMs: number;
}) {
  if (typeof input.token !== "string") {
    throw new MediaPolicyError("A valid Clip multipart session token is required.");
  }
  const [uuid, signature] = input.token.split(".");
  if (
    !uuid ||
    !signature ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid)
  ) {
    throw new MediaPolicyError("A valid Clip multipart session token is required.");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(input.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const payload = [
    input.userId,
    input.objectKey,
    input.multipartUploadId,
    input.contentType,
    input.sizeBytes,
    input.durationMs,
  ].join("|");
  let supplied: Uint8Array;
  try {
    supplied = base64UrlToBytes(signature);
  } catch {
    throw new MediaPolicyError("A valid Clip multipart session token is required.");
  }
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    supplied.buffer.slice(
      supplied.byteOffset,
      supplied.byteOffset + supplied.byteLength,
    ) as ArrayBuffer,
    new TextEncoder().encode(payload),
  );
  if (!valid) {
    throw new MediaPolicyError("The Clip multipart session does not match this upload.", 403);
  }
}

async function deleteInvalidUpload(deleteInvalidObject: () => Promise<void>) {
  try {
    await deleteInvalidObject();
  } catch {
    throw new MediaPolicyError(
      "The invalid uploaded object could not be deleted.",
      503,
    );
  }
}

function extensionForContentType(contentType: string) {
  const extensions: Record<string, string> = {
    "application/octet-stream": "bin",
    "application/pdf": "pdf",
    "application/rtf": "rtf",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "audio/aac": "aac",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/webm": "webm",
    "audio/x-m4a": "m4a",
    "image/heic": "heic",
    "image/heif": "heif",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "text/csv": "csv",
    "text/plain": "txt",
    "video/mp4": "mp4",
    "video/quicktime": "mov",
    "video/webm": "webm",
  };
  return extensions[contentType];
}

export function createMediaObjectKey(input: {
  userId: string;
  category: MediaCategory;
  contentType: string;
  resourceId?: string;
}) {
  if (!UUID_PATTERN.test(input.userId)) {
    throw new MediaPolicyError("The authenticated user identity is invalid.", 401);
  }
  const extension = extensionForContentType(input.contentType);
  if (!extension) throw new MediaPolicyError("Unsupported media content type.");

  if (input.category === "message-attachment" || input.category === "support-attachment") {
    if (!input.resourceId || !UUID_PATTERN.test(input.resourceId)) {
      throw new MediaPolicyError(
        input.category === "message-attachment"
          ? "A valid conversationId is required."
          : "A valid ticketId is required.",
      );
    }
    return `${input.userId}/${input.category}/${input.resourceId}/${crypto.randomUUID()}.${extension}`;
  }
  if (input.resourceId !== undefined) {
    throw new MediaPolicyError("This media category does not accept a resource ID.");
  }
  return `${input.userId}/${input.category}/${crypto.randomUUID()}.${extension}`;
}

export function parseMediaObjectKey(value: unknown) {
  if (typeof value !== "string" || value.startsWith("/") || value.includes("\\")) {
    throw new MediaPolicyError("Invalid media object key.");
  }
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new MediaPolicyError("Invalid media object key.");
  }
  if (segments.length < 3 || !UUID_PATTERN.test(segments[0])) {
    throw new MediaPolicyError("Invalid media object key.");
  }
  const category = getMediaCategory(segments[1]);
  const isPrivate = MEDIA_CATEGORIES[category].access === "private";
  if (segments.length !== (isPrivate ? 4 : 3)) {
    throw new MediaPolicyError("Invalid media object key shape.");
  }
  if (isPrivate && !UUID_PATTERN.test(segments[2])) {
    throw new MediaPolicyError("Invalid private media resource ID.");
  }
  if (!/^[0-9a-f-]{36}\.[a-z0-9]+$/i.test(segments.at(-1) ?? "")) {
    throw new MediaPolicyError("Invalid media object filename.");
  }
  return {
    objectKey: value,
    ownerId: segments[0],
    category,
    access: isPrivate ? "private" as const : "public" as const,
    resourceId: isPrivate ? segments[2] : undefined,
  };
}

export function assertOwnedMediaObject(
  objectKey: string,
  userId: string,
  expectedCategory?: MediaCategory,
  expectedResourceId?: string,
) {
  const parsed = parseMediaObjectKey(objectKey);
  if (
    parsed.ownerId !== userId ||
    (expectedCategory && parsed.category !== expectedCategory) ||
    (expectedResourceId && parsed.resourceId !== expectedResourceId)
  ) {
    throw new MediaPolicyError("You are not authorized to access this media object.", 403);
  }
  return parsed;
}

export async function assertConversationMembership(
  userId: string,
  conversationId: string,
  isMember: (userId: string, conversationId: string) => Promise<boolean>,
) {
  if (!UUID_PATTERN.test(conversationId) || !await isMember(userId, conversationId)) {
    throw new MediaPolicyError("Conversation access is not authorized.", 403);
  }
}

export async function assertSupportTicketOwnership(
  userId: string,
  ticketId: string,
  ownsTicket: (userId: string, ticketId: string) => Promise<boolean>,
) {
  if (!UUID_PATTERN.test(ticketId) || !await ownsTicket(userId, ticketId)) {
    throw new MediaPolicyError("Support ticket access is not authorized.", 403);
  }
}

export async function assertMessageMediaAccess(input: {
  userId: string;
  messageId: string;
  conversationId: string;
  objectKey: string;
  senderId: string | null;
  referenceMatchesMessage: (messageId: string, objectKey: string) => Promise<boolean>;
  isConversationMember: (userId: string, conversationId: string) => Promise<boolean>;
}) {
  const parsed = parseMediaObjectKey(input.objectKey);
  if (
    parsed.category !== "message-attachment" ||
    parsed.resourceId !== input.conversationId ||
    parsed.ownerId !== input.senderId ||
    !UUID_PATTERN.test(input.messageId)
  ) {
    throw new MediaPolicyError("Message attachment access is not authorized.", 403);
  }
  await assertConversationMembership(
    input.userId,
    input.conversationId,
    input.isConversationMember,
  );
  if (!await input.referenceMatchesMessage(input.messageId, input.objectKey)) {
    throw new MediaPolicyError("This attachment is not part of the requested message.", 403);
  }
}

export async function assertSupportAttachmentAccess(input: {
  userId: string;
  ticketId: string;
  objectKey: string;
  ownsTicket: (userId: string, ticketId: string) => Promise<boolean>;
  attachmentExists: (ticketId: string, userId: string, objectKey: string) => Promise<boolean>;
}) {
  const parsed = assertOwnedMediaObject(
    input.objectKey,
    input.userId,
    "support-attachment",
    input.ticketId,
  );
  if (parsed.access !== "private") {
    throw new MediaPolicyError("Support attachments must be private.", 403);
  }
  await assertSupportTicketOwnership(input.userId, input.ticketId, input.ownsTicket);
  if (!await input.attachmentExists(input.ticketId, input.userId, input.objectKey)) {
    throw new MediaPolicyError("This file is not attached to the requested ticket.", 403);
  }
}

export function isPrivateMediaCategory(
  category: MediaCategory,
): category is PrivateMediaCategory {
  return (PRIVATE_MEDIA_CATEGORIES as readonly string[]).includes(category);
}
