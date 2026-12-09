import type { PostRecord } from "../../types/post";
import { nativeSupabase } from "./supabase";

export async function hydrateNativePostLikeCounts(posts: PostRecord[]) {
  return Promise.all(posts.map(async (post) => {
    const { count, error } = await nativeSupabase
      .from("post_likes")
      .select("id", { count: "exact", head: true })
      .eq("post_id", post.id);
    if (error) {
      console.warn("Could not refresh the post like count.", error);
      return post;
    }
    return { ...post, likes_count: count ?? 0 };
  }));
}
