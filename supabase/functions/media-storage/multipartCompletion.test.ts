import { describe, expect, it, vi } from "vitest";
import {
  completeMultipartWithRecovery,
  CompletedObjectVerificationError,
  isTransientMultipartError,
} from "./multipartCompletion";

type Head = {
  ContentLength: number;
  ContentType: string;
  Metadata: Record<string, string>;
};

const expectedHead: Head = {
  ContentLength: 10,
  ContentType: "video/mp4",
  Metadata: { "clip-size": "10", "clip-duration-ms": "300000" },
};

function createCompletionHarness(
  overrides: Partial<Parameters<typeof completeMultipartWithRecovery<Head, string>>[0]> = {},
) {
  const readObject = vi.fn(async () => null as Head | null);
  const listParts = vi.fn(async () => ["etag-1"]);
  const complete = vi.fn(async () => {});
  const sleep = vi.fn(async () => {});
  const onFailure = vi.fn();
  const input = {
    readObject,
    validateObject: (object: Head) => {
      if (
        object.ContentLength !== 10 ||
        object.ContentType !== "video/mp4" ||
        object.Metadata["clip-size"] !== "10" ||
        object.Metadata["clip-duration-ms"] !== "300000"
      ) {
        throw new Error("The existing Clip object does not match this upload.");
      }
    },
    listParts,
    complete,
    sleep,
    random: () => 0.5,
    onFailure,
    ...overrides,
  };
  return { input, readObject, listParts, complete, sleep, onFailure };
}

describe("R2 multipart completion recovery", () => {
  it("recovers a matching completed object without listing parts or completing again", async () => {
    const harness = createCompletionHarness({
      readObject: vi.fn(async () => expectedHead),
    });

    await expect(completeMultipartWithRecovery(harness.input)).resolves.toEqual({
      recovered: true,
    });
    expect(harness.listParts).not.toHaveBeenCalled();
    expect(harness.complete).not.toHaveBeenCalled();
  });

  it("reconciles an ambiguous lost completion response by checking HEAD before retry", async () => {
    const readObject = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(expectedHead);
    const complete = vi.fn(async () => {
      throw Object.assign(new Error("response lost"), {
        name: "ServiceUnavailable",
        $metadata: { httpStatusCode: 503 },
      });
    });
    const harness = createCompletionHarness({ readObject, complete });

    await expect(completeMultipartWithRecovery(harness.input)).resolves.toEqual({
      recovered: true,
    });
    expect(readObject).toHaveBeenNthCalledWith(1, "preflight");
    expect(readObject).toHaveBeenNthCalledWith(2, "ambiguous-recovery");
    expect(complete).toHaveBeenCalledOnce();
    expect(harness.sleep).not.toHaveBeenCalled();
  });

  it("retries confirmed transient R2 failures with backoff and eventually succeeds", async () => {
    const complete = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("temporarily unavailable"), {
        name: "ServiceUnavailable",
        $metadata: { httpStatusCode: 503 },
      }))
      .mockResolvedValueOnce(undefined);
    const harness = createCompletionHarness({
      readObject: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(expectedHead),
      complete,
    });

    await expect(completeMultipartWithRecovery(harness.input)).resolves.toEqual({
      recovered: false,
    });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(harness.sleep).toHaveBeenCalledWith(250);
    expect(harness.listParts).toHaveBeenCalledTimes(2);
  });

  it("does not retry permanent InvalidPart errors", async () => {
    const complete = vi.fn(async () => {
      throw Object.assign(new Error("invalid ETag"), { name: "InvalidPart" });
    });
    const harness = createCompletionHarness({
      readObject: vi.fn(async () => null),
      complete,
    });

    await expect(completeMultipartWithRecovery(harness.input)).rejects.toMatchObject({
      name: "InvalidPart",
    });
    expect(complete).toHaveBeenCalledOnce();
    expect(harness.sleep).not.toHaveBeenCalled();
  });

  it("exhausts bounded retries without invoking cleanup or abort", async () => {
    const complete = vi.fn(async () => {
      throw Object.assign(new Error("temporarily unavailable"), {
        name: "ServiceUnavailable",
      });
    });
    const harness = createCompletionHarness({
      readObject: vi.fn(async () => null),
      complete,
    });

    await expect(completeMultipartWithRecovery(harness.input)).rejects.toMatchObject({
      name: "ServiceUnavailable",
    });
    expect(complete).toHaveBeenCalledTimes(3);
    expect(harness.sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry when CompleteMultipartUpload returned but HEAD verification is unavailable", async () => {
    const readObject = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    const complete = vi.fn(async () => {});
    const harness = createCompletionHarness({ readObject, complete });

    await expect(completeMultipartWithRecovery(harness.input)).rejects.toBeInstanceOf(
      CompletedObjectVerificationError,
    );
    expect(complete).toHaveBeenCalledOnce();
    expect(harness.sleep).not.toHaveBeenCalled();
  });

  it("classifies 503 as transient but validation and authorization errors as permanent", () => {
    expect(isTransientMultipartError({
      name: "ServiceUnavailable",
      $metadata: { httpStatusCode: 503 },
    })).toBe(true);
    expect(isTransientMultipartError({
      name: "InvalidPart",
      $metadata: { httpStatusCode: 503 },
    })).toBe(false);
    expect(isTransientMultipartError({
      name: "AccessDenied",
      $metadata: { httpStatusCode: 503 },
    })).toBe(false);
  });
});
