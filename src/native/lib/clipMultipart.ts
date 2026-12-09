import { File, FileMode, UploadType } from "expo-file-system";
import { nativeSupabase } from "./supabase";
import {
  CLIP_MULTIPART_PART_BYTES,
  MAX_CLIP_VIDEO_BYTES,
} from "./clipMediaPolicy";

const CLIP_PART_REQUEST_TIMEOUT_MS = 5 * 60 * 1_000;
const R2_S3_HOST_SUFFIX = ".r2.cloudflarestorage.com";
const PART_HEADER_DIAGNOSTIC =
  "signedHeaders=host; explicitHeaders=none; Content-Length/Content-Type are runtime-managed";

function parseSafeResponseBody(body: string, sensitiveValues: readonly string[] = []) {
  let message = body;
  let requestId: string | null = null;
  if (!body) return { message: "", requestId };
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const code = typeof record.code === "string" ? record.code : null;
      const detail = typeof record.error === "string"
        ? record.error
        : typeof record.message === "string"
          ? record.message
          : null;
      message = [code, detail].filter((part): part is string => part !== null).join(": ") ||
        "The Edge Function returned an error response.";
      requestId = typeof record.requestId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.requestId)
        ? record.requestId
        : null;
    }
  } catch {
    const code = body.match(/<Code>([^<]+)<\/Code>/i)?.[1];
    const detail = body.match(/<Message>([^<]+)<\/Message>/i)?.[1];
    if (code || detail) {
      message = [code && `R2 code ${code}`, detail].filter(Boolean).join(": ");
    }
  }
  const sanitized = sanitizeDiagnosticText(message, sensitiveValues);
  return { message: sanitized, requestId };
}

function sanitizeDiagnosticText(message: string, sensitiveValues: readonly string[] = []) {
  let sanitized = message;
  for (const value of sensitiveValues) {
    if (value) sanitized = sanitized.replaceAll(value, "[private value redacted]");
  }
  return sanitized
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, "Bearer [redacted]")
    .replace(/https?:\/\/\S+/gi, "[URL redacted]")
    .replace(
      /(authorization|access[_-]?token|secret|password|signature|credential|x-amz-[a-z-]+|awsaccesskeyid)\s*[:=]\s*[^,\s&]+/gi,
      "$1=[redacted]",
    )
    .slice(0, 500);
}

function safeResponseMessage(body: string) {
  const parsed = parseSafeResponseBody(body);
  return parsed.requestId
    ? `${parsed.message} (request ID: ${parsed.requestId})`
    : parsed.message;
}

function getErrorResponse(cause: unknown): {
  status: number;
  readText: () => Promise<string>;
  contentType: "json" | "non-json" | "unknown";
  hasRuntimeId: boolean;
  hasPlatformRequestId: boolean;
} | null {
  if (!cause || typeof cause !== "object" || !("context" in cause)) return null;
  const context = cause.context;
  if (!context || typeof context !== "object" || !("status" in context) || typeof context.status !== "number") {
    return null;
  }
  const headers = "headers" in context ? context.headers : null;
  const getHeader = (name: string) => {
    try {
      if (!headers || typeof headers !== "object" || !("get" in headers) || typeof headers.get !== "function") {
        return null;
      }
      const value = headers.get(name);
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  };
  let readText: () => Promise<string>;
  try {
    if (!("clone" in context) || typeof context.clone !== "function") {
      throw new Error("Response cannot be cloned.");
    }
    const cloned = context.clone();
    if (!cloned || typeof cloned !== "object" || !("text" in cloned) || typeof cloned.text !== "function") {
      throw new Error("Response body is unavailable.");
    }
    readText = () => cloned.text();
  } catch {
    readText = async () => {
      throw new Error("Response body is unavailable.");
    };
  }
  const contentType = getHeader("content-type")?.toLowerCase() ?? "";
  return {
    status: context.status,
    readText,
    contentType: contentType.includes("json")
      ? "json"
      : contentType
        ? "non-json"
        : "unknown",
    hasRuntimeId: Boolean(getHeader("x-deno-execution-id")),
    hasPlatformRequestId: Boolean(
      getHeader("sb-request-id") ?? getHeader("x-request-id"),
    ),
  };
}

function sanitizedHostname(value: string) {
  try {
    return new URL(value).hostname || "[unknown]";
  } catch {
    return "[invalid-url]";
  }
}

function getPresignedExpiry(url: URL) {
  const timestamp = url.searchParams.get("X-Amz-Date");
  const expires = Number(url.searchParams.get("X-Amz-Expires"));
  const match = timestamp?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  if (!match || !Number.isSafeInteger(expires) || expires <= 0) {
    throw new Error("The signed Clip part URL has invalid expiry metadata.");
  }
  const [, year, month, day, hour, minute, second] = match;
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  ) + expires * 1_000;
}

