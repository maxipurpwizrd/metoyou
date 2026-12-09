import { beforeEach, describe, expect, it, vi } from "vitest";
import { FunctionsHttpError } from "@supabase/supabase-js";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  invoke: vi.fn(),
  readBytes: vi.fn(),
  xhrStatus: 200,
  uploadStatus: 200,
  uploadUrl: "",
  uploadOptions: null as Record<string, unknown> | null,
  sentBytes: 0,
  fileSize: 3,
  xhrEvent: "load" as "load" | "error" | "timeout" | "abort",
  statusText: "OK",
  responseText: "",
  etag: '"0123456789abcdef0123456789abcdef"' as string | null,
}));

vi.mock("expo-file-system", () => ({
  FileMode: { ReadOnly: "r" },
  UploadType: { BINARY_CONTENT: "binary" },
  File: class {
    createUploadTask(url: string, options: Record<string, unknown>) {
      mocks.uploadUrl = url;
      mocks.uploadOptions = options;
      return { uploadAsync: async () => ({ status: mocks.uploadStatus }) };
    }
    open() {
      return {
        size: mocks.fileSize,
        offset: 0,
        close: vi.fn(),
        readBytes: mocks.readBytes,
      };
    }
  },
}));

vi.mock("./supabase", () => ({
  nativeSupabase: {
    auth: { getSession: mocks.getSession },
    functions: { invoke: mocks.invoke },
  },
}));

import {
  abortClipMultipart,
  completeClipMultipart,
  createClipUpload,
  createClipMultipart,
  getClipUploadPolicy,
  signClipMultipartPart,
  uploadClipDirect,
  uploadClipPart,
} from "./clipMultipart";

class MockXMLHttpRequest {
  static instances: MockXMLHttpRequest[] = [];
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number }) => void) | null } = {
    onprogress: null,
  };
  status = mocks.xhrStatus;
  statusText = mocks.statusText;
  readyState = 4;
  responseText = mocks.responseText;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  timeout = 0;
  body: unknown;
  method = "";
  url = "";
  headers: Record<string, string> = {};
  headersAtSend: Record<string, string> = {};

  constructor() {
    MockXMLHttpRequest.instances.push(this);
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  getResponseHeader(name: string) {
    return name.toLowerCase() === "etag" ? mocks.etag : null;
  }

  send(body: unknown) {
    this.body = body;
    this.headersAtSend = { ...this.headers };
    this.upload.onprogress?.({ lengthComputable: true, loaded: mocks.sentBytes });
    if (mocks.xhrEvent === "error") this.onerror?.();
    else if (mocks.xhrEvent === "timeout") this.ontimeout?.();
    else if (mocks.xhrEvent === "abort") this.onabort?.();
    else this.onload?.();
  }

  abort() {
    this.onabort?.();
  }
}

function signedPartUrl(input: {
  hostname?: string;
  uploadId?: string;
  partNumber?: number;
  expiresIn?: number;
  date?: Date;
  signedHeaders?: string;
} = {}) {
  const date = input.date ?? new Date(Date.now() - 1_000);
  const amzDate = date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const url = new URL(`https://${input.hostname ?? "account.r2.cloudflarestorage.com"}/bucket/clip.mp4`);
  url.searchParams.set("uploadId", input.uploadId ?? "multipart-id");
  url.searchParams.set("partNumber", String(input.partNumber ?? 1));
  url.searchParams.set("X-Amz-Date", amzDate);
  url.searchParams.set("X-Amz-Expires", String(input.expiresIn ?? 300));
  url.searchParams.set("X-Amz-Credential", `credential/${amzDate.slice(0, 8)}/auto/s3/aws4_request`);
  url.searchParams.set("X-Amz-SignedHeaders", input.signedHeaders ?? "host");
  url.searchParams.set("X-Amz-Signature", "test-signature");
  return url.toString();
}

function validPartInput(
  overrides: Partial<Parameters<typeof uploadClipPart>[0]> = {},
) {
  return {
    uri: "file:///clip.mp4",
    offset: 0,
    length: 3,
    totalSizeBytes: 3,
    partNumber: 1,
    multipartUploadId: "multipart-id",
    uploadUrl: signedPartUrl(),
    signal: new AbortController().signal,
    onProgress: vi.fn(),
    ...overrides,
  };
}

