export const MAX_MULTIPART_COMPLETION_ATTEMPTS = 3;

const TRANSIENT_ERROR_NAMES = new Set([
  "SlowDown",
  "ServiceUnavailable",
  "InternalError",
  "RequestTimeout",
  "RequestTimeoutException",
  "TimeoutError",
  "NetworkingError",
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

const PERMANENT_ERROR_NAMES = new Set([
  "AccessDenied",
  "AuthorizationHeaderMalformed",
  "EntityTooSmall",
  "InvalidArgument",
  "InvalidPart",
  "InvalidPartOrder",
  "MalformedXML",
  "NoSuchUpload",
  "SignatureDoesNotMatch",
]);

export function isTransientMultipartError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const record = error as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : "";
  const code = typeof record.Code === "string"
    ? record.Code
    : typeof record.code === "string"
      ? record.code
      : "";
  if (PERMANENT_ERROR_NAMES.has(name) || PERMANENT_ERROR_NAMES.has(code)) return false;
  if (TRANSIENT_ERROR_NAMES.has(name) || TRANSIENT_ERROR_NAMES.has(code)) return true;

  const metadata = record.$metadata;
  const metadataStatus = metadata && typeof metadata === "object"
    ? (metadata as Record<string, unknown>).httpStatusCode
    : undefined;
  const status = typeof metadataStatus === "number"
    ? metadataStatus
    : typeof record.statusCode === "number"
      ? record.statusCode
      : undefined;
  return status === 429 || status === 500 || status === 502 ||
    status === 503 || status === 504;
}

export class CompletedObjectVerificationError extends Error {
  constructor() {
    super("Multipart completion returned successfully but the completed object was not visible.");
    this.name = "CompletedObjectVerificationError";
  }
}

export async function completeMultipartWithRecovery<TObject, TPart>(input: {
  readObject: (phase: "preflight" | "verification" | "ambiguous-recovery") => Promise<TObject | null>;
  validateObject: (object: TObject) => void;
  listParts: () => Promise<readonly TPart[]>;
  complete: (parts: readonly TPart[]) => Promise<void>;
  onStage?: (stage: string) => void;
  onFailure?: (input: { error: unknown; attempt: number; willRetry: boolean }) => void;
  maxAttempts?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
}) {
  const maxAttempts = input.maxAttempts ?? MAX_MULTIPART_COMPLETION_ATTEMPTS;
  const sleep = input.sleep ?? ((milliseconds: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const random = input.random ?? Math.random;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let completionRequestSent = false;
    let completionReturned = false;
    try {
      input.onStage?.("head-before-completion");
      const existing = await input.readObject("preflight");
      if (existing) {
        input.validateObject(existing);
        return { recovered: true };
      }

      input.onStage?.("list-parts");
      const parts = await input.listParts();
      input.onStage?.("complete-multipart");
      completionRequestSent = true;
      await input.complete(parts);
      completionReturned = true;

      input.onStage?.("head-after-completion");
      const completedObject = await input.readObject("verification");
      if (!completedObject) throw new CompletedObjectVerificationError();
      input.validateObject(completedObject);
      return { recovered: false };
    } catch (error) {
      if (completionRequestSent && !completionReturned) {
        try {
          input.onStage?.("head-after-ambiguous-completion");
          const recoveredObject = await input.readObject("ambiguous-recovery");
          if (recoveredObject) {
            input.validateObject(recoveredObject);
            return { recovered: true };
          }
          input.onStage?.("complete-multipart");
        } catch (recoveryError) {
          const willRetry = attempt < maxAttempts &&
            isTransientMultipartError(recoveryError);
          input.onFailure?.({ error: recoveryError, attempt, willRetry });
          if (!willRetry) throw recoveryError;
          await sleep(completionRetryDelay(attempt, random));
          continue;
        }
      }

      const willRetry = !completionReturned &&
        attempt < maxAttempts &&
        isTransientMultipartError(error);
      input.onFailure?.({ error, attempt, willRetry });
      if (!willRetry) throw error;
      await sleep(completionRetryDelay(attempt, random));
    }
  }
  throw new Error("Multipart completion attempts were exhausted.");
}

function completionRetryDelay(attempt: number, random: () => number) {
  const exponentialDelay = Math.min(250 * 2 ** (attempt - 1), 2_000);
  return Math.round(exponentialDelay * (0.5 + random()));
}