function assertValidSignedPartUrl(
  value: string,
  input: { multipartUploadId: string; partNumber: number; expiresIn: number },
) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("The signed Clip part URL is invalid.");
  }
  const hostname = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    hostname === "media.metoyouvibes.com" ||
    !hostname.endsWith(R2_S3_HOST_SUFFIX)
  ) {
    throw new Error(`The signed Clip part URL has an unexpected R2 host (${hostname}).`);
  }
  if (
    url.searchParams.get("uploadId") !== input.multipartUploadId ||
    Number(url.searchParams.get("partNumber")) !== input.partNumber
  ) {
    throw new Error(`The signed Clip part URL does not match part ${input.partNumber}.`);
  }
  const credentialScope = url.searchParams.get("X-Amz-Credential")?.split("/");
  if (credentialScope?.[2] !== "auto") {
    throw new Error("The signed Clip part URL does not use the Cloudflare R2 signing region.");
  }
  if (url.searchParams.get("X-Amz-SignedHeaders") !== "host") {
    throw new Error("The signed Clip part URL does not match the headers sent by the native client.");
  }
  if (getPresignedExpiry(url) <= Date.now()) {
    throw new Error(`The signed Clip part URL expired before part ${input.partNumber} started.`);
  }
  if (Number(url.searchParams.get("X-Amz-Expires")) !== input.expiresIn) {
    throw new Error("The signed Clip part URL expiry does not match the backend response.");
  }
}

function xhrResponseText(request: XMLHttpRequest) {
  try {
    return request.responseText || "";
  } catch {
    return "";
  }
}

function describeHttpFailure(
  request: XMLHttpRequest,
  input: { hostname: string; partNumber: number; byteLength: number },
) {
  const status = request.status;
  const response = safeResponseMessage(xhrResponseText(request));
  const className = status === 403
    ? "signature, expiry, or authorization rejection"
    : status === 400
      ? "invalid multipart request"
      : status >= 500
        ? "R2/server failure"
        : "HTTP response failure";
  const responseDetail = response ? `, response=${JSON.stringify(response)}` : "";
  return new Error(
    `Clip part ${input.partNumber} PUT failed: HTTP ${status} (${className}); ` +
      `host=${input.hostname}; bytes=${input.byteLength}; ${PART_HEADER_DIAGNOSTIC}${responseDetail}`,
  );
}

function describeXhrEvent(
  event: "onerror" | "ontimeout" | "onabort",
  request: XMLHttpRequest,
  input: { hostname: string; partNumber: number; byteLength: number },
) {
  const response = safeResponseMessage(xhrResponseText(request));
  const responseDetail = response ? `, responseText=${JSON.stringify(response)}` : "";
  const timedOut = event === "ontimeout";
  const reason = event === "onerror"
    ? "native XHR network event (does not establish that the device is offline)"
    : timedOut
      ? "native XHR timeout"
      : "native XHR aborted unexpectedly";
  return new Error(
    `Clip part ${input.partNumber} PUT failed: ${reason}; host=${input.hostname}; ` +
      `status=${request.status}; readyState=${request.readyState}; ` +
      `statusText=${JSON.stringify(request.statusText ?? "")}${responseDetail}; ` +
      `timeout=${timedOut}; timeoutMs=${request.timeout}; bytes=${input.byteLength}; ` +
      PART_HEADER_DIAGNOSTIC,
  );
}

