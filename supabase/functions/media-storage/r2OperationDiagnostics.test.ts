import { describe, expect, it, vi } from "vitest";
import { logR2Operation } from "./r2OperationDiagnostics";

const baseInput = {
  action: "complete-clip-multipart",
  stage: "list-parts",
  requestId: "123e4567-e89b-42d3-a456-426614174000",
  sessionCorrelationId: "0123456789abcdef",
  operation: "ListParts",
  sanitizeMessage: (message: string) => message.replace("private-key", "[redacted]"),
};

describe("R2 operation diagnostics", () => {
  it("logs an operation before send and records SDK response metadata afterwards", async () => {
    const entries: Array<{ level: string; record: Record<string, unknown> }> = [];
    const log = vi.fn((level: string, record: Record<string, unknown>) => {
      entries.push({ level, record });
    });
    const response = {
      $metadata: {
        httpStatusCode: 200,
        requestId: "provider-request-id",
        attempts: 2,
        totalRetryDelay: 125,
      },
    };
    const send = vi.fn(async () => response);

    await expect(logR2Operation({
      ...baseInput,
      log,
      send,
    })).resolves.toBe(response);

    expect(send).toHaveBeenCalledOnce();
    expect(entries).toHaveLength(2);
    expect(entries[0].record).toMatchObject({
      event: "media-storage.r2-operation",
      action: "complete-clip-multipart",
      stage: "list-parts",
      phase: "before",
      requestSent: false,
      sdkSendInvoked: false,
      responseReceived: false,
    });
    expect(entries[1].record).toMatchObject({
      phase: "after",
      requestSent: true,
      sdkSendInvoked: true,
      responseReceived: true,
      httpStatus: 200,
      providerRequestId: "provider-request-id",
      retryAttempts: 2,
      totalRetryDelayMs: 125,
    });
  });

  it("logs sanitized SDK error metadata and rethrows the original exception", async () => {
    const entries: Array<{ level: string; record: Record<string, unknown> }> = [];
    const log = vi.fn((level: string, record: Record<string, unknown>) => {
      entries.push({ level, record });
    });
    const originalError = Object.assign(new TypeError("unexpected end of file: private-key"), {
      code: "NetworkingError",
      $metadata: {
        httpStatusCode: 503,
        requestId: "provider-request-id",
        attempts: 3,
        totalRetryDelay: 450,
      },
    });

    await expect(logR2Operation({
      ...baseInput,
      log,
      send: async () => {
        throw originalError;
      },
    })).rejects.toBe(originalError);

    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      level: "error",
      record: {
        phase: "error",
        requestSent: true,
        sdkSendInvoked: true,
        responseReceived: true,
        httpStatus: 503,
        providerRequestId: "provider-request-id",
        retryAttempts: 3,
        totalRetryDelayMs: 450,
        errorName: "TypeError",
        awsErrorCode: "NetworkingError",
        message: "unexpected end of file: [redacted]",
      },
    });
  });

  it("marks request transmission as unknown when send fails before an HTTP response", async () => {
    const log = vi.fn();

    await expect(logR2Operation({
      ...baseInput,
      log,
      send: async () => {
        throw new TypeError("unexpected end of file");
      },
    })).rejects.toThrow("unexpected end of file");

    expect(log.mock.calls[1][1]).toMatchObject({
      phase: "error",
      requestSent: null,
      sdkSendInvoked: true,
      responseReceived: false,
      httpStatus: null,
    });
  });
});
