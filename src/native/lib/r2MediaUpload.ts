import {
  FileSystemUploadType,
  cacheDirectory,
  deleteAsync,
  EncodingType,
  getInfoAsync,
  uploadAsync,
  writeAsStringAsync,
} from "expo-file-system/legacy";
import { nativeSupabase } from "./supabase";
import {
  createPrivateMediaReference,
  parseMediaReference,
  resolvePublicMediaUrl,
} from "../../lib/mediaReference";

export type NativePublicMediaCategory =
  | "profile-image"
  | "profile-original"
  | "vibespro-portrait"
  | "post-image"
  | "post-audio"
  | "story-image"
  | "flick-image";

export const PUBLIC_R2_BASE_URL = "https://media.metoyouvibes.com";

export function getNativePublicMediaCategory(category: NativePublicMediaCategory) {
  return category;
}

export type NativePrivateMediaCategory = "message-attachment";

type NativeR2UploadInput = {
  category: NativePublicMediaCategory | NativePrivateMediaCategory;
  contentType: string;
  uri?: string;
  base64?: string;
  sizeBytes?: number;
  durationMs?: number;
  conversationId?: string;
  signal?: AbortSignal;
};

const PRIVATE_CHAT_MAX_BYTES = 25 * 1024 * 1024;

function safeErrorName(cause: unknown) {
  return cause instanceof Error ? cause.name : "UnknownError";
}

type EdgeUploadResponse = {
  uploadId: string;
  uploadUrl: string;
  method: "PUT";
  contentType: string;
  requiredHeaders: Record<string, string>;
  expiresIn: number;
  sizeBytes: number;
};

type EdgeFinalizeResponse = {
  reference: string;
  publicUrl: string | null;
};

function base64ByteLength(value: string) {
  const normalized = value.replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor(normalized.length * 3 / 4) - padding);
}

async function requireAuthenticatedSession() {
  const { data, error } = await nativeSupabase.auth.getSession();
  if (error) throw error;
  if (!data.session) throw new Error("Authentication is required to upload media.");
  return data.session.user.id;
}

async function getFileSize(uri: string) {
  const info = await getInfoAsync(uri);
  if (!info.exists || info.isDirectory) {
    throw new Error("The selected media file could not be read.");
  }
  if (!Number.isSafeInteger(info.size) || info.size <= 0) {
    throw new Error("The selected media file is empty.");
  }
  return info.size;
}

async function invokeMediaStorage(body: Record<string, unknown>) {
  const { data, error } = await nativeSupabase.functions.invoke("media-storage", {
    body,
  });
  if (error) throw error;
  if (!data || typeof data !== "object") {
    throw new Error("The media-storage function returned an invalid response.");
  }
  return data as Record<string, unknown>;
}

export async function deleteNativeR2Media(reference: string) {
  await requireAuthenticatedSession();
  const data = await invokeMediaStorage({ action: "delete", reference });
  if (data.deleted !== true) {
    throw new Error("The media-storage function did not confirm media deletion.");
  }
}

async function cleanupUnfinalizedUpload(
  category: NativeR2UploadInput["category"],
  uploadId: string,
) {
  const reference = category === "message-attachment"
    ? createPrivateMediaReference(category, uploadId)
    : resolvePublicMediaUrl(uploadId, PUBLIC_R2_BASE_URL);
  await deleteNativeR2Media(reference);
}