async function mediaStorageError(
  action: string,
  cause: unknown,
  sensitiveValues: readonly string[],
): Promise<Error> {
  const response = getErrorResponse(cause);
  const operation = action === "complete-clip-multipart"
    ? "Clip completion"
    : action === "finalize-upload"
      ? "Clip object verification"
      : action === "abort-clip-multipart"
        ? "Clip cancellation"
        : action === "create-clip-multipart"
          ? "Clip multipart creation"
          : action === "sign-clip-multipart-part"
            ? "Clip part signing"
            : `Clip media-storage operation ${action}`;
  const stage = action === "complete-clip-multipart"
    ? "completion request"
    : action === "finalize-upload"
      ? "object verification request"
      : action;
  if (!response) {
    const errorType = cause instanceof Error ? cause.name : "UnknownError";
    return new Error(
      `${operation} failed — HTTP unavailable; action=${action}; stage=${stage}; ` +
        `body=unavailable; request ID=unavailable; runtime ID=unavailable; ` +
        `platform request ID=unavailable; response source=unattributed; error type=${errorType}`,
      { cause },
    );
  }
  let body = "";
  let bodyAvailability: "available" | "empty" | "unreadable" = "unreadable";
  try {
    body = await response.readText();
    bodyAvailability = body ? "available" : "empty";
  } catch {
    bodyAvailability = "unreadable";
  }
  const parsed = parseSafeResponseBody(body, sensitiveValues);
  const responseSource = parsed.requestId
    ? "edge-function-handler"
    : response.hasRuntimeId
      ? "edge-runtime-response"
      : response.contentType === "json"
        ? "json-response-without-handler-ID"
        : "unattributed";
  const detail = parsed.message ? `; detail=${parsed.message}` : "";
  const requestId = parsed.requestId ?? "missing";
  const formattedError = new Error(
    `${operation} failed — HTTP ${response.status}; action=${action}; stage=${stage}; ` +
      `body=${bodyAvailability}; request ID=${requestId}; ` +
      `runtime ID=${response.hasRuntimeId ? "present" : "missing"}; ` +
      `platform request ID=${response.hasPlatformRequestId ? "present" : "missing"}; ` +
      `content type=${response.contentType}; response source=${responseSource}${detail}`,
    { cause },
  );
  if (action === "finalize-upload" && response.status === 404) {
    formattedError.name = "MediaStorageObjectNotFoundError";
  }
  return formattedError;
}

type MultipartSession = {
  objectKey: string;
  multipartUploadId: string;
  sessionToken: string;
  partSizeBytes: number;
  partCount: number;
  contentType: string;
  sizeBytes: number;
  durationMs: number;
};

async function requireSession() {
  const { data, error } = await nativeSupabase.auth.getSession();
  if (error) throw error;
  if (!data.session) throw new Error("Sign in again before uploading a Clip.");
  return data.session.user.id;
}

async function invokeMediaStorage(body: Record<string, unknown>) {
  await requireSession();
  const action = typeof body.action === "string" ? body.action : "unknown";
  let result: Awaited<ReturnType<typeof nativeSupabase.functions.invoke>>;
  try {
    result = await nativeSupabase.functions.invoke("media-storage", { body });
  } catch (cause) {
    throw await mediaStorageError(action, cause, getPrivateRequestValues(body));
  }
  const { data, error } = result;
  if (error) throw await mediaStorageError(action, error, getPrivateRequestValues(body));
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("The media-storage function returned an invalid response.");
  }
  return data as Record<string, unknown>;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === "string");
}

function getPrivateRequestValues(body: Record<string, unknown>) {
  return ["uploadKey", "uploadId", "objectKey", "multipartUploadId", "sessionToken", "reference"]
    .map((key) => body[key])
    .filter((value): value is string => typeof value === "string" && value.length > 0);
}

