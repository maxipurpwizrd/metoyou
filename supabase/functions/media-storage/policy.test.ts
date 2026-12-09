import { describe, expect, it, vi } from "vitest";
import {
  assertConversationMembership,
  assertMessageMediaAccess,
  assertOwnedMediaObject,
  assertSupportAttachmentAccess,
  assertClipMultipartIsEnabled,
  assertClipUploadSizeAllowed,
  expectedClipMultipartPartCount,
  CLIP_MULTIPART_PART_BYTES,
  MAX_CLIP_MULTIPART_PARTS,
  MAX_CLIP_VIDEO_BYTES,
  MAX_CLIP_DIRECT_UPLOAD_BYTES,
  DEFAULT_CLIP_UPLOAD_MAX_BYTES,
  createMediaObjectKey,
  createClipMultipartSessionToken,
  getMediaCategory,
  MEDIA_CATEGORIES,
  MediaPolicyError,
  normalizeAndValidateUpload,
  parseMediaObjectKey,
  rejectArbitraryTargetFields,
  resolveClipUploadMaxBytes,
  resolveClipUploadSettings,
  validateFinalizedUpload,
  validateClipMultipartParts,
  verifyClipMultipartSessionToken,
} from "./policy";

const userId = "70f6b8bf-7232-480e-9228-96aa87bc0749";
const resourceId = "f20682b1-7060-411d-aa41-3635cc59fb31";