async function uploadNativeR2Object(
  input: NativeR2UploadInput,
): Promise<{ reference: string; publicUrl: string | null }> {
  const userId = await requireAuthenticatedSession();
  if (!input.uri && !input.base64) {
    throw new Error("No media file was selected.");
  }
  if (input.signal?.aborted) {
    throw new DOMException("The media upload was cancelled.", "AbortError");
  }
  if (input.category === "message-attachment" && !input.conversationId) {
    throw new Error("A conversation is required to upload a private chat attachment.");
  }

  let uploadUri = input.uri ?? null;
  let temporaryUri: string | null = null;
  try {
    if (!uploadUri) {
      if (!cacheDirectory) {
        throw new Error("Temporary media storage is unavailable.");
      }
      const sizeBytes = base64ByteLength(input.base64!);
      if (sizeBytes <= 0) throw new Error("The selected media file is empty.");
      temporaryUri = `${cacheDirectory}/r2-upload-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
      await writeAsStringAsync(temporaryUri, input.base64!, {
        encoding: EncodingType.Base64,
      });
      uploadUri = temporaryUri;
    }

    const actualSizeBytes = await getFileSize(uploadUri);
    if (
      input.category === "message-attachment" &&
      actualSizeBytes > PRIVATE_CHAT_MAX_BYTES
    ) {
      throw new Error("Attachments must be 25 MB or smaller.");
    }
    const sizeBytes = input.sizeBytes ?? actualSizeBytes;
    if (
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes <= 0 ||
      sizeBytes !== actualSizeBytes ||
      (input.base64 && sizeBytes !== base64ByteLength(input.base64))
    ) {
      throw new Error("The selected media file size is invalid.");
    }

    const createData = await invokeMediaStorage({
      action: "create-upload",
      category: input.category,
      contentType: input.contentType,
      sizeBytes,
      ...(input.category === "message-attachment"
        ? { conversationId: input.conversationId }
        : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    });
    const uploadUrl = createData.uploadUrl;
    const uploadId = createData.uploadId;
    const method = createData.method;
    const expiresIn = createData.expiresIn;
    if (
      typeof uploadUrl !== "string" ||
      typeof uploadId !== "string" ||
      method !== "PUT" ||
      typeof expiresIn !== "number" ||
      expiresIn <= 0 ||
      typeof createData.contentType !== "string"
    ) {
      throw new Error("The media-storage function returned an invalid upload request.");
    }
    if (createData.sizeBytes !== sizeBytes) {
      throw new Error("The media-storage upload size does not match the selected file.");
    }

    const serverHeaders = createData.requiredHeaders;
    if (!serverHeaders || typeof serverHeaders !== "object" || Array.isArray(serverHeaders)) {
      throw new Error("The media-storage function returned invalid signed headers.");
    }
    const requiredHeaders = serverHeaders as Record<string, unknown>;
    const contentTypeHeader = Object.entries(requiredHeaders)
      .find(([name]) => name.toLowerCase() === "content-type")?.[1];
    const contentLengthHeader = Object.entries(requiredHeaders)
      .find(([name]) => name.toLowerCase() === "content-length")?.[1];
    const ifNoneMatchHeader = Object.entries(requiredHeaders)
      .find(([name]) => name.toLowerCase() === "if-none-match")?.[1];
    if (
      contentTypeHeader !== createData.contentType ||
      ifNoneMatchHeader !== "*" ||
      (contentLengthHeader !== undefined && contentLengthHeader !== String(sizeBytes)) ||
      Object.values(requiredHeaders).some((value) => typeof value !== "string")
    ) {
      throw new Error("The media-storage function returned incomplete signed headers.");
    }
    const contentType = createData.contentType;
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(sizeBytes),
      ...Object.fromEntries(
        Object.entries(requiredHeaders).map(([name, value]) => [name, String(value)]),
      ),
    };
    headers["Content-Type"] = contentType;
    headers["Content-Length"] = String(sizeBytes);
    headers["If-None-Match"] = "*";

    try {
      const result = await uploadAsync(uploadUrl, uploadUri, {
        httpMethod: "PUT",
        uploadType: FileSystemUploadType.BINARY_CONTENT,
        headers,
      });
      if (result.status === 412) {
        throw new Error("The media upload was rejected because the object already exists.");
      }
      if (result.status < 200 || result.status >= 300) {
        throw new Error(`The media upload failed (${result.status}).`);
      }
    } catch (uploadCause) {
      try {
        await cleanupUnfinalizedUpload(input.category, uploadId);
      } catch (cleanupCause) {
        console.warn(
          "Could not clean up the R2 upload after the PUT failed.",
          safeErrorName(cleanupCause),
        );
      }
      throw uploadCause;
    }

    try {
      const finalizeData = await invokeMediaStorage({
        action: "finalize-upload",
        uploadId,
        contentType,
        sizeBytes,
        ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      });
      const reference = finalizeData.reference;
      const publicUrl = finalizeData.publicUrl;
      if (typeof reference !== "string") {
        throw new Error("The media upload could not be finalized.");
      }

      if (input.category === "message-attachment") {
        const parsed = parseMediaReference(reference);
        const segments = parsed.objectKey?.split("/");
        if (
          parsed.kind !== "r2-private" ||
          parsed.category !== input.category ||
          parsed.objectKey !== uploadId ||
          !segments ||
          segments[0] !== userId ||
          segments[2] !== input.conversationId ||
          publicUrl !== null
        ) {
          throw new Error("The media-storage function returned an invalid private media reference.");
        }
        return { reference, publicUrl: null };
      }

      if (typeof publicUrl !== "string" || publicUrl !== reference) {
        throw new Error("The media upload could not be finalized.");
      }
      return { reference, publicUrl };
    } catch (finalizeCause) {
      try {
        await cleanupUnfinalizedUpload(input.category, uploadId);
      } catch (cleanupCause) {
        console.warn(
          "Could not clean up the R2 upload after finalization failed.",
          safeErrorName(cleanupCause),
        );
      }
      throw finalizeCause;
    }
  } finally {
    if (temporaryUri) {
      try {
        await deleteAsync(temporaryUri, { idempotent: true });
      } catch (cleanupCause) {
        console.warn("Could not remove a temporary R2 upload file.", safeErrorName(cleanupCause));
      }
    }
  }
}

export async function uploadNativeR2Media(
  input: Omit<NativeR2UploadInput, "category" | "conversationId"> & {
    category: NativePublicMediaCategory;
  },
): Promise<string> {
  const result = await uploadNativeR2Object(input);
  if (!result.publicUrl) {
    throw new Error("The public media upload did not return a public URL.");
  }
  return result.publicUrl;
}

export async function uploadNativePrivateR2Media(input: {
  category: NativePrivateMediaCategory;
  conversationId: string;
  contentType: string;
  uri: string;
  sizeBytes?: number;
  signal?: AbortSignal;
}): Promise<string> {
  const result = await uploadNativeR2Object(input);
  if (result.publicUrl !== null) {
    throw new Error("The private media upload returned a public URL.");
  }
  return result.reference;
}