export async function createClipMultipart(input: {
  contentType: string;
  sizeBytes: number;
  durationMs: number;
}) {
  if (
    !Number.isSafeInteger(input.sizeBytes) ||
    input.sizeBytes <= 0 ||
    input.sizeBytes > MAX_CLIP_VIDEO_BYTES
  ) {
    throw new Error("This video exceeds the maximum multipart upload size.");
  }
  const data = await invokeMediaStorage({
    action: "create-clip-multipart",
    category: "clip-video",
    ...input,
  });
  if (
    typeof data.objectKey !== "string" ||
    typeof data.multipartUploadId !== "string" ||
    typeof data.sessionToken !== "string" ||
    !/^.{1,200}\.[A-Za-z0-9_-]{20,}$/.test(data.sessionToken) ||
    data.partSizeBytes !== CLIP_MULTIPART_PART_BYTES ||
    typeof data.partCount !== "number" ||
    data.contentType !== input.contentType ||
    data.sizeBytes !== input.sizeBytes ||
    data.durationMs !== input.durationMs
  ) {
    throw new Error("The media-storage function returned an invalid multipart session.");
  }
  return {
    objectKey: data.objectKey,
    multipartUploadId: data.multipartUploadId,
    sessionToken: data.sessionToken,
    partSizeBytes: data.partSizeBytes,
    partCount: data.partCount,
    contentType: data.contentType,
    sizeBytes: data.sizeBytes,
    durationMs: data.durationMs,
  };
}

export type ClipUploadPolicy = {
  maxUploadBytes: number;
  directUploadMaxBytes: number;
  multipartEnabled: boolean;
};

export async function getClipUploadPolicy(): Promise<ClipUploadPolicy> {
  const data = await invokeMediaStorage({ action: "get-clip-upload-policy" });
  if (
    !Number.isSafeInteger(data.maxUploadBytes) ||
    (data.maxUploadBytes as number) <= 0 ||
    !Number.isSafeInteger(data.directUploadMaxBytes) ||
    (data.directUploadMaxBytes as number) <= 0 ||
    (data.directUploadMaxBytes as number) > (data.maxUploadBytes as number) ||
    typeof data.multipartEnabled !== "boolean"
  ) {
    throw new Error("The media-storage function returned an invalid Clip upload policy.");
  }
  return {
    maxUploadBytes: data.maxUploadBytes as number,
    directUploadMaxBytes: data.directUploadMaxBytes as number,
    multipartEnabled: data.multipartEnabled,
  };
}

export async function createClipUpload(input: {
  contentType: string;
  sizeBytes: number;
  durationMs: number;
  uploadKey?: string;
}) {
  const data = await invokeMediaStorage({
    action: "create-clip-upload",
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    durationMs: input.durationMs,
    ...(input.uploadKey ? { uploadKey: input.uploadKey } : {}),
  });
  const requiredHeaders = data.requiredHeaders;
  if (
    typeof data.uploadId !== "string" ||
    typeof data.uploadUrl !== "string" ||
    data.method !== "PUT" ||
    data.contentType !== input.contentType ||
    data.sizeBytes !== input.sizeBytes ||
    typeof data.expiresIn !== "number" ||
    data.expiresIn <= 0 ||
    !isStringRecord(requiredHeaders) ||
    requiredHeaders["Content-Type"] !== input.contentType ||
    requiredHeaders["If-None-Match"] !== "*"
  ) {
    throw new Error("The media-storage function returned an invalid Clip upload request.");
  }
  let uploadUrl: URL;
  try {
    uploadUrl = new URL(data.uploadUrl);
  } catch {
    throw new Error("The media-storage function returned an invalid Clip upload URL.");
  }
  if (uploadUrl.protocol !== "https:") {
    throw new Error("The media-storage function returned an invalid Clip upload URL.");
  }
  return {
    uploadId: data.uploadId,
    uploadUrl: data.uploadUrl,
    requiredHeaders,
  };
}

