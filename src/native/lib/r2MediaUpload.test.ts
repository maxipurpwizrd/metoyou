import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deleteAsync: vi.fn(),
  getInfoAsync: vi.fn(),
  getSession: vi.fn(),
  invoke: vi.fn(),
  uploadAsync: vi.fn(),
  writeAsStringAsync: vi.fn(),
}));

vi.mock("expo-file-system/legacy", () => ({
  EncodingType: { Base64: "base64" },
  FileSystemUploadType: { BINARY_CONTENT: 0 },
  cacheDirectory: "file:///cache/",
  deleteAsync: mocks.deleteAsync,
  getInfoAsync: mocks.getInfoAsync,
  uploadAsync: mocks.uploadAsync,
  writeAsStringAsync: mocks.writeAsStringAsync,
}));

vi.mock("./supabase", () => ({
  nativeSupabase: {
    auth: { getSession: mocks.getSession },
    functions: { invoke: mocks.invoke },
  },
}));

import {
  deleteNativeR2Media,
  getNativePublicMediaCategory,
  uploadNativePrivateR2Media,
  uploadNativeR2Media,
} from "./r2MediaUpload";

describe("Native R2 public media upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({
      data: {
        session: {
          access_token: "test-session",
          user: { id: "70f6b8bf-7232-480e-9228-96aa87bc0749" },
        },
      },
      error: null,
    });
    mocks.getInfoAsync.mockResolvedValue({
      exists: true,
      isDirectory: false,
      size: 512,
      uri: "file:///cache/test.tmp",
    });
    mocks.deleteAsync.mockResolvedValue(undefined);
    mocks.writeAsStringAsync.mockResolvedValue(undefined);
  });

  it("maps public upload categories without substituting private categories", () => {
    expect(getNativePublicMediaCategory("profile-image")).toBe("profile-image");
    expect(getNativePublicMediaCategory("profile-original")).toBe("profile-original");
    expect(getNativePublicMediaCategory("vibespro-portrait")).toBe("vibespro-portrait");
    expect(getNativePublicMediaCategory("post-image")).toBe("post-image");
    expect(getNativePublicMediaCategory("post-audio")).toBe("post-audio");
    expect(getNativePublicMediaCategory("story-image")).toBe("story-image");
    expect(getNativePublicMediaCategory("flick-image")).toBe("flick-image");
  });

  it("sends an authenticated create PUT then finalizes and returns the public URL", async () => {
    mocks.invoke
      .mockResolvedValueOnce({
        data: {
          uploadId: "owner/post-image/123e4567-e89b-42d3-a456-426614174000.jpg",
          uploadUrl: "https://r2.example.test/signed",
          method: "PUT",
          expiresIn: 300,
          sizeBytes: 512,
          contentType: "image/jpeg",
          requiredHeaders: {
            "Content-Type": "image/jpeg",
            "If-None-Match": "*",
          },
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: {
          reference: "https://media.metoyouvibes.com/owner/post-image/file.jpg",
          publicUrl: "https://media.metoyouvibes.com/owner/post-image/file.jpg",
        },
        error: null,
      });
    mocks.uploadAsync.mockResolvedValue({ status: 200, body: "" });

    await expect(uploadNativeR2Media({
      category: "post-image",
      contentType: "image/jpeg",
      uri: "file:///cache/photo.jpg",
      sizeBytes: 512,
    })).resolves.toBe(
      "https://media.metoyouvibes.com/owner/post-image/file.jpg",
    );

    expect(mocks.invoke).toHaveBeenNthCalledWith(1, "media-storage", {
      body: {
        action: "create-upload",
        category: "post-image",
        contentType: "image/jpeg",
        sizeBytes: 512,
      },
    });
    expect(mocks.uploadAsync).toHaveBeenCalledWith(
      "https://r2.example.test/signed",
      "file:///cache/photo.jpg",
      expect.objectContaining({
        httpMethod: "PUT",
        headers: expect.objectContaining({
          "Content-Type": "image/jpeg",
          "Content-Length": "512",
          "If-None-Match": "*",
        }),
      }),
    );
    expect(mocks.invoke).toHaveBeenNthCalledWith(2, "media-storage", {
      body: {
        action: "finalize-upload",
        uploadId: "owner/post-image/123e4567-e89b-42d3-a456-426614174000.jpg",
        contentType: "image/jpeg",
        sizeBytes: 512,
      },
    });
  });

  it.each([
    ["image/jpeg", "image/jpeg"],
    ["video/mp4", "video/mp4"],
    ["application/pdf", "application/pdf"],
    ["audio/mp4", "audio/mp4"],
  ])("uploads private chat media with the message category for %s", async (contentType) => {
    const conversationId = "9bcd308f-d11c-4c57-a88c-1a2e8de45bd0";
    const uploadId = `70f6b8bf-7232-480e-9228-96aa87bc0749/message-attachment/${conversationId}/123e4567-e89b-42d3-a456-426614174000.bin`;
    const reference = `r2-private://v1/${uploadId}`;
    mocks.invoke
      .mockResolvedValueOnce({
        data: {
          uploadId,
          uploadUrl: "https://r2.example.test/signed",
          method: "PUT",
          expiresIn: 300,
          sizeBytes: 512,
          contentType,
          requiredHeaders: {
            "Content-Type": contentType,
            "If-None-Match": "*",
          },
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { reference, publicUrl: null },
        error: null,
      });
    mocks.uploadAsync.mockResolvedValue({ status: 200, body: "" });

    await expect(uploadNativePrivateR2Media({
      category: "message-attachment",
      conversationId,
      contentType,
      uri: "file:///cache/attachment.bin",
      sizeBytes: 512,
    })).resolves.toBe(reference);

    expect(mocks.getSession).toHaveBeenCalledOnce();
    expect(mocks.invoke).toHaveBeenNthCalledWith(1, "media-storage", {
      body: {
        action: "create-upload",
        category: "message-attachment",
        conversationId,
        contentType,
        sizeBytes: 512,
      },
    });
    expect(mocks.uploadAsync).toHaveBeenCalledWith(
      "https://r2.example.test/signed",
      "file:///cache/attachment.bin",
      expect.objectContaining({
        httpMethod: "PUT",
        headers: expect.objectContaining({
          "Content-Type": contentType,
          "Content-Length": "512",
          "If-None-Match": "*",
        }),
      }),
    );
    expect(mocks.invoke).toHaveBeenNthCalledWith(2, "media-storage", {
      body: {
        action: "finalize-upload",
        uploadId,
        contentType,
        sizeBytes: 512,
      },
    });
  });

  it("cleans up after a failed private PUT without finalizing", async () => {
    mocks.invoke.mockResolvedValueOnce({
      data: {
        uploadId: "70f6b8bf-7232-480e-9228-96aa87bc0749/message-attachment/9bcd308f-d11c-4c57-a88c-1a2e8de45bd0/123e4567-e89b-42d3-a456-426614174000.jpg",
        uploadUrl: "https://r2.example.test/signed",
        method: "PUT",
        expiresIn: 300,
        sizeBytes: 512,
        contentType: "image/jpeg",
        requiredHeaders: {
          "Content-Type": "image/jpeg",
          "If-None-Match": "*",
        },
      },
      error: null,
    }).mockResolvedValueOnce({ data: { deleted: true }, error: null });
    mocks.uploadAsync.mockResolvedValue({ status: 412, body: "Precondition Failed" });

    await expect(uploadNativePrivateR2Media({
      category: "message-attachment",
      conversationId: "9bcd308f-d11c-4c57-a88c-1a2e8de45bd0",
      contentType: "image/jpeg",
      uri: "file:///cache/photo.jpg",
      sizeBytes: 512,
    })).rejects.toThrow(/already exists|rejected/i);
    expect(mocks.invoke).toHaveBeenNthCalledWith(2, "media-storage", {
      body: {
        action: "delete",
        reference: "r2-private://v1/70f6b8bf-7232-480e-9228-96aa87bc0749/message-attachment/9bcd308f-d11c-4c57-a88c-1a2e8de45bd0/123e4567-e89b-42d3-a456-426614174000.jpg",
      },
    });
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });

  it("cleans up private R2 media when finalization fails and preserves that error", async () => {
    const uploadId = "70f6b8bf-7232-480e-9228-96aa87bc0749/message-attachment/9bcd308f-d11c-4c57-a88c-1a2e8de45bd0/123e4567-e89b-42d3-a456-426614174000.jpg";
    const originalError = new Error("Finalization failed");
    mocks.invoke
      .mockResolvedValueOnce({
        data: {
          uploadId,
          uploadUrl: "https://r2.example.test/signed",
          method: "PUT",
          expiresIn: 300,
          sizeBytes: 512,
          contentType: "image/jpeg",
          requiredHeaders: {
            "Content-Type": "image/jpeg",
            "If-None-Match": "*",
          },
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: null, error: originalError })
      .mockResolvedValueOnce({ data: { deleted: true }, error: null });
    mocks.uploadAsync.mockResolvedValue({ status: 200, body: "" });

    await expect(uploadNativePrivateR2Media({
      category: "message-attachment",
      conversationId: "9bcd308f-d11c-4c57-a88c-1a2e8de45bd0",
      contentType: "image/jpeg",
      uri: "file:///cache/photo.jpg",
      sizeBytes: 512,
    })).rejects.toBe(originalError);

    expect(mocks.invoke).toHaveBeenNthCalledWith(3, "media-storage", {
      body: {
        action: "delete",
        reference: `r2-private://v1/${uploadId}`,
      },
    });
  });

  it("reports failed private cleanup without replacing the upload failure", async () => {
    const uploadId = "70f6b8bf-7232-480e-9228-96aa87bc0749/message-attachment/9bcd308f-d11c-4c57-a88c-1a2e8de45bd0/123e4567-e89b-42d3-a456-426614174000.jpg";
    mocks.invoke
      .mockResolvedValueOnce({
        data: {
          uploadId,
          uploadUrl: "https://r2.example.test/signed",
          method: "PUT",
          expiresIn: 300,
          sizeBytes: 512,
          contentType: "image/jpeg",
          requiredHeaders: {
            "Content-Type": "image/jpeg",
            "If-None-Match": "*",
          },
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: { deleted: false }, error: null });
    mocks.uploadAsync.mockResolvedValue({ status: 500, body: "Upload failed" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(uploadNativePrivateR2Media({
      category: "message-attachment",
      conversationId: "9bcd308f-d11c-4c57-a88c-1a2e8de45bd0",
      contentType: "image/jpeg",
      uri: "file:///cache/photo.jpg",
      sizeBytes: 512,
    })).rejects.toThrow("The media upload failed (500).");

    expect(warn).toHaveBeenCalledWith(
      "Could not clean up the R2 upload after the PUT failed.",
      "Error",
    );
    warn.mockRestore();
  });

  it("does not upload when the server omits a required signed header", async () => {
    mocks.invoke.mockResolvedValueOnce({
      data: {
        uploadId: "owner/post-image/file.jpg",
        uploadUrl: "https://r2.example.test/signed",
        method: "PUT",
        expiresIn: 300,
        sizeBytes: 512,
        contentType: "image/jpeg",
        requiredHeaders: { "Content-Type": "image/jpeg" },
      },
      error: null,
    });

    await expect(uploadNativeR2Media({
      category: "post-image",
      contentType: "image/jpeg",
      uri: "file:///cache/photo.jpg",
      sizeBytes: 512,
    })).rejects.toThrow(/incomplete signed headers/i);
    expect(mocks.uploadAsync).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledOnce();
  });

  it("cleans up R2 if finalization fails", async () => {
    mocks.invoke
      .mockResolvedValueOnce({
        data: {
          uploadId: "owner/post-image/file.jpg",
          uploadUrl: "https://r2.example.test/signed",
          method: "PUT",
          expiresIn: 300,
          sizeBytes: 512,
          contentType: "image/jpeg",
          requiredHeaders: {
            "Content-Type": "image/jpeg",
            "If-None-Match": "*",
          },
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: null, error: new Error("Finalization failed") })
      .mockResolvedValueOnce({ data: { deleted: true }, error: null });
    mocks.uploadAsync.mockResolvedValue({ status: 200, body: "" });

    await expect(uploadNativeR2Media({
      category: "post-image",
      contentType: "image/jpeg",
      uri: "file:///cache/photo.jpg",
      sizeBytes: 512,
    })).rejects.toThrow("Finalization failed");

    expect(mocks.invoke).toHaveBeenNthCalledWith(3, "media-storage", {
      body: {
        action: "delete",
        reference: "https://media.metoyouvibes.com/owner/post-image/file.jpg",
      },
    });
  });

  it("preserves a database-write caller error when R2 cleanup is used separately", async () => {
    mocks.invoke.mockResolvedValue({ data: { deleted: true }, error: null });
    await deleteNativeR2Media(
      "https://media.metoyouvibes.com/owner/post-image/file.jpg",
    );
    expect(mocks.invoke).toHaveBeenCalledWith("media-storage", {
      body: {
        action: "delete",
        reference: "https://media.metoyouvibes.com/owner/post-image/file.jpg",
      },
    });
  });

  it("requires an authenticated session before deletion", async () => {
    mocks.getSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });

    await expect(deleteNativeR2Media(
      "r2-private://v1/70f6b8bf-7232-480e-9228-96aa87bc0749/message-attachment/9bcd308f-d11c-4c57-a88c-1a2e8de45bd0/123e4567-e89b-42d3-a456-426614174000.jpg",
    ))
      .rejects.toThrow(/authentication is required/i);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});
