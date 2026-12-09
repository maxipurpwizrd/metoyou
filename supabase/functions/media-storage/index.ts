import { createClient, type SupabaseClient, type User } from "npm:@supabase/supabase-js@2.117.3";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  type HeadObjectCommandOutput,
  type CompletedPart,
  UploadPartCommand,
} from "npm:@aws-sdk/client-s3@3.750.0";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner@3.750.0";
import {
  createPrivateMediaReference,
  parseMediaReference,
  resolvePublicMediaUrl,
} from "../../../src/lib/mediaReference.ts";
import {
  assertConversationMembership,
  assertClipMultipartIsEnabled,
  assertClipUploadSizeAllowed,
  assertMessageMediaAccess,
  assertOwnedMediaObject,
  assertSupportAttachmentAccess,
  assertSupportTicketOwnership,
  CLIP_MULTIPART_PART_BYTES,
  createClipMultipartSessionToken,
  createMediaObjectKey,
  expectedClipMultipartPartCount,
  getMediaCategory,
  isPrivateMediaCategory,
  MEDIA_CATEGORIES,
  MEDIA_URL_TTL_SECONDS,
  MediaPolicyError,
  normalizeAndValidateUpload,
  parseMediaObjectKey,
  rejectArbitraryTargetFields,
  resolveClipUploadSettings,
  validateFinalizedUpload,
  validateClipMultipartParts,
  verifyClipMultipartSessionToken,
} from "./policy.ts";
import { completeMultipartWithRecovery } from "./multipartCompletion.ts";
import { logR2Operation } from "./r2OperationDiagnostics.ts";
import {
  executeR2HeadProbe,
  isR2HeadProbeEnabled,
  parseR2HeadProbeInput,
  selectR2HeadProbeTransportOptions,
} from "./r2HeadProbe.ts";
import { createSignedPutUrl } from "./uploadSigning.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const loggedCompletionErrors = new WeakSet<object>();

type AuthenticatedMediaUser = {
  user: User;
  client: SupabaseClient;
};

function jsonResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function logMultipartCompletionActionEntry(requestId: string) {
  console.info(JSON.stringify({
    event: "media-storage.multipart-completion-entered",
    action: "complete-clip-multipart",
    stage: "action-entry",
    requestId,
    timestamp: new Date().toISOString(),
  }));
}

function configuration(name: string) {
  const value = Deno.env.get(name);
  if (!value) throw new MediaPolicyError(`${name} is not configured.`, 503);
  return value;
}

async function authenticateUser(request: Request): Promise<AuthenticatedMediaUser> {
  const token = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) throw new MediaPolicyError("Authentication required.", 401);

  const supabaseUrl = configuration("SUPABASE_URL");
  const anonKey = configuration("SUPABASE_ANON_KEY");
  const client = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) throw new MediaPolicyError("Authentication required.", 401);
  return { user: data.user, client };
}

function createR2ClientConfiguration() {
  const endpoint = configuration("R2_S3_ENDPOINT");
  const endpointUrl = new URL(endpoint);
  if (endpointUrl.protocol !== "https:" || endpointUrl.username || endpointUrl.password) {
    throw new MediaPolicyError("R2_S3_ENDPOINT must be a valid HTTPS endpoint.", 503);
  }
  return {
    endpoint: endpointUrl.toString(),
    region: configuration("R2_REGION"),
    forcePathStyle: true,
    credentials: {
      accessKeyId: configuration("R2_ACCESS_KEY_ID"),
      secretAccessKey: configuration("R2_SECRET_ACCESS_KEY"),
    },
  };
}

function createR2Client() {
  return new S3Client(createR2ClientConfiguration());
}

async function createFetchR2HeadProbeClient() {
  const { FetchHttpHandler, streamCollector } = await import(
    "npm:@smithy/fetch-http-handler@5.8.1"
  );
  const transportOptions = selectR2HeadProbeTransportOptions(
    "fetch",
    new FetchHttpHandler(),
    streamCollector,
  );
  return new S3Client({
    ...createR2ClientConfiguration(),
    ...transportOptions,
  });
}

function getBucket(access: "public" | "private") {
  return configuration(access === "public" ? "R2_PUBLIC_BUCKET" : "R2_PRIVATE_BUCKET");
}

function getClipUploadSettings() {
  return resolveClipUploadSettings(
    Deno.env.get("CLIP_MAX_UPLOAD_BYTES"),
    Deno.env.get("CLIP_MULTIPART_ENABLED"),
  );
}

function assertClipMultipartEnabled() {
  assertClipMultipartIsEnabled(Deno.env.get("CLIP_MULTIPART_ENABLED") === "true");
}

function getClipUploadPolicy() {
  return getClipUploadSettings();
}