export async function uploadClipDirect(input: {
  uri: string;
  uploadUrl: string;
  requiredHeaders: Record<string, string>;
  contentType: string;
  sizeBytes: number;
  signal: AbortSignal;
  onProgress: (sent: number) => void;
}) {
  const file = new File(input.uri);
  const task = file.createUploadTask(input.uploadUrl, {
    httpMethod: "PUT",
    uploadType: UploadType.BINARY_CONTENT,
    headers: {
      ...input.requiredHeaders,
      "Content-Type": input.contentType,
      "Content-Length": String(input.sizeBytes),
    },
    signal: input.signal,
    onProgress: ({ bytesSent }) => input.onProgress(bytesSent),
  });
  const result = await task.uploadAsync();
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`Clip direct PUT failed (HTTP ${result.status}).`);
  }
}

export async function finalizeClipUpload(input: {
  uploadId: string;
  contentType: string;
  sizeBytes: number;
  durationMs: number;
}) {
  const data = await invokeMediaStorage({
    action: "finalize-upload",
    uploadId: input.uploadId,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    durationMs: input.durationMs,
  });
  if (
    typeof data.reference !== "string" ||
    data.publicUrl !== data.reference
  ) {
    throw new Error("The Clip upload could not be finalized.");
  }
  return data.reference;
}

export async function signClipMultipartPart(input: {
  objectKey: string;
  multipartUploadId: string;
  sessionToken: string;
  partNumber: number;
  contentType: string;
  sizeBytes: number;
  durationMs: number;
}) {
  const data = await invokeMediaStorage({
    action: "sign-clip-multipart-part",
    uploadKey: input.objectKey,
    multipartUploadId: input.multipartUploadId,
    sessionToken: input.sessionToken,
    partNumber: input.partNumber,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    durationMs: input.durationMs,
  });
  if (
    typeof data.uploadUrl !== "string" ||
    data.method !== "PUT" ||
    data.partNumber !== input.partNumber ||
    typeof data.expiresIn !== "number" ||
    data.expiresIn <= 0
  ) {
    throw new Error("The media-storage function returned an invalid multipart part URL.");
  }
  assertValidSignedPartUrl(data.uploadUrl, {
    multipartUploadId: input.multipartUploadId,
    partNumber: input.partNumber,
    expiresIn: data.expiresIn,
  });
  return data.uploadUrl;
}

