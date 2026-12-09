import { nativeSupabase } from "./supabase";
import { deleteNativeR2Media, uploadNativeR2Media } from "./r2MediaUpload";

export type NativeStory = {
  id: string;
  author_id: string;
  author_username: string;
  author_profile_pic: string | null;
  text: string | null;
  image_url: string | null;
  image_original_url: string | null;
  voice_url: string | null;
  story_type: "text" | "photo" | "voice";
  duration_hours: number;
  expires_at: string;
  created_at: string;
};

function decodeBase64(value: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const byteLength =
    Math.floor((value.length * 3) / 4) -
    (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  const bytes = new Uint8Array(byteLength);
  let offset = 0;

  for (let index = 0; index < value.length; index += 4) {
    const first = alphabet.indexOf(value[index]);
    const second = alphabet.indexOf(value[index + 1]);
    const third = alphabet.indexOf(value[index + 2]);
    const fourth = alphabet.indexOf(value[index + 3]);
    const combined = (first << 18) | (second << 12) | ((third & 63) << 6) | (fourth & 63);
    if (offset < byteLength) bytes[offset++] = (combined >> 16) & 255;
    if (offset < byteLength) bytes[offset++] = (combined >> 8) & 255;
    if (offset < byteLength) bytes[offset++] = combined & 255;
  }

  return bytes;
}

export async function fetchNativeStories(): Promise<NativeStory[]> {
  const { data, error } = await nativeSupabase
    .from("stories")
    .select(
      "id, author_id, author_username, author_profile_pic, text, image_url, image_original_url, voice_url, story_type, duration_hours, expires_at, created_at",
    )
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []) as NativeStory[];
}

export async function createNativeStory(input: {
  authorId: string;
  username: string;
  profilePic: string | null;
  text: string;
  imageBase64?: string;
  originalImageBase64?: string;
  originalImageMimeType?: string;
  durationHours: number;
}): Promise<NativeStory> {
  const { data: authData, error: authError } = await nativeSupabase.auth.getUser();
  if (authError) throw authError;
  if (authData.user?.id !== input.authorId) {
    throw new Error("Authentication is required to create a story.");
  }
  if (!input.text.trim() && !input.imageBase64) {
    throw new Error("Add text or a photo to share a story.");
  }

  const uploadedReferences: string[] = [];
  let imageUrl: string | null = null;
  let imageOriginalUrl: string | null = null;

  if (input.imageBase64) {
    imageUrl = await uploadNativeR2Media({
      category: "story-image",
      contentType: "image/jpeg",
      base64: input.imageBase64,
    });
    uploadedReferences.push(imageUrl);

    if (input.originalImageBase64 && input.originalImageBase64 !== input.imageBase64) {
      const originalMimeType = input.originalImageMimeType ?? "image/jpeg";
      try {
        imageOriginalUrl = await uploadNativeR2Media({
          category: "story-image",
          contentType: originalMimeType,
          base64: input.originalImageBase64,
        });
        uploadedReferences.push(imageOriginalUrl);
      } catch (cause) {
        try {
          await Promise.all(uploadedReferences.map((reference) =>
            deleteNativeR2Media(reference)
          ));
        } catch (cleanupCause) {
          throw new Error(
            `Could not upload the original story image: ${cause instanceof Error ? cause.message : "Unknown error"}. The optimized image could not be removed: ${cleanupCause instanceof Error ? cleanupCause.message : "Unknown cleanup error"}`,
          );
        }
        throw cause;
      }
    } else {
      imageOriginalUrl = imageUrl;
    }
  }

  const expiresAt = new Date(Date.now() + input.durationHours * 60 * 60 * 1000).toISOString();
  const { data, error } = await nativeSupabase
    .from("stories")
    .insert({
      author_id: input.authorId,
      author_username: input.username,
      author_profile_pic: input.profilePic,
      text: input.text.trim() || null,
      image_url: imageUrl,
      image_original_url: imageOriginalUrl,
      voice_url: null,
      story_type: imageUrl ? "photo" : "text",
      duration_hours: input.durationHours,
      expires_at: expiresAt,
      reactions: {},
    })
    .select(
      "id, author_id, author_username, author_profile_pic, text, image_url, image_original_url, voice_url, story_type, duration_hours, expires_at, created_at",
    )
    .single();

  if (error) {
    if (uploadedReferences.length > 0) {
      try {
        await Promise.all(uploadedReferences.map((reference) =>
          deleteNativeR2Media(reference)
        ));
      } catch (cleanupCause) {
        throw new Error(
          `Could not create the story: ${error.message}. Its uploaded image could not be removed: ${cleanupCause instanceof Error ? cleanupCause.message : "Unknown cleanup error"}`,
        );
      }
    }
    throw error;
  }

  return data as NativeStory;
}

export async function deleteNativeStory(storyId: string, authorId: string) {
  const { data: authData, error: authError } = await nativeSupabase.auth.getUser();
  if (authError) throw authError;
  if (authData.user?.id !== authorId) {
    throw new Error("Only the story author can delete this story.");
  }
  const { error } = await nativeSupabase
    .from("stories")
    .delete()
    .eq("id", storyId)
    .eq("author_id", authorId);
  if (error) throw error;
}
