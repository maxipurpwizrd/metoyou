import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deleteMedia: vi.fn(),
  downloadAsync: vi.fn(),
  from: vi.fn(),
  getNativePublicProfileById: vi.fn(),
  getInfoAsync: vi.fn(),
  invoke: vi.fn(),
  uploadPrivateMedia: vi.fn(),
}));

vi.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  deleteAsync: vi.fn(),
  downloadAsync: mocks.downloadAsync,
  getInfoAsync: mocks.getInfoAsync,
}));

vi.mock("./profile", () => ({
  getNativePublicProfileById: mocks.getNativePublicProfileById,
}));

vi.mock("./r2MediaUpload", () => ({
  deleteNativeR2Media: mocks.deleteMedia,
  uploadNativePrivateR2Media: mocks.uploadPrivateMedia,
}));

vi.mock("./supabase", () => ({
  nativeSupabase: {
    from: mocks.from,
    functions: { invoke: mocks.invoke },
  },
}));

import {
  cleanupUnreferencedNativeChatUpload,
  clearNativeChatMediaUrlCache,
  deleteNativeMessage,
  prepareNativeChatForwardUpload,
  resolveNativeChatMediaUrl,
  sendNativeMessage,
  uploadNativeChatAttachment,
  uploadNativeVoiceNote,
} from "./chat";

const conversationId = "9bcd308f-d11c-4c57-a88c-1a2e8de45bd0";
const messageId = "f20682b1-7060-411d-aa41-3635cc59fb31";
const ownerId = "70f6b8bf-7232-480e-9228-96aa87bc0749";
const privateReference =
  `r2-private://v1/${ownerId}/message-attachment/${conversationId}/123e4567-e89b-42d3-a456-426614174000.jpg`;

function makeReferenceQuery(response: { data: unknown[] | null; error: Error | null } = {
  data: [],
  error: null,
}) {
  const query = {
    contains: vi.fn(() => query),
    eq: vi.fn(() => query),
    limit: vi.fn(async () => response),
    select: vi.fn(() => query),
  };
  return query;
}