async function createClipUpload(
  userId: string,
  body: Record<string, unknown>,
) {
  const { contentType, sizeBytes } = normalizeAndValidateUpload(
    "clip-video",
    body.contentType,
    body.sizeBytes,
    body.durationMs,
  );
  const settings = getClipUploadSettings();
  assertClipUploadSizeAllowed(sizeBytes, settings.directUploadMaxBytes);

  const object = typeof body.uploadKey === "string"
    ? getOwnedClipKey(userId, body.uploadKey)
    : null;
  const objectKey = object?.objectKey ?? createMediaObjectKey({
    userId,
    category: "clip-video",
    contentType,
  });
  getPublicBaseUrl();
  const bucket = getBucket("public");
  const s3 = createR2Client();
  const signedUpload = await createSignedPutUrl({
    client: s3,
    bucket,
    key: objectKey,
    contentType,
    contentLength: sizeBytes,
    cacheControl: "public, max-age=31536000, immutable",
    expiresIn: MEDIA_URL_TTL_SECONDS,
  });

  return {
    uploadId: objectKey,
    uploadUrl: signedUpload.uploadUrl,
    method: "PUT",
    contentType,
    requiredHeaders: signedUpload.requiredHeaders,
    expiresIn: MEDIA_URL_TTL_SECONDS,
    sizeBytes,
  };
}

async function runR2HeadProbe(userId: string, body: Record<string, unknown>) {
  if (!isR2HeadProbeEnabled(Deno.env.get("R2_HEAD_PROBE_ENABLED"))) {
    throw new MediaPolicyError("The R2 HEAD probe is disabled.", 403);
  }

  let probe;
  try {
    probe = parseR2HeadProbeInput(body, userId);
  } catch {
    throw new MediaPolicyError("Invalid R2 HEAD probe request.");
  }

  const bucket = getBucket("public");
  const client = probe.transport === "node"
    ? createR2Client()
    : await createFetchR2HeadProbeClient();
  const command = new HeadObjectCommand({
    Bucket: bucket,
    Key: probe.objectKey,
  });
  const diagnosticId = crypto.randomUUID();
  try {
    return await executeR2HeadProbe({
      diagnosticId,
      transport: probe.transport,
      probeId: probe.probeId,
      objectKey: probe.objectKey,
      bucket,
      send: () => client.send(command),
    });
  } finally {
    client.destroy();
  }
}

function getClipSessionSecret() {
  return configuration("R2_SECRET_ACCESS_KEY");
}

function getPublicBaseUrl() {
  const value = configuration("R2_PUBLIC_BASE_URL");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MediaPolicyError("R2_PUBLIC_BASE_URL must be a valid HTTPS URL.", 503);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new MediaPolicyError("R2_PUBLIC_BASE_URL must be a valid HTTPS URL.", 503);
  }
  const s3Endpoint = Deno.env.get("R2_S3_ENDPOINT");
  if (s3Endpoint && url.origin === new URL(s3Endpoint).origin) {
    throw new MediaPolicyError(
      "R2_PUBLIC_BASE_URL must be the configured public media domain, not the S3 API endpoint.",
      503,
    );
  }
  return url.toString().replace(/\/+$/, "");
}

async function isConversationMember(
  client: SupabaseClient,
  userId: string,
  conversationId: string,
) {
  const { data, error } = await client
    .from("conversations")
    .select("id")
    .eq("id", conversationId)
    .or(`user_1.eq.${userId},user_2.eq.${userId}`)
    .maybeSingle();
  if (error) throw new MediaPolicyError("Could not verify conversation access.", 503);
  return Boolean(data);
}

