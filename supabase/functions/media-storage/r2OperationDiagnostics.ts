type SdkMetadata = {
  httpStatusCode?: number;
  requestId?: string;
  extendedRequestId?: string;
  cfId?: string;
  attempts?: number;
  totalRetryDelay?: number;
};

type DiagnosticRecord = Record<string, unknown>;

type LogR2OperationInput<T> = {
  action: string;
  stage: string;
  requestId: string;
  sessionCorrelationId: string;
  operation: string;
  send: () => Promise<T>;
  sanitizeMessage: (message: string) => string;
  log?: (level: "info" | "error", record: DiagnosticRecord) => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function getSdkMetadata(value: unknown): SdkMetadata {
  if (!isRecord(value) || !isRecord(value.$metadata)) return {};
  return value.$metadata as SdkMetadata;
}

function safeLog(level: "info" | "error", record: DiagnosticRecord) {
  const serialized = JSON.stringify(record);
  if (level === "error") console.error(serialized);
  else console.info(serialized);
}

function diagnosticFields(
  metadata: SdkMetadata,
  sanitizeMessage: (message: string) => string,
) {
  const providerRequestId = metadata.requestId ?? metadata.extendedRequestId ?? metadata.cfId;
  return {
    httpStatus: typeof metadata.httpStatusCode === "number" ? metadata.httpStatusCode : null,
    providerRequestId: typeof providerRequestId === "string"
      ? sanitizeMessage(providerRequestId).slice(0, 200)
      : null,
    retryAttempts: typeof metadata.attempts === "number" ? metadata.attempts : null,
    totalRetryDelayMs: typeof metadata.totalRetryDelay === "number"
      ? metadata.totalRetryDelay
      : null,
  };
}

export async function logR2Operation<T>(input: LogR2OperationInput<T>): Promise<T> {
  const log = input.log ?? safeLog;
  const startedAt = Date.now();
  const common = {
    event: "media-storage.r2-operation",
    action: input.action,
    stage: input.stage,
    requestId: input.requestId,
    sessionCorrelationId: input.sessionCorrelationId,
    operation: input.operation,
  };

  log("info", {
    ...common,
    phase: "before",
    timestamp: new Date(startedAt).toISOString(),
    elapsedMs: 0,
    requestSent: false,
    sdkSendInvoked: false,
    responseReceived: false,
    httpStatus: null,
    providerRequestId: null,
    retryAttempts: null,
    totalRetryDelayMs: null,
  });

  try {
    const requestStartedAt = Date.now();
    const response = await input.send();
    const metadata = getSdkMetadata(response);
    log("info", {
      ...common,
      phase: "after",
      timestamp: new Date().toISOString(),
      elapsedMs: Date.now() - requestStartedAt,
      requestSent: true,
      sdkSendInvoked: true,
      responseReceived: true,
      ...diagnosticFields(metadata, input.sanitizeMessage),
    });
    return response;
  } catch (error) {
    const metadata = getSdkMetadata(error);
    const fields = diagnosticFields(metadata, input.sanitizeMessage);
    const responseReceived = fields.httpStatus !== null;
    const record = isRecord(error) ? error : {};
    const errorName = typeof record.name === "string" ? record.name : "UnknownError";
    const errorCode = typeof record.Code === "string"
      ? record.Code
      : typeof record.code === "string"
        ? record.code
        : null;
    const message = typeof record.message === "string"
      ? record.message
      : error instanceof Error
        ? error.message
        : "Non-Error R2 operation failure.";
    log("error", {
      ...common,
      phase: "error",
      timestamp: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
      requestSent: responseReceived ? true : null,
      sdkSendInvoked: true,
      responseReceived,
      ...fields,
      errorName,
      awsErrorCode: typeof errorCode === "string"
        ? input.sanitizeMessage(errorCode).slice(0, 200)
        : null,
      message: input.sanitizeMessage(message),
    });
    throw error;
  }
}