describe("media storage policy", () => {
  it("keeps the default limit and direct cutoff aligned when multipart is unset", () => {
    expect(resolveClipUploadSettings(undefined, undefined)).toEqual({
      maxUploadBytes: 20_000_000,
      directUploadMaxBytes: 20_000_000,
      multipartEnabled: false,
    });
  });

  it("caps disabled-multipart policy at the single-PUT service limit", () => {
    expect(resolveClipUploadSettings("50000000", undefined)).toEqual({
      maxUploadBytes: 50_000_000,
      directUploadMaxBytes: 50_000_000,
      multipartEnabled: false,
    });
    expect(resolveClipUploadSettings(String(MAX_CLIP_VIDEO_BYTES), undefined)).toEqual({
      maxUploadBytes: MAX_CLIP_DIRECT_UPLOAD_BYTES,
      directUploadMaxBytes: MAX_CLIP_DIRECT_UPLOAD_BYTES,
      multipartEnabled: false,
    });
    expect(MAX_CLIP_DIRECT_UPLOAD_BYTES).toBe(5 * 1024 ** 3 - 5 * 1024 ** 2);
  });

  it("keeps the configured total cap and 20 MB direct cutoff when multipart is enabled", () => {
    expect(resolveClipUploadSettings("50000000", "true")).toEqual({
      maxUploadBytes: 50_000_000,
      directUploadMaxBytes: 20_000_000,
      multipartEnabled: true,
    });
  });

  it("rejects direct signing above the effective limit while preserving multipart capacity", () => {
    const directOnly = resolveClipUploadSettings("50000000", undefined);
    expect(() => assertClipUploadSizeAllowed(50_000_000, directOnly.directUploadMaxBytes))
      .not.toThrow();
    expect(() => assertClipUploadSizeAllowed(50_000_001, directOnly.directUploadMaxBytes))
      .toThrow(expect.objectContaining({ status: 413 }));

    const multipart = resolveClipUploadSettings("50000000", "true");
    expect(() => assertClipUploadSizeAllowed(20_000_001, multipart.maxUploadBytes))
      .not.toThrow();
    expect(() => assertClipUploadSizeAllowed(20_000_001, multipart.directUploadMaxBytes))
      .toThrow(expect.objectContaining({ status: 413 }));
  });

  it("rejects multipart actions through the shared disabled-mode guard", () => {
    expect(() => assertClipMultipartIsEnabled(false))
      .toThrow(expect.objectContaining({ status: 403 }));
    expect(() => assertClipMultipartIsEnabled(true)).not.toThrow();
  });

  it("uses a configurable Clip upload limit and enforces it without changing other media policies", () => {
    expect(DEFAULT_CLIP_UPLOAD_MAX_BYTES).toBe(20_000_000);
    expect(resolveClipUploadMaxBytes(undefined)).toBe(20_000_000);
    expect(resolveClipUploadMaxBytes(" 25000000 ")).toBe(25_000_000);
    expect(() => resolveClipUploadMaxBytes("0")).toThrow(/positive whole number/);
    expect(() => resolveClipUploadMaxBytes(String(MAX_CLIP_VIDEO_BYTES + 1)))
      .toThrow(/supported Clip size range/);
    expect(() => assertClipUploadSizeAllowed(19_999_999, 20_000_000)).not.toThrow();
    expect(() => assertClipUploadSizeAllowed(20_000_000, 20_000_000)).not.toThrow();
    expect(() => assertClipUploadSizeAllowed(20_000_001, 20_000_000))
      .toThrow(expect.objectContaining({ status: 413 }));
    expect(MEDIA_CATEGORIES["post-image"].maxBytes).toBe(5 * 1024 * 1024);
  });

  it("binds Clip multipart sessions to the owner, key, upload ID and declared upload", async () => {
    const token = await createClipMultipartSessionToken({
      secret: "test-r2-secret",
      userId,
      objectKey: `${userId}/clip-video/clip.mp4`,
      multipartUploadId: "server-multipart-id",
      contentType: "video/mp4",
      sizeBytes: 100 * 1024 * 1024,
      durationMs: 300_000,
    });
    await expect(verifyClipMultipartSessionToken({
      secret: "test-r2-secret",
      token,
      userId,
      objectKey: `${userId}/clip-video/clip.mp4`,
      multipartUploadId: "server-multipart-id",
      contentType: "video/mp4",
      sizeBytes: 100 * 1024 * 1024,
      durationMs: 300_000,
    })).resolves.toBeUndefined();
    await expect(verifyClipMultipartSessionToken({
      secret: "test-r2-secret",
      token,
      userId: resourceId,
      objectKey: `${resourceId}/clip-video/clip.mp4`,
      multipartUploadId: "server-multipart-id",
      contentType: "video/mp4",
      sizeBytes: 100 * 1024 * 1024,
      durationMs: 300_000,
    })).rejects.toBeInstanceOf(MediaPolicyError);
  });

  it("rejects arbitrary bucket names and object targets", () => {
    expect(() => rejectArbitraryTargetFields({ bucket: "private" })).toThrow(
      /server controlled/,
    );
    expect(() => rejectArbitraryTargetFields({ bucketName: "private" })).toThrow(
      /server controlled/,
    );
    expect(() => rejectArbitraryTargetFields({ objectKey: "other/user/file.jpg" })).toThrow(
      /server controlled/,
    );
  });

  it("maps categories only and rejects unknown categories", () => {
    expect(getMediaCategory("post-image")).toBe("post-image");
    expect(() => getMediaCategory("arbitrary-bucket")).toThrow(/category/i);
  });

  it("validates known media MIME and byte-size policies", () => {
    expect(MAX_CLIP_VIDEO_BYTES).toBe(CLIP_MULTIPART_PART_BYTES * MAX_CLIP_MULTIPART_PARTS);
    expect(normalizeAndValidateUpload("clip-video", "video/mp4", 100 * 1024 * 1024, 5 * 60 * 1000))
      .toEqual({ contentType: "video/mp4", sizeBytes: 100 * 1024 * 1024 });
    expect(() => normalizeAndValidateUpload("clip-video", "video/mp4", MAX_CLIP_VIDEO_BYTES + 1, 5 * 60 * 1000))
      .toThrow(/File size/);
    expect(() => normalizeAndValidateUpload("clip-video", "video/mp4", 100, 0))
      .toThrow(/positive/);
    expect(() => normalizeAndValidateUpload("post-image", "image/svg+xml", 100))
      .toThrow(/Content type/);
  });

  it("validates Clip multipart part count, exact byte ranges, and the final short part", () => {
    expect(expectedClipMultipartPartCount(CLIP_MULTIPART_PART_BYTES + 7)).toBe(2);
    expect(validateClipMultipartParts(CLIP_MULTIPART_PART_BYTES + 7, [
      { PartNumber: 1, Size: CLIP_MULTIPART_PART_BYTES, ETag: '"part-1"' },
      { PartNumber: 2, Size: 7, ETag: '"part-2"' },
    ])).toEqual([
      { PartNumber: 1, ETag: '"part-1"' },
      { PartNumber: 2, ETag: '"part-2"' },
    ]);
    expect(() => validateClipMultipartParts(CLIP_MULTIPART_PART_BYTES + 7, [
      { PartNumber: 1, Size: CLIP_MULTIPART_PART_BYTES - 1, ETag: '"part-1"' },
      { PartNumber: 2, Size: 8, ETag: '"part-2"' },
    ])).toThrow(/invalid Clip part/);
    expect(() => validateClipMultipartParts(CLIP_MULTIPART_PART_BYTES + 7, [
      { PartNumber: 1, Size: CLIP_MULTIPART_PART_BYTES, ETag: '"part-1"' },
    ])).toThrow(/missing one or more/);
  });

  it("keeps all chat attachment types private and enforces the 25 MiB limit", () => {
    for (const contentType of [
      "image/jpeg",
      "video/mp4",
      "application/pdf",
      "audio/mp4",
    ]) {
      expect(normalizeAndValidateUpload("message-attachment", contentType, 25 * 1024 * 1024))
        .toEqual({ contentType, sizeBytes: 25 * 1024 * 1024 });
    }
    expect(MEDIA_CATEGORIES["message-attachment"].access).toBe("private");
    expect(() => normalizeAndValidateUpload(
      "message-attachment",
      "application/pdf",
      25 * 1024 * 1024 + 1,
    )).toThrow(/File size/);
  });

  it("finalizes only when R2 metadata matches the validated upload declaration", async () => {
    const deleteInvalidObject = vi.fn(async () => {});
    await expect(validateFinalizedUpload({
      category: "post-image",
      expectedContentType: "image/jpeg",
      expectedSizeBytes: 512,
      actualContentType: "image/jpeg",
      actualSizeBytes: 512,
      deleteInvalidObject,
    })).resolves.toEqual({ contentType: "image/jpeg", sizeBytes: 512 });
    expect(deleteInvalidObject).not.toHaveBeenCalled();
  });

  it("deletes an uploaded object whose actual MIME type or size is invalid", async () => {
    const deleteInvalidObject = vi.fn(async () => {});
    await expect(validateFinalizedUpload({
      category: "post-image",
      expectedContentType: "image/jpeg",
      expectedSizeBytes: 512,
      actualContentType: "image/svg+xml",
      actualSizeBytes: 512,
      deleteInvalidObject,
    })).rejects.toMatchObject({ status: 422 });
    expect(deleteInvalidObject).toHaveBeenCalledOnce();
  });

  it("rejects Clip finalization when R2 HEAD size differs from the declared size", async () => {
    const deleteInvalidObject = vi.fn(async () => {});
    await expect(validateFinalizedUpload({
      category: "clip-video",
      expectedContentType: "video/mp4",
      expectedSizeBytes: 20_000_000,
      actualContentType: "video/mp4",
      actualSizeBytes: 20_000_001,
      durationMs: 300_000,
      deleteInvalidObject,
    })).rejects.toMatchObject({ status: 422 });
    expect(deleteInvalidObject).toHaveBeenCalledOnce();
  });

  it("does not claim invalid uploads were removed if R2 deletion fails", async () => {
    await expect(validateFinalizedUpload({
      category: "post-image",
      expectedContentType: "image/jpeg",
      expectedSizeBytes: 512,
      actualContentType: "image/jpeg",
      actualSizeBytes: 513,
      deleteInvalidObject: async () => {
        throw new Error("R2 delete failed");
      },
    })).rejects.toMatchObject({ status: 503 });
  });

  it("does not delete an object when the finalization declaration is invalid", async () => {
    const deleteInvalidObject = vi.fn(async () => {});
    await expect(validateFinalizedUpload({
      category: "post-image",
      expectedContentType: "image/svg+xml",
      expectedSizeBytes: 512,
      actualContentType: "image/jpeg",
      actualSizeBytes: 512,
      deleteInvalidObject,
    })).rejects.toBeInstanceOf(MediaPolicyError);
    expect(deleteInvalidObject).not.toHaveBeenCalled();
  });

  it("generates owner-scoped keys and rejects another user's key for deletion", () => {
    const objectKey = createMediaObjectKey({
      userId,
      category: "post-image",
      contentType: "image/jpeg",
    });
    expect(parseMediaObjectKey(objectKey)).toMatchObject({
      ownerId: userId,
      category: "post-image",
      access: "public",
    });
    expect(() => assertOwnedMediaObject(objectKey, resourceId)).toThrow(
      /not authorized/,
    );
    expect(() => assertOwnedMediaObject(
      `${userId}/post-image/../another.jpg`,
      userId,
    )).toThrow(/Invalid media object key/);
  });

  it("requires an authenticated conversation membership check", async () => {
    const isMember = vi.fn(async (requestUserId: string) => requestUserId === userId);
    await expect(assertConversationMembership(userId, resourceId, isMember)).resolves.toBeUndefined();
    expect(isMember).toHaveBeenCalledWith(userId, resourceId);
    await expect(assertConversationMembership(
      userId,
      resourceId,
      async () => false,
    )).rejects.toBeInstanceOf(MediaPolicyError);
  });

  it("requires the referenced message, sender ownership, and conversation membership", async () => {
    const conversationId = resourceId;
    const objectKey = `${userId}/message-attachment/${conversationId}/123e4567-e89b-42d3-a456-426614174000.jpg`;
    const referenceMatchesMessage = vi.fn(async () => true);
    const isConversationMember = vi.fn(async () => true);

    await expect(assertMessageMediaAccess({
      userId,
      messageId: "9bcd308f-d11c-4c57-a88c-1a2e8de45bd0",
      conversationId,
      objectKey,
      senderId: userId,
      referenceMatchesMessage,
      isConversationMember,
    })).resolves.toBeUndefined();
    expect(isConversationMember).toHaveBeenCalledWith(userId, conversationId);

    await expect(assertMessageMediaAccess({
      userId,
      messageId: "9bcd308f-d11c-4c57-a88c-1a2e8de45bd0",
      conversationId,
      objectKey,
      senderId: resourceId,
      referenceMatchesMessage,
      isConversationMember,
    })).rejects.toThrow(/not authorized/);
    await expect(assertMessageMediaAccess({
      userId,
      messageId: "9bcd308f-d11c-4c57-a88c-1a2e8de45bd0",
      conversationId,
      objectKey,
      senderId: userId,
      referenceMatchesMessage: async () => false,
      isConversationMember,
    })).rejects.toThrow(/not part of the requested message/);
  });

  it("requires ticket ownership and an exact attachment record for support media", async () => {
    const objectKey = `${userId}/support-attachment/${resourceId}/123e4567-e89b-42d3-a456-426614174000.pdf`;
    const ownsTicket = vi.fn(async () => true);
    const attachmentExists = vi.fn(async () => true);
    await expect(assertSupportAttachmentAccess({
      userId,
      ticketId: resourceId,
      objectKey,
      ownsTicket,
      attachmentExists,
    })).resolves.toBeUndefined();
    expect(ownsTicket).toHaveBeenCalledWith(userId, resourceId);
    expect(attachmentExists).toHaveBeenCalledWith(resourceId, userId, objectKey);

    await expect(assertSupportAttachmentAccess({
      userId,
      ticketId: resourceId,
      objectKey,
      ownsTicket: async () => false,
      attachmentExists,
    })).rejects.toThrow(/Support ticket access/);

    await expect(assertSupportAttachmentAccess({
      userId,
      ticketId: resourceId,
      objectKey,
      ownsTicket: async () => true,
      attachmentExists: async () => false,
    })).rejects.toThrow(/not attached/);
  });

  it("rejects malformed private keys and requires correct category/resource ownership", () => {
    const key = `${userId}/message-attachment/${resourceId}/123e4567-e89b-42d3-a456-426614174000.jpg`;
    expect(assertOwnedMediaObject(key, userId, "message-attachment", resourceId).access)
      .toBe("private");
    expect(() => assertOwnedMediaObject(key, userId, "support-attachment", resourceId))
      .toThrow(/not authorized/);
    expect(() => assertOwnedMediaObject(key, resourceId, "message-attachment", resourceId))
      .toThrow(/not authorized/);
  });
});