async function ownsSupportTicket(
  client: SupabaseClient,
  userId: string,
  ticketId: string,
) {
  const { data, error } = await client
    .from("support_tickets")
    .select("id")
    .eq("id", ticketId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new MediaPolicyError("Could not verify support ticket access.", 503);
  return Boolean(data);
}

async function supportAttachmentExists(
  client: SupabaseClient,
  ticketId: string,
  userId: string,
  objectKey: string,
) {
  const { data: byKey, error: keyError } = await client
    .from("support_attachments")
    .select("id")
    .eq("ticket_id", ticketId)
    .eq("user_id", userId)
    .eq("storage_path", objectKey)
    .maybeSingle();
  if (keyError) throw new MediaPolicyError("Could not verify support attachment access.", 503);
  if (byKey) return true;

  const { data: byReference, error: referenceError } = await client
    .from("support_attachments")
    .select("id")
    .eq("ticket_id", ticketId)
    .eq("user_id", userId)
    .eq("storage_path", `r2-private://v1/${objectKey}`)
    .maybeSingle();
  if (referenceError) {
    throw new MediaPolicyError("Could not verify support attachment access.", 503);
  }
  return Boolean(byReference);
}

function privateReferenceForKey(objectKey: string) {
  const parsed = parseMediaObjectKey(objectKey);
  if (parsed.access !== "private" || !isPrivateMediaCategory(parsed.category)) {
    throw new MediaPolicyError("A private media object is required.");
  }
  return createPrivateMediaReference(parsed.category, objectKey);
}

function messageContainsReference(
  row: Record<string, unknown>,
  reference: string,
  objectKey: string,
) {
  const candidates = [
    row.image_url,
    row.video_url,
    row.audio_url,
    (row.metadata as Record<string, unknown> | null)?.attachment_url,
  ];
  return candidates.some((candidate) => {
    if (typeof candidate !== "string") return false;
    if (candidate === reference) return true;
    const parsed = parseMediaReference(candidate);
    return parsed.kind === "r2-private" && parsed.objectKey === objectKey;
  });
}

async function resolvePrivateMedia(
  client: SupabaseClient,
  userId: string,
  reference: string,
  resourceId: unknown,
) {
  if (typeof resourceId !== "string") {
    throw new MediaPolicyError("A valid message or ticket resourceId is required.");
  }
  const parsedReference = parseMediaReference(reference);
  if (
    parsedReference.kind !== "r2-private" ||
    !parsedReference.category ||
    !parsedReference.objectKey
  ) {
    throw new MediaPolicyError("Invalid private media reference.");
  }
  const object = parseMediaObjectKey(parsedReference.objectKey);
  if (object.category !== parsedReference.category) {
    throw new MediaPolicyError("Private media category does not match its object key.");
  }

  if (object.category === "message-attachment") {
    await assertMessageMediaAccess({
      userId,
      messageId: resourceId,
      conversationId: object.resourceId!,
      objectKey: object.objectKey,
      senderId: object.ownerId,
      isConversationMember: (currentUserId, conversationId) =>
        isConversationMember(client, currentUserId, conversationId),
      referenceMatchesMessage: async (messageId, objectKey) => {
        const { data, error } = await client
          .from("messages")
          .select("id, sender_id, image_url, video_url, audio_url, metadata")
          .eq("id", messageId)
          .eq("conversation_id", object.resourceId!)
          .maybeSingle();
        if (error) throw new MediaPolicyError("Could not verify message attachment access.", 503);
        return Boolean(data && data.sender_id === object.ownerId &&
          messageContainsReference(data, reference, objectKey));
      },
    });
  } else {
    if (resourceId !== object.resourceId) {
      throw new MediaPolicyError("Support ticket does not match the private reference.", 403);
    }
    await assertSupportAttachmentAccess({
      userId,
      ticketId: resourceId,
      objectKey: object.objectKey,
      ownsTicket: (currentUserId, ticketId) =>
        ownsSupportTicket(client, currentUserId, ticketId),
      attachmentExists: (ticketId, currentUserId, objectKey) =>
        supportAttachmentExists(client, ticketId, currentUserId, objectKey),
    });
  }

  return object;
}

async function createUpload(
  client: SupabaseClient,
  userId: string,
  body: Record<string, unknown>,
) {
  const category = getMediaCategory(body.category);
  if (category === "clip-video") {
    throw new MediaPolicyError("Clip videos must use the multipart upload operations.");
  }
  const policy = MEDIA_CATEGORIES[category];
  const { contentType, sizeBytes } = normalizeAndValidateUpload(
    category,
    body.contentType,
    body.sizeBytes,
    body.durationMs,
  );

  let resourceId: string | undefined;
  if (category === "message-attachment") {
    if (body.ticketId !== undefined) {
      throw new MediaPolicyError("A conversation attachment cannot include a ticketId.");
    }
    if (typeof body.conversationId !== "string") {
      throw new MediaPolicyError("A valid conversationId is required.");
    }
    resourceId = body.conversationId;
    await assertConversationMembership(
      userId,
      resourceId,
      (currentUserId, conversationId) =>
        isConversationMember(client, currentUserId, conversationId),
    );
  } else if (category === "support-attachment") {
    if (body.conversationId !== undefined) {
      throw new MediaPolicyError("A support attachment cannot include a conversationId.");
    }
    if (typeof body.ticketId !== "string") {
      throw new MediaPolicyError("A valid ticketId is required.");
    }
    resourceId = body.ticketId;
    await assertSupportTicketOwnership(
      userId,
      resourceId,
      (currentUserId, ticketId) =>
        ownsSupportTicket(client, currentUserId, ticketId),
    );
  } else if (body.conversationId !== undefined || body.ticketId !== undefined) {
    throw new MediaPolicyError("This media category does not accept resource IDs.");
  }

  const objectKey = createMediaObjectKey({
    userId,
    category,
    contentType,
    resourceId,
  });
  if (policy.access === "public") getPublicBaseUrl();
  const bucket = getBucket(policy.access);
  const s3 = createR2Client();
  const signedUpload = await createSignedPutUrl({
    client: s3,
    bucket,
    key: objectKey,
    contentType,
    contentLength: sizeBytes,
    cacheControl: policy.access === "public"
      ? "public, max-age=31536000, immutable"
      : "private, no-store",
    expiresIn: MEDIA_URL_TTL_SECONDS,
  });

  return {
    uploadId: objectKey,
    uploadUrl: signedUpload.uploadUrl,
    method: "PUT",
    contentType,
    requiredHeaders: signedUpload.requiredHeaders,
    expiresIn: MEDIA_URL_TTL_SECONDS,
    sizeBytes,
  };
}

function getOwnedClipKey(userId: string, value: unknown) {
  if (typeof value !== "string") {
    throw new MediaPolicyError("A valid Clip upload key is required.");
  }
  return assertOwnedMediaObject(value, userId, "clip-video");
}

function getMultipartUploadId(value: unknown) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1024
  ) {
    throw new MediaPolicyError("A valid multipart upload ID is required.");
  }
  return value;
}