export async function uploadClipPart(input: {
  uri: string;
  offset: number;
  length: number;
  totalSizeBytes: number;
  partNumber: number;
  multipartUploadId: string;
  uploadUrl: string;
  signal: AbortSignal;
  onProgress: (sent: number) => void;
}) {
  if (input.signal.aborted) {
    throw new DOMException("Clip upload was canceled.", "AbortError");
  }
  const hostname = sanitizedHostname(input.uploadUrl);
  let url: URL;
  try {
    url = new URL(input.uploadUrl);
    assertValidSignedPartUrl(input.uploadUrl, {
      multipartUploadId: input.multipartUploadId,
      partNumber: input.partNumber,
      expiresIn: Number(url.searchParams.get("X-Amz-Expires")),
    });
  } catch (cause) {
    throw new Error(
      `Clip part ${input.partNumber} URL validation failed (host=${hostname}): ` +
        `${cause instanceof Error ? cause.message : "invalid signed URL"}`,
      { cause },
    );
  }

  const file = new File(input.uri);
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const handle = file.open(FileMode.ReadOnly);
    try {
      const fileSize = handle.size;
      const partCount = Math.ceil(input.totalSizeBytes / CLIP_MULTIPART_PART_BYTES);
      const expectedOffset = (input.partNumber - 1) * CLIP_MULTIPART_PART_BYTES;
      const expectedLength = Math.min(
        CLIP_MULTIPART_PART_BYTES,
        input.totalSizeBytes - expectedOffset,
      );
      if (
        fileSize === null ||
        fileSize !== input.totalSizeBytes ||
        !Number.isSafeInteger(input.totalSizeBytes) ||
        input.totalSizeBytes <= 0 ||
        !Number.isSafeInteger(input.partNumber) ||
        input.partNumber < 1 ||
        input.partNumber > partCount ||
        input.offset !== expectedOffset ||
        input.length !== expectedLength ||
        !Number.isSafeInteger(input.offset) ||
        !Number.isSafeInteger(input.length) ||
        input.offset < 0 ||
        input.length <= 0 ||
        input.offset + input.length > fileSize
      ) {
        throw new Error("The requested byte range does not match the expected multipart part length.");
      }
      handle.offset = input.offset;
      bytes = await handle.readBytes(input.length);
    } finally {
      handle.close();
    }
    if (bytes.byteLength !== input.length) {
      throw new Error("The local file read returned an incomplete byte range.");
    }
  } catch (cause) {
    throw new Error(
      `Could not read Clip part ${input.partNumber} (${input.length} bytes): ` +
        `${cause instanceof Error ? cause.message : "local file read failed"}`,
      { cause },
    );
  }
  if (input.signal.aborted) {
    throw new DOMException("Clip upload was canceled.", "AbortError");
  }

  await new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    let settled = false;
    const diagnostics = {
      hostname,
      partNumber: input.partNumber,
      byteLength: bytes.byteLength,
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener("abort", cancel);
      if (error) reject(error);
      else resolve();
    };
    const cancel = () => {
      request.abort();
      finish(new DOMException("Clip part upload was canceled.", "AbortError"));
    };
    try {
      request.open("PUT", input.uploadUrl);
      request.timeout = CLIP_PART_REQUEST_TIMEOUT_MS;
      request.upload.onprogress = (event) => {
        if (event.lengthComputable) input.onProgress(event.loaded);
      };
      request.onload = () => {
        if (request.status < 200 || request.status >= 300) {
          finish(describeHttpFailure(request, diagnostics));
          return;
        }
        const etag = request.getResponseHeader("ETag")?.trim();
        if (!etag || etag.length > 512 || /[\r\n]/.test(etag)) {
          finish(new Error(
            `Clip part ${input.partNumber} was accepted (HTTP ${request.status}) but ` +
              `the response had a missing or invalid ETag; host=${hostname}; bytes=${bytes.byteLength}.`,
          ));
          return;
        }
        finish();
      };
      request.onerror = () => finish(describeXhrEvent("onerror", request, diagnostics));
      request.ontimeout = () => finish(describeXhrEvent("ontimeout", request, diagnostics));
      request.onabort = () => finish(
        input.signal.aborted
          ? new DOMException("Clip part upload was canceled.", "AbortError")
          : describeXhrEvent("onabort", request, diagnostics),
      );
      input.signal.addEventListener("abort", cancel, { once: true });
      if (input.signal.aborted) {
        cancel();
        return;
      }
      request.setRequestHeader("Content-Type", "application/octet-stream");
      request.send(bytes);
    } catch (cause) {
      finish(cause instanceof Error ? cause : new Error("Clip part upload failed."));
    }
  });
}

export async function completeClipMultipart(input: {
  objectKey: string;
  multipartUploadId: string;
  sessionToken: string;
  contentType: string;
  sizeBytes: number;
  durationMs: number;
}) {
  const completed = await invokeMediaStorage({
    action: "complete-clip-multipart",
    uploadKey: input.objectKey,
    multipartUploadId: input.multipartUploadId,
    sessionToken: input.sessionToken,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    durationMs: input.durationMs,
  });
  if (completed.completed !== true) {
    throw new Error("R2 did not confirm the Clip multipart upload.");
  }

  const finalized = await invokeMediaStorage({
    action: "finalize-upload",
    uploadId: input.objectKey,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    durationMs: input.durationMs,
  });
  if (
    typeof finalized.reference !== "string" ||
    finalized.publicUrl !== finalized.reference
  ) {
    throw new Error("The Clip upload could not be finalized.");
  }
  return finalized.reference;
}

export async function abortClipMultipart(input: {
  objectKey: string;
  multipartUploadId: string;
  sessionToken: string;
  contentType: string;
  sizeBytes: number;
  durationMs: number;
}) {
  const data = await invokeMediaStorage({
    action: "abort-clip-multipart",
    uploadKey: input.objectKey,
    multipartUploadId: input.multipartUploadId,
    sessionToken: input.sessionToken,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    durationMs: input.durationMs,
  });
  if (data.aborted !== true) {
    throw new Error("R2 did not confirm cancellation of the Clip upload.");
  }
}
