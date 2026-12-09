import { File } from "expo-file-system";
import { manipulateAsync, SaveFormat } from "expo-image-manipulator";
import { nativeSupabase } from "./supabase";
import { deleteNativeR2Media, uploadNativeR2Media } from "./r2MediaUpload";

type Surface = "flicks";

export type NativeShareAsset = {
  uri: string;
  type: "image" | "video";
  fileName: string | null;
  fileSize: number | null;
  width: number;
  height: number;
  duration: number;
  mimeType?: string | null;
};

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

export class ClipPostWriteUncertainError extends Error {
  constructor(cause: unknown) {
    super("The Clip post could not be confirmed. Retry before canceling this upload.", { cause });
    this.name = "ClipPostWriteUncertainError";
  }
}

export async function publishNativeSurfacePost(input: {
  authorId: string;
  asset: NativeShareAsset;
  surface: Surface;
  text: string;
  uploadSignal?: AbortSignal;
}) {
  const { data: authData, error: authError } = await nativeSupabase.auth.getUser();
  if (authError) throw authError;
  if (authData.user?.id !== input.authorId) {
    throw new Error("Authentication is required to share media.");
  }

  if (input.asset.type !== "image") throw new Error("Choose a photo to share a Flick.");
  if (input.asset.fileSize != null && input.asset.fileSize > MAX_IMAGE_BYTES) {
    throw new Error("Photos must be 15 MB or smaller.");
  }
  const optimized = await manipulateAsync(
    input.asset.uri,
    [{ resize: { width: Math.min(input.asset.width || 1920, 1920) } }],
    { compress: 0.88, format: SaveFormat.JPEG },
  );
  const uploadUri = optimized.uri;
  const mimeType = "image/jpeg";
  let uploaded = false;
  let uploadedR2Reference: string | null = null;

  try {
    const file = new File(uploadUri);
    const bytes = await file.bytes();
    if (bytes.byteLength === 0) throw new Error("The selected media file is empty.");
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new Error("Photos must be 15 MB or smaller.");
    }
    uploadedR2Reference = await uploadNativeR2Media({
      category: "flick-image",
      contentType: mimeType,
      uri: uploadUri,
      sizeBytes: bytes.byteLength,
      signal: input.uploadSignal,
    });
    uploaded = true;
    const mediaUrl = uploadedR2Reference;
    if (!mediaUrl) throw new Error("The uploaded media URL could not be created.");

    const { error: postError } = await nativeSupabase.from("posts").insert({
      author_id: input.authorId,
      text: input.text.trim() || null,
      image_url: mediaUrl,
      image_original_url: mediaUrl,
      video_url: null,
      audio_url: null,
      media_type: "image",
      highlighted: false,
      created_at: new Date().toISOString(),
    });
    if (postError) throw postError;
  } catch (cause) {
    let cleanupErrorMessage: string | null = null;
    if (uploaded) {
      try {
        if (uploadedR2Reference) {
          await deleteNativeR2Media(uploadedR2Reference);
        }
      } catch (cleanupCause) {
        cleanupErrorMessage = cleanupCause instanceof Error
          ? cleanupCause.message
          : "The uploaded media could not be removed.";
      }
    }
    if (cleanupErrorMessage) {
      const reason = cause instanceof Error ? cause.message : "The post could not be shared.";
      throw new Error(`${reason} The uploaded media could not be removed: ${cleanupErrorMessage}`);
    }
    throw cause;
  }
}

export async function createNativeClipPost(input: {
  authorId: string;
  caption: string;
  videoUrl: string;
}) {
  const { data: authData, error: authError } = await nativeSupabase.auth.getUser();
  if (authError) throw authError;
  if (authData.user?.id !== input.authorId) {
    throw new Error("Authentication is required to share a Clip.");
  }

  const findExisting = async () => {
    const { data, error } = await nativeSupabase
      .from("posts")
      .select("id")
      .eq("author_id", input.authorId)
      .eq("video_url", input.videoUrl)
      .maybeSingle();
    if (error) throw error;
    return data;
  };
  try {
    if (await findExisting()) return;
  } catch (cause) {
    throw new ClipPostWriteUncertainError(cause);
  }

  const { error } = await nativeSupabase.from("posts").insert({
    author_id: input.authorId,
    text: input.caption.trim() || null,
    image_url: null,
    image_original_url: null,
    video_url: input.videoUrl,
    audio_url: null,
    media_type: "video",
    highlighted: false,
    created_at: new Date().toISOString(),
  });
  if (!error) return;
  try {
    if (await findExisting()) return;
  } catch (cause) {
    throw new ClipPostWriteUncertainError(cause);
  }
  throw error;
}