async function createClipMultipart(
  userId: string,
  body: Record<string, unknown>,
) {
  assertClipMultipartEnabled();
  if (body.category !== "clip-video") {
    throw new MediaPolicyError("Clip multipart uploads require the clip-video category.");
  }
  const { contentType, sizeBytes } = normalizeAndValidateUpload(
    "clip-video",
    body.contentType,
    body.sizeBytes,
    body.durationMs,
  );
  assertClipUploadSizeAllowed(sizeBytes, getClipUploadSettings().maxUploadBytes);
  const objectKey = createMediaObjectKey({
    userId,
    category: "clip-video",
    contentType,
  });
  const s3 = createR2Client();
  const result = await s3.send(new CreateMultipartUploadCommand({
    Bucket: getBucket("public"),
    Key: objectKey,
    ContentType: contentType,
    CacheControl: "public, max-age=31536000, immutable",
    Metadata: {
      "clip-size": String(sizeBytes),
      "clip-duration-ms": String(body.durationMs),
    },
  }));
  if (!result.UploadId) {
    throw new MediaPolicyError("R2 did not create the Clip multipart upload.", 503);
  }
  const sessionToken = await createClipMultipartSessionToken({
    secret: getClipSessionSecret(),
    userId,
    objectKey,
    multipartUploadId: result.UploadId,
    contentType,
    sizeBytes,
    durationMs: body.durationMs as number,
  });
  return {
    objectKey,
    multipartUploadId: result.UploadId,
    sessionToken,
    partSizeBytes: CLIP_MULTIPART_PART_BYTES,
    partCount: expectedClipMultipartPartCount(sizeBytes),
    contentType,
    sizeBytes,
    durationMs: body.durationMs,
  };
}

async function signClipMultipartPart(
  userId: string,
  body: Record<string, unknown>,
) {
  assertClipMultipartEnabled();
  const object = getOwnedClipKey(userId, body.uploadKey);
  const multipartUploadId = getMultipartUploadId(body.multipartUploadId);
  const { contentType, sizeBytes } = normalizeAndValidateUpload(
    "clip-video",
    body.contentType,
    body.sizeBytes,
    body.durationMs,
  );
  assertClipUploadSizeAllowed(sizeBytes, getClipUploadSettings().maxUploadBytes);
  await verifyClipMultipartSessionToken({
    secret: getClipSessionSecret(),
    token: body.sessionToken,
    userId,
    objectKey: object.objectKey,
    multipartUploadId,
    contentType,
    sizeBytes,
    durationMs: body.durationMs as number,
  });
  const partNumber = body.partNumber;
  const partCount = expectedClipMultipartPartCount(sizeBytes);
  if (
    typeof partNumber !== "number" ||
    !Number.isSafeInteger(partNumber) ||
    partNumber < 1 ||
    partNumber > partCount
  ) {
    throw new MediaPolicyError("The Clip multipart part number is invalid.");
  }
  const s3 = createR2Client();
  await listClipMultipartParts(
    s3,
    getBucket("public"),
    object.objectKey,
    multipartUploadId,
  );
  const uploadUrl = await getSignedUrl(
    s3,
    new UploadPartCommand({
      Bucket: getBucket("public"),
      Key: object.objectKey,
      UploadId: multipartUploadId,
      PartNumber: partNumber,
    }),
    { expiresIn: MEDIA_URL_TTL_SECONDS },
  );
  return { uploadUrl, method: "PUT", partNumber, expiresIn: MEDIA_URL_TTL_SECONDS };
}

