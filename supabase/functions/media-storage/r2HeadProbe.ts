export type R2HeadProbeTransport = "node" | "fetch";

type R2HeadProbeMetadata = {
  httpStatusCode?: number;
  requestId?: string;
  extendedRequestId?: string;
  cfId?: string;
  attempts?: number;
  totalRetryDelay?: number;
};

type R2HeadProbeResult = {
  diagnosticId: string;
  transport: R2HeadProbeTransport;
  probeId: string;
  stage: "after" | "error";
  outcome: "found" | "expected-missing" | "error";
  httpStatus: number | null;
  sdkErrorName: string | null;
  sdkErrorCode: string | null;
  providerRequestId: string | null;
  retryAttempts: number | null;
  totalRetryDelayMs: number | null;
  errorMessage: string | null;
  durationMs: number;
};

type R2HeadProbeLog = (
  level: "info" | "error",
  record: Record<string, unknown>,
) => void;

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function metadataFrom(value: unknown): R2HeadProbeMetadata {
  if (!isRecord(value) || !isRecord(value.$metadata)) return {};
  return value.$metadata as R2HeadProbeMetadata;
}

function statusFrom(value: unknown, metadata: R2HeadProbeMetadata) {
  if (typeof metadata.httpStatusCode === "number") return metadata.httpStatusCode;
  if (!isRecord(value)) return null;
  if (typeof value.statusCode === "number") return value.statusCode;
  if (typeof value.status === "number") return value.status;
  return null;
}

function errorNameFrom(value: unknown) {
  return isRecord(value) && typeof value.name === "string" ? value.name : null;
}

function errorCodeFrom(value: unknown) {
  if (!isRecord(value)) return null;
  if (typeof value.Code === "string") return value.Code;
  return typeof value.code === "string" ? value.code : null;
}

function sanitizeMessage(
  message: string,
  objectKey: string,
  bucket: string,
) {
  return message
    .replaceAll(objectKey, "[redacted]")
    .replaceAll(encodeURIComponent(objectKey), "[redacted]")
    .replaceAll(bucket, "[redacted]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL redacted]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(
      /(authorization|access[_-]?key[_-]?id|secret[_-]?access[_-]?key|session[_-]?token|password|signature|credential|x-amz-[a-z-]+)\s*[:=]\s*[^,\s&]+/gi,
      "$1=[redacted]",
    )
    .slice(0, 500);
}

function diagnosticMetadata(
  metadata: R2HeadProbeMetadata,
  objectKey: string,
  bucket: string,
) {
  const providerRequestId = metadata.requestId ?? metadata.extendedRequestId ?? metadata.cfId;
  return {
    httpStatus: typeof metadata.httpStatusCode === "number"
      ? metadata.httpStatusCode
      : null,
    providerRequestId: typeof providerRequestId === "string"
      ? sanitizeMessage(providerRequestId, objectKey, bucket)
      : null,
    retryAttempts: typeof metadata.attempts === "number" ? metadata.attempts : null,
    totalRetryDelayMs: typeof metadata.totalRetryDelay === "number"
      ? metadata.totalRetryDelay
      : null,
  };
}

export function isR2HeadProbeEnabled(value: string | undefined) {
  return value === "true";
}

export function parseR2HeadProbeInput(
  body: Record<string, unknown>,
  userId: string,
) {
  const allowedFields = new Set(["action", "transport", "probeId"]);
  if (Object.keys(body).some((field) => !allowedFields.has(field))) {
    throw new Error("Unsupported probe field.");
  }
  if (body.action !== "r2-head-probe") {
    throw new Error("Invalid probe action.");
  }
  if (body.transport !== "node" && body.transport !== "fetch") {
    throw new Error("Invalid probe transport.");
  }
  if (!UUID_PATTERN.test(userId) || typeof body.probeId !== "string" ||
    !UUID_PATTERN.test(body.probeId)) {
    throw new Error("Invalid probe ID.");
  }

  return {
    transport: body.transport,
    probeId: body.probeId,
    objectKey: `${userId}/r2-head-probe/${body.probeId}`,
  };
}