describe("Native private chat media", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNativeChatMediaUrlCache();
    mocks.getInfoAsync.mockResolvedValue({
      exists: true,
      isDirectory: false,
      size: 512,
    });
    mocks.downloadAsync.mockResolvedValue({ status: 200 });
    mocks.deleteMedia.mockResolvedValue(undefined);
  });

  it.each([
    ["image", "image/jpeg"],
    ["video", "video/mp4"],
    ["file", "application/pdf"],
  ] as const)("uploads a chat %s as a private message attachment", async (kind, mimeType) => {
    mocks.uploadPrivateMedia.mockResolvedValue(privateReference);
    const upload = await uploadNativeChatAttachment({
      uri: "file:///cache/attachment",
      name: `chat-attachment.${kind === "image" ? "jpg" : kind === "video" ? "mp4" : "pdf"}`,
      mimeType,
      size: 512,
      kind,
    }, conversationId);

    expect(mocks.uploadPrivateMedia).toHaveBeenCalledWith({
      category: "message-attachment",
      conversationId,
      uri: "file:///cache/attachment",
      contentType: mimeType,
      sizeBytes: 512,
    });
    if (kind === "image") expect(upload.imageUrl).toBe(privateReference);
    if (kind === "video") expect(upload.videoUrl).toBe(privateReference);
    if (kind === "file") {
      expect(upload.attachmentMetadata).toEqual({
        attachment_url: privateReference,
        attachment_name: "chat-attachment.pdf",
        attachment_mime_type: mimeType,
        attachment_size: 512,
      });
    }
  });

  it("uploads voice notes using the existing audio message field", async () => {
    mocks.uploadPrivateMedia.mockResolvedValue(privateReference);
    await expect(uploadNativeVoiceNote("file:///cache/voice.m4a", conversationId))
      .resolves.toBe(privateReference);
    expect(mocks.uploadPrivateMedia).toHaveBeenCalledWith({
      category: "message-attachment",
      conversationId,
      uri: "file:///cache/voice.m4a",
      contentType: "audio/mp4",
      sizeBytes: undefined,
    });
  });

  it("persists stable private references in the existing message columns and metadata", async () => {
    const inserted = {
      id: messageId,
      conversation_id: conversationId,
      sender_id: ownerId,
      text: null,
      image_url: privateReference,
      video_url: null,
      audio_url: null,
      created_at: new Date().toISOString(),
    };
    const messageQuery = {
      insert: vi.fn(() => ({
        select: vi.fn(() => ({
          single: vi.fn(async () => ({ data: inserted, error: null })),
        })),
      })),
    };
    const conversationQuery = {
      update: vi.fn(() => ({
        eq: vi.fn(async () => ({ error: null })),
      })),
    };
    mocks.from.mockImplementation((table: string) =>
      table === "messages" ? messageQuery : conversationQuery,
    );

    await sendNativeMessage(conversationId, ownerId, {
      upload: {
        imageUrl: privateReference,
        attachmentMetadata: { attachment_url: privateReference },
      },
    });
    expect(messageQuery.insert).toHaveBeenCalledWith(expect.objectContaining({
      image_url: privateReference,
      video_url: null,
      audio_url: null,
      metadata: { attachment_url: privateReference },
    }));
  });

  it("passes legacy Supabase chat URLs through and resolves private ones for the message", async () => {
    const legacy = "https://project.supabase.co/storage/v1/object/public/messages/old.jpg";
    await expect(resolveNativeChatMediaUrl(legacy, messageId, ownerId)).resolves.toBe(legacy);
    mocks.invoke.mockResolvedValue({
      data: {
        url: "https://signed.example.test/private",
        expiresIn: 300,
        expiresAt: Date.now() + 300_000,
      },
      error: null,
    });

    await expect(resolveNativeChatMediaUrl(privateReference, messageId, ownerId))
      .resolves.toBe("https://signed.example.test/private");
    expect(mocks.invoke).toHaveBeenCalledWith("media-storage", {
      body: {
        action: "resolve-private",
        reference: privateReference,
        resourceId: messageId,
      },
    });
  });

  it("deletes a newly uploaded reference after a failed insert only when no message references it", async () => {
    mocks.from.mockImplementation(() => makeReferenceQuery());
    mocks.deleteMedia.mockResolvedValue(undefined);

    await cleanupUnreferencedNativeChatUpload({
      imageUrl: privateReference,
      attachmentMetadata: { attachment_url: privateReference },
    }, conversationId);

    expect(mocks.from).toHaveBeenCalledTimes(4);
    expect(mocks.deleteMedia).toHaveBeenCalledOnce();
    expect(mocks.deleteMedia).toHaveBeenCalledWith(privateReference);
  });

  it("does not delete an attachment that is referenced by a message", async () => {
    mocks.from.mockImplementation(() => makeReferenceQuery({
      data: [{ id: messageId }],
      error: null,
    }));

    await cleanupUnreferencedNativeChatUpload({
      imageUrl: privateReference,
    }, conversationId);

    expect(mocks.deleteMedia).not.toHaveBeenCalled();
  });

  it("removes an unreferenced private R2 object only when its sender deletes the message", async () => {
    const deleteQuery = {
      delete: vi.fn(() => deleteQuery),
      eq: vi.fn(() => deleteQuery),
      select: vi.fn(async () => ({
        data: [{
          id: messageId,
          conversation_id: conversationId,
          image_url: privateReference,
          video_url: null,
          audio_url: null,
          metadata: null,
        }],
        error: null,
      })),
    };
    mocks.from
      .mockImplementationOnce(() => deleteQuery)
      .mockImplementation(() => makeReferenceQuery());

    await deleteNativeMessage(messageId, ownerId);

    expect(deleteQuery.eq).toHaveBeenNthCalledWith(1, "id", messageId);
    expect(deleteQuery.eq).toHaveBeenNthCalledWith(2, "sender_id", ownerId);
    expect(mocks.deleteMedia).toHaveBeenCalledWith(privateReference);
  });

  it("does not delete when the reference check fails", async () => {
    mocks.from.mockImplementation(() => makeReferenceQuery({
      data: null,
      error: new Error("Message lookup failed"),
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await cleanupUnreferencedNativeChatUpload({
      imageUrl: privateReference,
    }, conversationId);

    expect(mocks.deleteMedia).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("logs cleanup failure without disguising it as a successful deletion", async () => {
    mocks.from.mockImplementation(() => makeReferenceQuery());
    mocks.deleteMedia.mockRejectedValue(new Error("Delete failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await cleanupUnreferencedNativeChatUpload({
      imageUrl: privateReference,
    }, conversationId);

    expect(mocks.deleteMedia).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "Could not clean up an unsent private chat attachment.",
      "Error",
    );
    warn.mockRestore();
  });

  it("never tries to delete legacy Supabase media or references from another conversation", async () => {
    const legacy = "https://project.supabase.co/storage/v1/object/public/messages/old.jpg";
    await cleanupUnreferencedNativeChatUpload({ imageUrl: legacy }, conversationId);
    await cleanupUnreferencedNativeChatUpload({
      imageUrl: privateReference,
    }, messageId);
    expect(mocks.deleteMedia).not.toHaveBeenCalled();
  });

  it("copies a private attachment into the destination conversation when forwarding", async () => {
    const destinationConversationId = "f20682b1-7060-411d-aa41-3635cc59fb31";
    const forwardedReference =
      `r2-private://v1/${ownerId}/message-attachment/${destinationConversationId}/123e4567-e89b-42d3-a456-426614174000.jpg`;
    mocks.invoke.mockResolvedValue({
      data: {
        url: "https://signed.example.test/source",
        expiresIn: 300,
        expiresAt: Date.now() + 300_000,
      },
      error: null,
    });
    mocks.uploadPrivateMedia.mockResolvedValue(forwardedReference);

    await expect(prepareNativeChatForwardUpload({
      id: messageId,
      conversation_id: conversationId,
      sender_id: ownerId,
      image_url: privateReference,
      created_at: new Date().toISOString(),
    }, destinationConversationId, ownerId)).resolves.toMatchObject({
      imageUrl: forwardedReference,
    });

    expect(mocks.invoke).toHaveBeenCalledWith("media-storage", {
      body: {
        action: "resolve-private",
        reference: privateReference,
        resourceId: messageId,
      },
    });
    expect(mocks.uploadPrivateMedia).toHaveBeenCalledWith(expect.objectContaining({
      category: "message-attachment",
      conversationId: destinationConversationId,
      contentType: "image/jpeg",
      sizeBytes: 512,
    }));
  });

  it("forwards historical Supabase media unchanged", async () => {
    const legacy = "https://project.supabase.co/storage/v1/object/public/messages/old.jpg";
    await expect(prepareNativeChatForwardUpload({
      id: messageId,
      conversation_id: conversationId,
      sender_id: ownerId,
      image_url: legacy,
      created_at: new Date().toISOString(),
    }, "f20682b1-7060-411d-aa41-3635cc59fb31", ownerId))
      .resolves.toMatchObject({ imageUrl: legacy });
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.uploadPrivateMedia).not.toHaveBeenCalled();
  });
});