async function listClipMultipartParts(
  s3: S3Client,
  bucket: string,
  key: string,
  uploadId: string,
  diagnostics?: {
    requestId: string;
    sessionCorrelationId: string;
    sensitiveValues: readonly string[];
    stage: () => string;
  },
) {
  const parts: Array<{ PartNumber?: number; Size?: number; ETag?: string }> = [];
  let marker: string | undefined;
  do {
    const command = new ListPartsCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      PartNumberMarker: marker,
      MaxParts: 1_000,
    });
    const page = diagnostics
      ? await logR2Operation({
        action: "complete-clip-multipart",
        stage: diagnostics.stage(),
        requestId: diagnostics.requestId,
        sessionCorrelationId: diagnostics.sessionCorrelationId,
        operation: "ListParts",
        send: () => s3.send(command),
        sanitizeMessage: (message) =>
          sanitizeCompletionErrorMessage(message, diagnostics.sensitiveValues),
      })
      : await s3.send(command);
    parts.push(...(page.Parts ?? []));
    if (!page.IsTruncated) return parts;
    if (page.NextPartNumberMarker === undefined) {
      throw new MediaPolicyError("R2 returned an incomplete multipart part listing.", 503);
    }
    marker = page.NextPartNumberMarker;
  } while (true);
}

async function completeClipMultipart(
  userId: string,
  body: Record<string, unknown>,
  requestId: string,
) {
  assertClipMultipartEnabled();
  const object = getOwnedClipKey(userId, body.uploadKey);
  const multipartUploadId = getMultipartUploadId(body.multipartUploadId);
  const { contentType, sizeBytes } = normalizeAndValidateUpload(
    "clip-video",
    body.contentType,
    body.sizeBytes,
    body.durationMs,
  );
  assertClipUploadSizeAllowed(sizeBytes, getClipUploadSettings().maxUploadBytes);
  await verifyClipMultipartSessionToken({
    secret: getClipSessionSecret(),
    token: body.sessionToken,
    userId,
    objectKey: object.objectKey,
    multipartUploadId,
    contentType,
    sizeBytes,
    durationMs: body.durationMs as number,
  });
  const s3 = createR2Client();
  const bucket = getBucket("public");
  const sessionCorrelationId = await opaqueSessionCorrelationId(multipartUploadId);
  let stage = "completion-initialization";
  let completionRequestSent = false;
  let completionReturned = false;
  let headFoundObject = false;
  let loggedFailure = false;
  const sensitiveValues = [
    object.objectKey,
    multipartUploadId,
    typeof body.sessionToken === "string" ? body.sessionToken : "",
  ];
  const operationDiagnostics = {
    requestId,
    sessionCorrelationId,
    sensitiveValues,
    stage: () => stage,
  };
  const logFailure = (error: unknown, attempt: number, willRetry: boolean) => {
    loggedFailure = true;
    if (error && typeof error === "object") loggedCompletionErrors.add(error);
    const details = r2ErrorDetails(error);
    console.error(JSON.stringify({
      event: "media-storage.multipart-completion-failure",
      operation: "complete-clip-multipart",
      requestId,
      sessionCorrelationId,
      attempt,
      stage,
      errorName: details.name,
      errorCode: details.code
        ? sanitizeCompletionErrorMessage(details.code, sensitiveValues)
        : null,
      httpStatus: details.httpStatus,
      message: sanitizeCompletionErrorMessage(details.message, sensitiveValues),
      completionRequestSent,
      completionReturned,
      headFoundObject,
      willRetry,
    }));
  };

  try {
    const result = await completeMultipartWithRecovery({
      readObject: async (phase) => {
        stage = phase === "preflight"
          ? "head-before-completion"
          : phase === "verification"
            ? "head-after-completion"
            : "head-after-ambiguous-completion";
        const head = await readClipObject(
          s3,
          bucket,
          object.objectKey,
          operationDiagnostics,
        );
        if (head) headFoundObject = true;
        return head;
      },
      validateObject: (head) => {
        if (
          head.ContentLength !== sizeBytes ||
          head.ContentType !== contentType ||
          head.Metadata?.["clip-size"] !== String(sizeBytes) ||
          head.Metadata?.["clip-duration-ms"] !== String(body.durationMs)
        ) {
          throw new MediaPolicyError(
            "The existing Clip object does not match this upload.",
            409,
          );
        }
      },
      listParts: async () => {
        stage = "list-parts";
        const listedParts = await listClipMultipartParts(
          s3,
          bucket,
          object.objectKey,
          multipartUploadId,
          operationDiagnostics,
        );
        return validateClipMultipartParts(sizeBytes, listedParts) as CompletedPart[];
      },
      complete: async (parts) => {
        stage = "complete-multipart";
        completionRequestSent = true;
        const command = new CompleteMultipartUploadCommand({
          Bucket: bucket,
          Key: object.objectKey,
          UploadId: multipartUploadId,
          MultipartUpload: { Parts: parts as CompletedPart[] },
        });
        await logR2Operation({
          action: "complete-clip-multipart",
          stage,
          requestId,
          sessionCorrelationId,
          operation: "CompleteMultipartUpload",
          send: () => s3.send(command),
          sanitizeMessage: (message) =>
            sanitizeCompletionErrorMessage(message, sensitiveValues),
        });
        completionReturned = true;
      },
      onStage: (nextStage) => {
        stage = nextStage;
      },
      onFailure: ({ error, attempt, willRetry }) => {
        logFailure(error, attempt, willRetry);
      },
    });
    console.info(JSON.stringify({
      event: "media-storage.multipart-completion-success",
      operation: "complete-clip-multipart",
      requestId,
      sessionCorrelationId,
      recovered: result.recovered,
      completionRequestSent,
      completionReturned,
      headFoundObject,
    }));
  } catch (error) {
    if (!loggedFailure) logFailure(error, 0, false);
    throw error;
  }
  return { completed: true };
}

