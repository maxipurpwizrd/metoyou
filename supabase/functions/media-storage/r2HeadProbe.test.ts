import { describe, expect, it, vi } from "vitest";
import {
  executeR2HeadProbe,
  isExpectedMissingR2HeadProbeError,
  isR2HeadProbeEnabled,
  parseR2HeadProbeInput,
  selectR2HeadProbeTransportOptions,
} from "./r2HeadProbe";

const userId = "70f6b8bf-7232-480e-9228-96aa87bc0749";
const probeId = "32c4a99e-2b9f-45ba-a45c-ff1a6f172a41";

describe("R2 HEAD diagnostic probe", () => {
  it("requires the server-side action gate to be exactly enabled", () => {
    expect(isR2HeadProbeEnabled("true")).toBe(true);
    expect(isR2HeadProbeEnabled(undefined)).toBe(false);
    expect(isR2HeadProbeEnabled("TRUE")).toBe(false);
    expect(isR2HeadProbeEnabled("1")).toBe(false);
  });

  it("builds a deterministic missing-object key only under the authenticated user namespace", () => {
    expect(parseR2HeadProbeInput({
      action: "r2-head-probe",
      transport: "node",
      probeId,
    }, userId)).toEqual({
      transport: "node",
      probeId,
      objectKey: `${userId}/r2-head-probe/${probeId}`,
    });
    expect(() => parseR2HeadProbeInput({
      action: "r2-head-probe",
      transport: "node",
      probeId,
      objectKey: `${userId}/post-image/private.jpg`,
    }, userId)).toThrow(/Unsupported probe field/);
    expect(() => parseR2HeadProbeInput({
      action: "r2-head-probe",
      transport: "node",
      probeId: "not-a-uuid",
    }, userId)).toThrow(/Invalid probe ID/);
  });

  it("selects the Fetch handler and Web-stream collector together, leaving Node defaults untouched", () => {
    const handler = { handle: vi.fn() };
    const collector = vi.fn();

    expect(selectR2HeadProbeTransportOptions("node", handler, collector)).toEqual({});
    expect(selectR2HeadProbeTransportOptions("fetch", handler, collector)).toEqual({
      requestHandler: handler,
      streamCollector: collector,
    });
  });

  it("returns structured metadata when a HEAD request resolves", async () => {
    const result = await executeR2HeadProbe({
      diagnosticId: "probe-diagnostic-id",
      transport: "fetch",
      probeId,
      objectKey: `${userId}/r2-head-probe/${probeId}`,
      bucket: "public-bucket",
      send: async () => ({
        $metadata: {
          httpStatusCode: 200,
          requestId: "r2-provider-request-id",
          attempts: 1,
          totalRetryDelay: 0,
        },
      }),
      log: vi.fn(),
    });

    expect(result).toMatchObject({
      diagnosticId: "probe-diagnostic-id",
      transport: "fetch",
      probeId,
      stage: "after",
      outcome: "found",
      httpStatus: 200,
      providerRequestId: "r2-provider-request-id",
      retryAttempts: 1,
      totalRetryDelayMs: 0,
      errorMessage: null,
    });
  });

  it("classifies a missing-object 404 as expected and redacts the key from diagnostics", async () => {
    const objectKey = `${userId}/r2-head-probe/${probeId}`;
    const error = Object.assign(new Error(`NotFound for ${objectKey}`), {
      name: "NotFound",
      code: "NotFound",
      $metadata: {
        httpStatusCode: 404,
        requestId: "r2-provider-request-id",
        attempts: 1,
        totalRetryDelay: 0,
      },
    });
    const entries: Array<{ level: string; record: Record<string, unknown> }> = [];
    const log = vi.fn((level: "info" | "error", record: Record<string, unknown>) => {
      entries.push({ level, record });
    });

    expect(isExpectedMissingR2HeadProbeError(error)).toBe(true);
    const result = await executeR2HeadProbe({
      diagnosticId: "probe-diagnostic-id",
      transport: "node",
      probeId,
      objectKey,
      bucket: "public-bucket",
      send: async () => {
        throw error;
      },
      log,
    });

    expect(result).toMatchObject({
      transport: "node",
      probeId,
      stage: "error",
      outcome: "expected-missing",
      httpStatus: 404,
      sdkErrorName: "NotFound",
      providerRequestId: "r2-provider-request-id",
      retryAttempts: 1,
      totalRetryDelayMs: 0,
    });
    expect(result.errorMessage).not.toContain(objectKey);
    expect(entries).toHaveLength(2);
    expect(entries[1].record).toMatchObject({
      stage: "error",
      expectedMissing: true,
      httpStatus: 404,
    });
    expect(JSON.stringify(entries)).not.toContain(objectKey);
  });
});