export function selectR2HeadProbeTransportOptions<THandler, TCollector>(
  transport: R2HeadProbeTransport,
  fetchHandler: THandler,
  fetchStreamCollector: TCollector,
): { requestHandler?: THandler; streamCollector?: TCollector } {
  if (transport === "node") return {};
  return {
    requestHandler: fetchHandler,
    streamCollector: fetchStreamCollector,
  };
}

export function isExpectedMissingR2HeadProbeError(error: unknown) {
  const metadata = metadataFrom(error);
  const name = errorNameFrom(error);
  return name === "NotFound" || name === "NoSuchKey" ||
    statusFrom(error, metadata) === 404;
}

export async function executeR2HeadProbe(input: {
  diagnosticId: string;
  transport: R2HeadProbeTransport;
  probeId: string;
  objectKey: string;
  bucket: string;
  send: () => Promise<unknown>;
  sanitizeMessage?: (message: string) => string;
  log?: R2HeadProbeLog;
}): Promise<R2HeadProbeResult> {
  const startedAt = Date.now();
  const log = input.log ?? ((level, record) => {
    const serialized = JSON.stringify(record);
    if (level === "error") console.error(serialized);
    else console.info(serialized);
  });
  const sanitize = input.sanitizeMessage ??
    ((message: string) => sanitizeMessage(message, input.objectKey, input.bucket));
  const common = {
    event: "media-storage.r2-head-probe",
    action: "r2-head-probe",
    diagnosticId: input.diagnosticId,
    transport: input.transport,
    probeId: input.probeId,
  };
  log("info", {
    ...common,
    stage: "before",
    timestamp: new Date(startedAt).toISOString(),
    durationMs: 0,
    httpStatus: null,
    sdkErrorName: null,
    sdkErrorCode: null,
    providerRequestId: null,
    retryAttempts: null,
    totalRetryDelayMs: null,
    errorMessage: null,
  });

  try {
    const response = await input.send();
    const metadata = metadataFrom(response);
    const fields = diagnosticMetadata(metadata, input.objectKey, input.bucket);
    const outcome = fields.httpStatus === 404 ? "expected-missing" : "found";
    const result: R2HeadProbeResult = {
      ...common,
      stage: "after",
      outcome,
      ...fields,
      sdkErrorName: null,
      sdkErrorCode: null,
      errorMessage: null,
      durationMs: Date.now() - startedAt,
    };
    log("info", {
      ...result,
      timestamp: new Date().toISOString(),
    });
    return result;
  } catch (error) {
    const metadata = metadataFrom(error);
    const httpStatus = statusFrom(error, metadata);
    const name = errorNameFrom(error);
    const code = errorCodeFrom(error);
    const message = isRecord(error) && typeof error.message === "string"
      ? error.message
      : error instanceof Error
        ? error.message
        : "R2 HEAD probe failed with a non-Error value.";
    const errorMessage = sanitize(message);
    const fields = diagnosticMetadata(metadata, input.objectKey, input.bucket);
    const expectedMissing = isExpectedMissingR2HeadProbeError(error);
    const result: R2HeadProbeResult = {
      ...common,
      stage: "error",
      outcome: expectedMissing ? "expected-missing" : "error",
      httpStatus,
      sdkErrorName: name,
      sdkErrorCode: code ? sanitize(code) : null,
      providerRequestId: fields.providerRequestId,
      retryAttempts: fields.retryAttempts,
      totalRetryDelayMs: fields.totalRetryDelayMs,
      errorMessage,
      durationMs: Date.now() - startedAt,
    };
    log("error", {
      ...result,
      timestamp: new Date().toISOString(),
      expectedMissing,
    });
    return result;
  }
}