async function readClipObject(
  s3: S3Client,
  bucket: string,
  key: string,
  diagnostics: {
    requestId: string;
    sessionCorrelationId: string;
    sensitiveValues: readonly string[];
    stage: () => string;
  },
): Promise<HeadObjectCommandOutput | null> {
  try {
    const command = new HeadObjectCommand({ Bucket: bucket, Key: key });
    return await logR2Operation({
      action: "complete-clip-multipart",
      stage: diagnostics.stage(),
      requestId: diagnostics.requestId,
      sessionCorrelationId: diagnostics.sessionCorrelationId,
      operation: "HeadObject",
      send: () => s3.send(command),
      sanitizeMessage: (message) =>
        sanitizeCompletionErrorMessage(message, diagnostics.sensitiveValues),
    });
  } catch (error) {
    if (isObjectNotFound(error)) return null;
    throw error;
  }
}

async function opaqueSessionCorrelationId(multipartUploadId: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(multipartUploadId),
  );
  return Array.from(new Uint8Array(digest).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

function r2ErrorDetails(error: unknown) {
  if (!error || typeof error !== "object") {
    return {
      name: "UnknownError",
      code: null,
      httpStatus: null,
      message: String(error),
    };
  }
  const record = error as Record<string, unknown>;
  const metadata = record.$metadata && typeof record.$metadata === "object"
    ? record.$metadata as Record<string, unknown>
    : {};
  return {
    name: typeof record.name === "string"
      ? record.name
      : error instanceof Error
        ? error.name
        : "UnknownError",
    code: typeof record.Code === "string"
      ? record.Code
      : typeof record.code === "string"
        ? record.code
        : null,
    httpStatus: typeof metadata.httpStatusCode === "number"
      ? metadata.httpStatusCode
      : typeof record.statusCode === "number"
        ? record.statusCode
        : typeof record.status === "number"
          ? record.status
          : null,
    message: typeof record.message === "string"
      ? record.message
      : error instanceof Error
        ? error.message
        : "Non-Error completion failure.",
  };
}

function sanitizeCompletionErrorMessage(
  message: string,
  sensitiveValues: readonly string[],
) {
  let sanitized = message;
  for (const value of sensitiveValues) {
    if (value) sanitized = sanitized.replaceAll(value, "[redacted]");
  }
  return sanitized
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL redacted]")
    .replace(
      /(authorization|access[_-]?key[_-]?id|secret[_-]?access[_-]?key|session[_-]?token|password|signature|credential|x-amz-[a-z-]+)\s*[:=]\s*[^,\s&]+/gi,
      "$1=[redacted]",
    )
    .slice(0, 500);
}

async function abortClipMultipart(
  userId: string,
  body: Record<string, unknown>,
) {
  const object = getOwnedClipKey(userId, body.uploadKey);
  const multipartUploadId = getMultipartUploadId(body.multipartUploadId);
  const { contentType, sizeBytes } = normalizeAndValidateUpload(
    "clip-video",
    body.contentType,
    body.sizeBytes,
    body.durationMs,
  );
  await verifyClipMultipartSessionToken({
    secret: getClipSessionSecret(),
    token: body.sessionToken,
    userId,
    objectKey: object.objectKey,
    multipartUploadId,
    contentType,
    sizeBytes,
    durationMs: body.durationMs as number,
  });
  const s3 = createR2Client();
  const bucket = getBucket("public");
  try {
    await s3.send(new AbortMultipartUploadCommand({
      Bucket: bucket,
      Key: object.objectKey,
      UploadId: multipartUploadId,
    }));
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "NoSuchUpload") throw error;
    let existing: HeadObjectCommandOutput;
    try {
      existing = await s3.send(new HeadObjectCommand({
        Bucket: bucket,
        Key: object.objectKey,
      }));
    } catch (headError) {
      if (isObjectNotFound(headError)) return { aborted: true };
      throw headError;
    }
    if (existing.Metadata?.["clip-upload-token"] !== body.sessionToken) throw error;
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: object.objectKey }));
  }
  return { aborted: true };
}