describe("Clip R2 multipart upload client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("XMLHttpRequest", MockXMLHttpRequest);
    MockXMLHttpRequest.instances = [];
    mocks.getSession.mockResolvedValue({
      data: { session: { user: { id: "clips-user" } } },
      error: null,
    });

    mocks.readBytes.mockResolvedValue(new Uint8Array([1, 2, 3]));
    mocks.xhrStatus = 200;
    mocks.uploadStatus = 200;
    mocks.uploadUrl = "";
    mocks.uploadOptions = null;
    mocks.sentBytes = 3;
    mocks.fileSize = 3;
    mocks.xhrEvent = "load";
    mocks.statusText = "OK";
    mocks.responseText = "";
    mocks.etag = '"0123456789abcdef0123456789abcdef"';
  });

  it("retrieves a validated server-provided upload policy", async () => {
    const policy = {
      maxUploadBytes: 20_000_000,
      directUploadMaxBytes: 20_000_000,
      multipartEnabled: false,
    };
    mocks.invoke.mockResolvedValue({ data: policy, error: null });

    await expect(getClipUploadPolicy()).resolves.toEqual(policy);
    expect(mocks.invoke).toHaveBeenCalledWith("media-storage", {
      body: { action: "get-clip-upload-policy" },
    });
  });

  it("signs and performs the Clip direct PUT with the configured file size", async () => {
    mocks.invoke.mockResolvedValue({
      data: {
        uploadId: "clips-user/clip-video/file.mp4",
        uploadUrl: "https://r2.example/upload",
        method: "PUT",
        contentType: "video/mp4",
        requiredHeaders: {
          "Content-Type": "video/mp4",
          "If-None-Match": "*",
        },
        expiresIn: 300,
        sizeBytes: 3,
      },
      error: null,
    });
    const upload = await createClipUpload({
      contentType: "video/mp4",
      sizeBytes: 3,
      durationMs: 300_000,
    });
    const signal = new AbortController().signal;
    await uploadClipDirect({
      uri: "file:///clip.mp4",
      ...upload,
      contentType: "video/mp4",
      sizeBytes: 3,
      signal,
      onProgress: vi.fn(),
    });

    expect(mocks.invoke).toHaveBeenCalledWith("media-storage", {
      body: {
        action: "create-clip-upload",
        contentType: "video/mp4",
        durationMs: 300_000,
        sizeBytes: 3,
      },
    });
    expect(mocks.uploadUrl).toBe("https://r2.example/upload");
    expect(mocks.uploadOptions).toMatchObject({
      httpMethod: "PUT",
      uploadType: "binary",
      headers: {
        "Content-Type": "video/mp4",
        "Content-Length": "3",
        "If-None-Match": "*",
      },
      signal,
    });
  });

  it("authenticates and requests a Clip-specific multipart session", async () => {
    const response = {
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "123e4567-e89b-42d3-a456-426614174000.signature-value-abcdefghijklmnop",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
      partSizeBytes: 8 * 1024 * 1024,
      partCount: 1,
    };
    mocks.invoke.mockResolvedValue({ data: response, error: null });

    await expect(createClipMultipart({
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).resolves.toEqual(response);
    expect(mocks.getSession).toHaveBeenCalledOnce();
    expect(mocks.invoke).toHaveBeenCalledWith("media-storage", {
      body: expect.objectContaining({
        action: "create-clip-multipart",
        category: "clip-video",
        contentType: "video/mp4",
        durationMs: 300_000,
      }),
    });
  });

  it("does not call storage without an authenticated session", async () => {
    mocks.getSession.mockResolvedValue({ data: { session: null }, error: null });
    await expect(createClipMultipart({
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 1,
    })).rejects.toThrow("Sign in again");
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("reports the multipart operation, HTTP status, and Edge Function error body", async () => {
    const response = new Response(JSON.stringify({ error: "Unsupported media storage action." }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
    mocks.invoke.mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(response),
    });

    await expect(createClipMultipart({
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).rejects.toThrow(
      "Clip multipart creation failed — HTTP 400; action=create-clip-multipart; " +
        "stage=create-clip-multipart; body=available; request ID=missing; " +
        "runtime ID=missing; platform request ID=missing; content type=json; " +
        "response source=json-response-without-handler-ID; " +
        "detail=Unsupported media storage action.",
    );
    expect(await response.text()).toContain("Unsupported media storage action.");
  });

  it("shows a safe server request ID for correlating completion failures with logs", async () => {
    mocks.invoke.mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(new Response(JSON.stringify({
        error: "The media storage request could not be completed.",
        requestId: "123e4567-e89b-42d3-a456-426614174000",
      }), { status: 503, headers: { "content-type": "application/json" } })),
    });

    await expect(completeClipMultipart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "valid-session-token",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).rejects.toThrow(
      "Clip completion failed — HTTP 503; action=complete-clip-multipart; " +
        "stage=completion request; body=available; " +
        "request ID=123e4567-e89b-42d3-a456-426614174000; runtime ID=missing; " +
        "platform request ID=missing; content type=json; " +
        "response source=edge-function-handler; " +
        "detail=The media storage request could not be completed.",
    );
  });

  it("distinguishes an empty 503 response from an Edge Function JSON error", async () => {
    mocks.invoke.mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(new Response("", {
        status: 503,
        headers: {
          "content-type": "text/plain",
          "x-deno-execution-id": "execution-123",
        },
      })),
    });

    await expect(completeClipMultipart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "valid-session-token",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).rejects.toThrow(
      "Clip completion failed — HTTP 503; action=complete-clip-multipart; " +
        "stage=completion request; body=empty; request ID=missing; runtime ID=present; " +
        "platform request ID=missing; content type=non-json; " +
        "response source=edge-runtime-response",
    );
  });

  it("reports an unreadable response body without losing the HTTP status", async () => {
    mocks.invoke.mockResolvedValue({
      data: null,
      error: Object.assign(new Error("Edge Function returned an error"), {
        name: "FunctionsHttpError",
        context: {
          status: 503,
          clone: () => {
            throw new Error("body is locked");
          },
        },
      }),
    });

    await expect(completeClipMultipart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "valid-session-token",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).rejects.toThrow(
      "Clip completion failed — HTTP 503; action=complete-clip-multipart; " +
        "stage=completion request; body=unreadable; request ID=missing; " +
        "runtime ID=missing; platform request ID=missing; content type=unknown; " +
        "response source=unattributed",
    );
  });

  it("redacts private object references from server error details", async () => {
    mocks.invoke.mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(new Response(JSON.stringify({
        error: "Cannot complete user/clip-video/file.mp4",
      }), { status: 503 })),
    });

    await expect(completeClipMultipart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "valid-session-token",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).rejects.toThrow("detail=Cannot complete [private value redacted]");
  });

  it("extracts status and body from a Response-like context across fetch realms", async () => {
    mocks.invoke.mockResolvedValue({
      data: null,
      error: Object.assign(new Error("Edge Function returned a non-2xx status code"), {
        name: "FunctionsHttpError",
        context: {
          status: 409,
          clone: () => ({
            text: async () => JSON.stringify({
              code: "MultipartConflict",
              message: "The upload session is no longer active.",
            }),
          }),
        },
      }),
    });

    await expect(completeClipMultipart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "valid-session-token",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).rejects.toThrow(
      "Clip completion failed — HTTP 409; action=complete-clip-multipart; " +
        "stage=completion request; body=available; request ID=missing; " +
        "runtime ID=missing; platform request ID=missing; content type=unknown; " +
        "response source=unattributed; " +
        "detail=MultipartConflict: The upload session is no longer active.",
    );
  });

  it("signs a part for the backend-issued key and uses the returned signed URL", async () => {
    const uploadUrl = signedPartUrl();
    mocks.invoke.mockResolvedValue({
      data: { uploadUrl, method: "PUT", partNumber: 1, expiresIn: 300 },
      error: null,
    });
    await expect(signClipMultipartPart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "123e4567-e89b-42d3-a456-426614174000",
      partNumber: 1,
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).resolves.toBe(uploadUrl);
    expect(mocks.invoke).toHaveBeenCalledWith("media-storage", {
      body: expect.objectContaining({
        action: "sign-clip-multipart-part",
        uploadKey: "user/clip-video/file.mp4",
        multipartUploadId: "multipart-id",
        partNumber: 1,
      }),
    });
  });

  it("uploads a bounded file range and reports real transport progress", async () => {
    const progress: number[] = [];
    await expect(uploadClipPart(validPartInput({
      onProgress: (sent) => progress.push(sent),
    }))).resolves.toBeUndefined();
    expect(mocks.readBytes).toHaveBeenCalledWith(3);
    expect(progress).toEqual([3]);
    expect(MockXMLHttpRequest.instances[0].body).toEqual(new Uint8Array([1, 2, 3]));
    expect(MockXMLHttpRequest.instances[0].timeout).toBe(5 * 60 * 1_000);
    expect(MockXMLHttpRequest.instances[0].method).toBe("PUT");
    expect(MockXMLHttpRequest.instances[0].headersAtSend).toEqual({
      "Content-Type": "application/octet-stream",
    });
  });

  it.each([
    [403, "<Error><Code>SignatureDoesNotMatch</Code><Message>Request expired</Message></Error>", "HTTP 403", "SignatureDoesNotMatch"],
    [400, "<Error><Code>InvalidPart</Code><Message>Part body invalid</Message></Error>", "HTTP 400", "InvalidPart"],
    [503, "<Error><Code>InternalError</Code><Message>R2 unavailable</Message></Error>", "HTTP 503", "InternalError"],
  ])("includes HTTP %i status and R2 XML error details", async (status, body, statusText, code) => {
    mocks.xhrStatus = status as number;
    mocks.statusText = status === 503 ? "Service Unavailable" : "Bad Request";
    mocks.responseText = body as string;
    await expect(uploadClipPart(validPartInput())).rejects.toThrow(
      new RegExp(`${statusText}.*R2 code ${code}`),
    );
  });

  it("reports native XHR onerror diagnostics without claiming the device is offline", async () => {
    mocks.xhrEvent = "error";
    mocks.xhrStatus = 0;
    mocks.statusText = "";
    mocks.responseText = "<Error><Code>NetworkError</Code><Message>https://account.r2.cloudflarestorage.com/?X-Amz-Signature=secret</Message></Error>";
    let failure: unknown;
    try {
      await uploadClipPart(validPartInput());
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    const failureMessage = failure instanceof Error ? failure.message : "";
    expect(failureMessage).toMatch(
      /native XHR network event \(does not establish that the device is offline\).*host=account\.r2\.cloudflarestorage\.com; status=0; readyState=4;.*timeout=false; timeoutMs=300000; bytes=3/,
    );
    expect(failureMessage).toMatch(/responseText=.*URL redacted/);
    expect(failureMessage).not.toContain("secret");
  });

  it("reports XHR timeout and unexpected abort separately", async () => {
    mocks.xhrEvent = "timeout";
    await expect(uploadClipPart(validPartInput())).rejects.toThrow(/native XHR timeout.*timeout=true/);
    mocks.xhrEvent = "abort";
    await expect(uploadClipPart(validPartInput())).rejects.toThrow(/native XHR aborted unexpectedly/);
  });

  it("rejects successful responses with missing or malformed ETags", async () => {
    mocks.etag = null;
    await expect(uploadClipPart(validPartInput())).rejects.toThrow(/missing or invalid ETag/);
    mocks.etag = "bad\r\netag";
    await expect(uploadClipPart(validPartInput())).rejects.toThrow(/missing or invalid ETag/);
  });

  it("rejects invalid part lengths before opening the network request", async () => {
    await expect(uploadClipPart(validPartInput({ length: 2 }))).rejects.toThrow(
      /does not match the expected multipart part length/,
    );
    expect(MockXMLHttpRequest.instances).toHaveLength(0);
  });

  it("reports local file read failures before any network request", async () => {
    mocks.readBytes.mockRejectedValueOnce(new Error("storage read failed"));
    await expect(uploadClipPart(validPartInput())).rejects.toThrow(
      /Could not read Clip part 1 \(3 bytes\): storage read failed/,
    );
    expect(MockXMLHttpRequest.instances).toHaveLength(0);
  });

  it("validates the R2 host, multipart identifiers, signing headers and expiry", async () => {
    await expect(uploadClipPart(validPartInput({
      uploadUrl: signedPartUrl({ hostname: "media.metoyouvibes.com" }),
    }))).rejects.toThrow(/unexpected R2 host/);
    await expect(uploadClipPart(validPartInput({
      uploadUrl: signedPartUrl({ partNumber: 2 }),
    }))).rejects.toThrow(/does not match part 1/);
    await expect(uploadClipPart(validPartInput({
      uploadUrl: signedPartUrl({ date: new Date(Date.now() - 10 * 60_000) }),
    }))).rejects.toThrow(/expired before part 1 started/);
  });

  it("completes and finalizes in order, returning only the stable public reference", async () => {
    const reference = "https://media.metoyouvibes.com/user/clip-video/file.mp4";
    mocks.invoke
      .mockResolvedValueOnce({ data: { completed: true }, error: null })
      .mockResolvedValueOnce({ data: { reference, publicUrl: reference }, error: null });
    await expect(completeClipMultipart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "123e4567-e89b-42d3-a456-426614174000",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).resolves.toBe(reference);
    expect(mocks.invoke.mock.calls.map(([_, request]) => request.body.action)).toEqual([
      "complete-clip-multipart",
      "finalize-upload",
    ]);
  });

  it.each([
    [400, "<Error><Code>InvalidPart</Code><Message>Part ETag did not match</Message></Error>", "InvalidPart"],
    [403, JSON.stringify({ code: "AccessDenied", message: "Session authorization failed" }), "AccessDenied"],
    [503, JSON.stringify({ error: "The media storage request could not be completed." }), "The media storage request could not be completed."],
  ])("exposes multipart completion HTTP %i with its sanitized body", async (status, body, expected) => {
    mocks.invoke.mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(new Response(body as string, { status: status as number })),
    });

    await expect(completeClipMultipart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "valid-session-token",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).rejects.toThrow(
      new RegExp(
        `Clip completion failed — HTTP ${status}; action=complete-clip-multipart; ` +
          `stage=completion request; body=available; .*detail=.*` +
          String(expected).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      ),
    );
    expect(mocks.invoke).toHaveBeenCalledOnce();
    expect(mocks.invoke.mock.calls[0][1].body.action).toBe("complete-clip-multipart");
  });

  it("distinguishes finalization HEAD-verification failures from completion failures", async () => {
    mocks.invoke
      .mockResolvedValueOnce({ data: { completed: true }, error: null })
      .mockResolvedValueOnce({
        data: null,
        error: new FunctionsHttpError(new Response(
          JSON.stringify({ error: "The uploaded object was not found." }),
          { status: 404, headers: { "content-type": "application/json" } },
        )),
      });

    await expect(completeClipMultipart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "valid-session-token",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).rejects.toThrow(
      "Clip object verification failed — HTTP 404; action=finalize-upload; " +
        "stage=object verification request; body=available; request ID=missing; " +
        "runtime ID=missing; platform request ID=missing; content type=json; " +
        "response source=json-response-without-handler-ID; " +
        "detail=The uploaded object was not found.",
    );
    expect(mocks.invoke.mock.calls.map(([_, request]) => request.body.action)).toEqual([
      "complete-clip-multipart",
      "finalize-upload",
    ]);
  });

  it("does not finalize if the multipart completion fails", async () => {
    mocks.invoke.mockRejectedValue(new Error("R2 completion failed"));
    await expect(completeClipMultipart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "123e4567-e89b-42d3-a456-426614174000",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 1,
    })).rejects.toThrow(
      "Clip completion failed — HTTP unavailable; action=complete-clip-multipart; " +
        "stage=completion request; body=unavailable; request ID=unavailable; " +
        "runtime ID=unavailable; platform request ID=unavailable; " +
        "response source=unattributed; error type=Error",
    );
    expect(mocks.invoke).toHaveBeenCalledOnce();
  });

  it("uses the authorized Edge Function abort operation", async () => {
    mocks.invoke.mockResolvedValue({ data: { aborted: true }, error: null });
    await expect(abortClipMultipart({
      objectKey: "user/clip-video/file.mp4",
      multipartUploadId: "multipart-id",
      sessionToken: "123e4567-e89b-42d3-a456-426614174000",
      contentType: "video/mp4",
      sizeBytes: 10,
      durationMs: 300_000,
    })).resolves.toBeUndefined();
    expect(mocks.invoke).toHaveBeenCalledWith("media-storage", {
      body: expect.objectContaining({ action: "abort-clip-multipart" }),
    });
  });
});
