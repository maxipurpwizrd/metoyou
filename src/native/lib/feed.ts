import type { PostRecord } from "../../types/post";
import { getNativePublicProfilesByIds, getNativePublicProfileById } from "./profile";
import { hydrateNativePostLikeCounts } from "./postCounts";
import { nativeSupabase } from "./supabase";

export const NATIVE_FEED_PAGE_SIZE = 7;

export type NativeFeedCursor = {
  createdAt: string;
  id: string;
};

export { hydrateNativePostLikeCounts } from "./postCounts";

export async function fetchNativeFeedPage(
  cursor?: NativeFeedCursor,
): Promise<PostRecord[]> {
  let query = nativeSupabase
    .from("posts")
    .select(
      "id, author_id, text, image_url, image_original_url, content_kind, likes_count, comments_count, highlighted, created_at",
    )
    .in("content_kind", ["text", "image"])
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(NATIVE_FEED_PAGE_SIZE);

  if (cursor) {
    query = query.or(
      `created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`,
    );
  }

  const { data, error } = await query;
  if (error) throw error;

  const posts = await hydrateNativePostLikeCounts((data ?? []) as PostRecord[]);
  const authorIds = Array.from(new Set(posts.map((post) => post.author_id).filter(Boolean)));
  if (authorIds.length === 0) return posts;

  const profileById = await getNativePublicProfilesByIds(authorIds);
  return posts.map((post) => ({
    ...post,
    profiles: profileById.get(post.author_id) ?? null,
  }));
}

export async function fetchNativeFeedPostById(postId: string): Promise<PostRecord | null> {
  const { data, error } = await nativeSupabase
    .from("posts")
    .select(
      "id, author_id, text, image_url, image_original_url, video_url, audio_url, content_kind, likes_count, comments_count, highlighted, created_at",
    )
    .eq("id", postId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;

  const [hydratedPost] = await hydrateNativePostLikeCounts([data as PostRecord]);

  const profile = await getNativePublicProfileById(data.author_id);

  return {
    ...hydratedPost,
    profiles: profile ?? null,
  };
}