function isObjectNotFound(error: unknown) {
  if (!(error instanceof Error)) return false;
  if (error.name === "NotFound" || error.name === "NoSuchKey") return true;
  if ("$metadata" in error) {
    const metadata = (error as Error & {
      $metadata?: { httpStatusCode?: number };
    }).$metadata;
    return metadata?.httpStatusCode === 404;
  }
  return false;
}

async function finalizeUpload(
  client: SupabaseClient,
  userId: string,
  body: Record<string, unknown>,
) {
  if (typeof body.uploadId !== "string") {
    throw new MediaPolicyError("A valid uploadId is required.");
  }
  const object = assertOwnedMediaObject(
    body.uploadId,
    userId,
  );
  if (object.category === "clip-video") {
    const { sizeBytes } = normalizeAndValidateUpload(
      "clip-video",
      body.contentType,
      body.sizeBytes,
      body.durationMs,
    );
    assertClipUploadSizeAllowed(sizeBytes, getClipUploadSettings().maxUploadBytes);
  }
  if (object.category === "message-attachment") {
    await assertConversationMembership(
      userId,
      object.resourceId!,
      (currentUserId, conversationId) =>
        isConversationMember(client, currentUserId, conversationId),
    );
  } else if (object.category === "support-attachment") {
    await assertSupportTicketOwnership(
      userId,
      object.resourceId!,
      (currentUserId, ticketId) =>
        ownsSupportTicket(client, currentUserId, ticketId),
    );
  }

  const s3 = createR2Client();
  const bucket = getBucket(object.access);
  let head: HeadObjectCommandOutput;
  try {
    head = await s3.send(new HeadObjectCommand({
      Bucket: bucket,
      Key: object.objectKey,
    }));
  } catch (error) {
    if (isObjectNotFound(error)) {
      throw new MediaPolicyError("The uploaded object was not found.", 404);
    }
    throw error;
  }

  const validated = await validateFinalizedUpload({
    category: object.category,
    expectedContentType: body.contentType,
    expectedSizeBytes: body.sizeBytes,
    actualContentType: "ContentType" in head ? head.ContentType : undefined,
    actualSizeBytes: "ContentLength" in head ? head.ContentLength : undefined,
    durationMs: body.durationMs,
    deleteInvalidObject: async () => {
      await s3.send(new DeleteObjectCommand({
        Bucket: bucket,
        Key: object.objectKey,
      }));
    },
  });
  const reference = object.access === "public"
    ? resolvePublicMediaUrl(object.objectKey, getPublicBaseUrl())
    : privateReferenceForKey(object.objectKey);
  return {
    reference,
    publicUrl: object.access === "public" ? reference : null,
    contentType: validated.contentType,
    sizeBytes: validated.sizeBytes,
  };
}

async function resolvePrivateDownload(
  client: SupabaseClient,
  userId: string,
  body: Record<string, unknown>,
) {
  if (typeof body.reference !== "string") {
    throw new MediaPolicyError("A private media reference is required.");
  }
  const object = await resolvePrivateMedia(
    client,
    userId,
    body.reference,
    body.resourceId,
  );
  const s3 = createR2Client();
  const expiresAt = Date.now() + MEDIA_URL_TTL_SECONDS * 1000;
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: getBucket("private"),
      Key: object.objectKey,
      ResponseCacheControl: "private, no-store",
    }),
    { expiresIn: MEDIA_URL_TTL_SECONDS },
  );
  return { url, expiresIn: MEDIA_URL_TTL_SECONDS, expiresAt };
}

