import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fileBytes: vi.fn(),
  from: vi.fn(),
  getPublicUrl: vi.fn(),
  getUser: vi.fn(),
  insert: vi.fn(),
  manipulate: vi.fn(),
  maybeSingle: vi.fn(),
  remove: vi.fn(),
  select: vi.fn(),
  storageFrom: vi.fn(),
  upload: vi.fn(),
  uploadNativeR2Media: vi.fn(),
  deleteNativeR2Media: vi.fn(),
}));

vi.mock("expo-file-system", () => ({
  File: class {
    async bytes() {
      return mocks.fileBytes();
    }
  },
}));

vi.mock("expo-image-manipulator", () => ({
  manipulateAsync: mocks.manipulate,
  SaveFormat: { JPEG: "jpeg" },
}));

vi.mock("./supabase", () => ({
  nativeSupabase: {
    auth: { getUser: mocks.getUser },
    from: mocks.from,
    storage: { from: mocks.storageFrom },
  },
}));

vi.mock("./r2MediaUpload", () => ({
  uploadNativeR2Media: mocks.uploadNativeR2Media,
  deleteNativeR2Media: mocks.deleteNativeR2Media,
}));

import {
  ClipPostWriteUncertainError,
  createNativeClipPost,
  publishNativeSurfacePost,
} from "./surfacePosts";

function flickInput() {
  return {
    authorId: "flicks-user",
    asset: {
      uri: "file:///source/photo.jpg",
      type: "image" as const,
      fileName: "photo.jpg",
      fileSize: null,
      width: 1200,
      height: 1600,
      duration: 0,
    },
    surface: "flicks" as const,
    text: "A caption",
  };
}

describe("Flick publishing upload cleanup", () => {
  const postQuery = {
    eq: vi.fn(),
    maybeSingle: mocks.maybeSingle,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user: { id: "flicks-user" } }, error: null });
    mocks.manipulate.mockResolvedValue({ uri: "file:///optimized/photo.jpg" });
    mocks.fileBytes.mockResolvedValue(new Uint8Array([1, 2, 3]));
    mocks.upload.mockResolvedValue({ error: null });
    mocks.remove.mockResolvedValue({ error: null });
    mocks.getPublicUrl.mockReturnValue({ data: { publicUrl: "https://example.test/photo.jpg" } });
    mocks.insert.mockResolvedValue({ error: null });
    mocks.uploadNativeR2Media.mockResolvedValue(
      "https://media.metoyouvibes.com/flicks-user/flick-image/photo.jpg",
    );
    mocks.deleteNativeR2Media.mockResolvedValue(undefined);
    mocks.storageFrom.mockReturnValue({
      getPublicUrl: mocks.getPublicUrl,
      remove: mocks.remove,
      upload: mocks.upload,
    });
    postQuery.eq.mockReturnValue(postQuery);
    mocks.select.mockReturnValue(postQuery);
    mocks.maybeSingle.mockResolvedValue({ data: null, error: null });
    mocks.from.mockReturnValue({
      insert: mocks.insert,
      select: mocks.select,
    });
  });

  it("removes uploaded photo media when creating the post fails", async () => {
    const postError = new Error("Post creation failed");
    mocks.insert.mockResolvedValue({ error: postError });

    await expect(publishNativeSurfacePost(flickInput())).rejects.toBe(postError);

    expect(mocks.uploadNativeR2Media).toHaveBeenCalledWith(expect.objectContaining({
      category: "flick-image",
      contentType: "image/jpeg",
      uri: "file:///optimized/photo.jpg",
    }));
    expect(mocks.deleteNativeR2Media).toHaveBeenCalledWith(
      "https://media.metoyouvibes.com/flicks-user/flick-image/photo.jpg",
    );
  });

  it("uploads the optimized image and creates a Flick post with the existing media contract", async () => {
    await publishNativeSurfacePost(flickInput());

    expect(mocks.manipulate).toHaveBeenCalledWith(
      "file:///source/photo.jpg",
      [{ resize: { width: 1200 } }],
      { compress: 0.88, format: "jpeg" },
    );
    expect(mocks.uploadNativeR2Media).toHaveBeenCalledWith(expect.objectContaining({
      category: "flick-image",
      contentType: "image/jpeg",
      uri: "file:///optimized/photo.jpg",
    }));
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({
      author_id: "flicks-user",
      text: "A caption",
      image_url: "https://media.metoyouvibes.com/flicks-user/flick-image/photo.jpg",
      image_original_url: "https://media.metoyouvibes.com/flicks-user/flick-image/photo.jpg",
      video_url: null,
      audio_url: null,
      media_type: "image",
      highlighted: false,
    }));
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("does not attempt remote cleanup when the photo upload itself fails", async () => {
    mocks.uploadNativeR2Media.mockRejectedValue(new Error("Upload failed"));

    await expect(publishNativeSurfacePost(flickInput())).rejects.toThrow("Upload failed");

    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("creates a Clip post with the existing video column contract", async () => {
    await createNativeClipPost({
      authorId: "flicks-user",
      caption: "",
      videoUrl: "https://media.metoyouvibes.com/user/clip-video/file.mp4",
    });

    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({
      author_id: "flicks-user",
      text: null,
      image_url: null,
      image_original_url: null,
      video_url: "https://media.metoyouvibes.com/user/clip-video/file.mp4",
      audio_url: null,
      media_type: "video",
      highlighted: false,
    }));
  });

  it("does not create duplicate Clip posts after recovery", async () => {
    mocks.maybeSingle.mockResolvedValueOnce({
      data: { id: "existing-post" },
      error: null,
    });
    await createNativeClipPost({
      authorId: "flicks-user",
      caption: "Recovered",
      videoUrl: "https://media.metoyouvibes.com/user/clip-video/file.mp4",
    });
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("retains an uncertain post outcome rather than risking deletion of referenced media", async () => {
    mocks.maybeSingle.mockRejectedValueOnce(new Error("Database unavailable"));
    await expect(createNativeClipPost({
      authorId: "flicks-user",
      caption: "Retry safely",
      videoUrl: "https://media.metoyouvibes.com/user/clip-video/file.mp4",
    })).rejects.toBeInstanceOf(ClipPostWriteUncertainError);
    expect(mocks.insert).not.toHaveBeenCalled();
  });
});