async function deleteMedia(
  client: SupabaseClient,
  userId: string,
  body: Record<string, unknown>,
) {
  if (typeof body.reference !== "string") {
    throw new MediaPolicyError("A media reference is required.");
  }
  const publicBaseUrl = Deno.env.get("R2_PUBLIC_BASE_URL");
  const parsed = parseMediaReference(body.reference, publicBaseUrl);
  if (parsed.kind === "supabase-storage") {
    throw new MediaPolicyError("Legacy Supabase Storage objects are not deleted by this function.", 409);
  }
  if (parsed.kind === "unknown" || !parsed.objectKey) {
    if (body.reference.startsWith("r2-private:")) {
      throw new MediaPolicyError("Invalid private R2 object reference.");
    }
    const baseUrl = getPublicBaseUrl();
    const base = new URL(baseUrl);
    let candidate: URL;
    try {
      candidate = new URL(body.reference);
    } catch {
      throw new MediaPolicyError("Invalid media reference.");
    }
    if (
      candidate.protocol !== "https:" ||
      candidate.username ||
      candidate.password ||
      candidate.origin !== base.origin
    ) {
      throw new MediaPolicyError("The media reference is not an R2 object URL.");
    }
    const prefix = `${base.pathname.replace(/\/+$/, "")}/`;
    if (!candidate.pathname.startsWith(prefix)) {
      throw new MediaPolicyError("The media reference is outside the public R2 base URL.");
    }
    const encodedKey = candidate.pathname.slice(prefix.length);
    try {
      parsed.objectKey = encodedKey.split("/").map(decodeURIComponent).join("/");
    } catch {
      throw new MediaPolicyError("Invalid public R2 object URL.");
    }
  }

  const object = parseMediaObjectKey(parsed.objectKey);
  if (object.access === "public") {
    assertOwnedMediaObject(object.objectKey, userId, object.category);
  } else if (object.category === "message-attachment") {
    assertOwnedMediaObject(object.objectKey, userId, object.category);
    await assertConversationMembership(
      userId,
      object.resourceId!,
      (currentUserId, conversationId) =>
        isConversationMember(client, currentUserId, conversationId),
    );
  } else {
    await assertSupportAttachmentAccess({
      userId,
      ticketId: object.resourceId!,
      objectKey: object.objectKey,
      ownsTicket: (currentUserId, ticketId) =>
        ownsSupportTicket(client, currentUserId, ticketId),
      attachmentExists: (ticketId, currentUserId, objectKey) =>
        supportAttachmentExists(client, ticketId, currentUserId, objectKey),
    });
  }

  const s3 = createR2Client();
  await s3.send(new DeleteObjectCommand({
    Bucket: getBucket(object.access),
    Key: object.objectKey,
  }));
  return { deleted: true };
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return jsonResponse(405, { error: "Method not allowed" });
  }

  const requestId = crypto.randomUUID();
  let operation = "unknown";
  try {
    const { user, client } = await authenticateUser(request);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new MediaPolicyError("Invalid JSON body.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new MediaPolicyError("A valid request body is required.");
    }
    const record = body as Record<string, unknown>;
    if (typeof record.action !== "string") {
      throw new MediaPolicyError("A valid action is required.");
    }
    operation = record.action;

    if (record.action === "create-upload") {
      rejectArbitraryTargetFields(record);
      return jsonResponse(200, await createUpload(client, user.id, record));
    }
    if (record.action === "finalize-upload") {
      rejectArbitraryTargetFields(record);
      return jsonResponse(200, await finalizeUpload(client, user.id, record));
    }
    if (record.action === "get-clip-upload-policy") {
      rejectArbitraryTargetFields(record);
      return jsonResponse(200, getClipUploadPolicy());
    }
    if (record.action === "create-clip-upload") {
      rejectArbitraryTargetFields(record);
      return jsonResponse(200, await createClipUpload(user.id, record));
    }
    if (record.action === "r2-head-probe") {
      return jsonResponse(200, await runR2HeadProbe(user.id, record));
    }
    if (record.action === "resolve-private") {
      rejectArbitraryTargetFields(record);
      return jsonResponse(200, await resolvePrivateDownload(
        client,
        user.id,
        record,
      ));
    }
    if (record.action === "delete") {
      rejectArbitraryTargetFields(record);
      return jsonResponse(200, await deleteMedia(client, user.id, record));
    }
    if (record.action === "create-clip-multipart") {
      rejectArbitraryTargetFields(record);
      return jsonResponse(200, await createClipMultipart(user.id, record));
    }
    if (record.action === "sign-clip-multipart-part") {
      rejectArbitraryTargetFields(record);
      return jsonResponse(200, await signClipMultipartPart(user.id, record));
    }
    if (record.action === "complete-clip-multipart") {
      logMultipartCompletionActionEntry(requestId);
      rejectArbitraryTargetFields(record);
      return jsonResponse(200, await completeClipMultipart(user.id, record, requestId));
    }
    if (record.action === "abort-clip-multipart") {
      rejectArbitraryTargetFields(record);
      return jsonResponse(200, await abortClipMultipart(user.id, record));
    }
    throw new MediaPolicyError("Unsupported media storage action.");
  } catch (error) {
    if (error instanceof MediaPolicyError) {
      if (
        operation === "complete-clip-multipart" &&
        error.status >= 500 &&
        !loggedCompletionErrors.has(error)
      ) {
        console.error(JSON.stringify({
          event: "media-storage.multipart-completion-failure",
          operation,
          requestId,
          sessionCorrelationId: null,
          attempt: 0,
          stage: "completion-setup-or-policy",
          errorName: error.name,
          errorCode: null,
          httpStatus: error.status,
          message: sanitizeCompletionErrorMessage(error.message, []),
          completionRequestSent: false,
          completionReturned: false,
          headFoundObject: false,
          willRetry: false,
        }));
      }
      return jsonResponse(error.status, { error: error.message, requestId });
    }
    console.error(JSON.stringify({
      event: "media-storage.request-failure",
      operation,
      requestId,
      errorName: error instanceof Error ? error.name : "UnknownError",
    }));
    return jsonResponse(503, {
      error: "The media storage request could not be completed.",
      requestId,
    });
  }
});
