import type { PostRecord } from "../../types/post";
import { normalizeNativeVibesProEntitlement, type NativeEntitlements } from "./entitlement";
import { hydrateNativePostLikeCounts } from "./postCounts";
import { nativeSupabase } from "./supabase";

export type NativePublicProfile = {
  id: string;
  username: string;
  bio: string | null;
  profile_pic: string | null;
  vibes_pro_portrait: string | null;
  vibes_pro: boolean;
  interests: string[];
};

export type NativePrivateProfile = Omit<NativePublicProfile, "vibes_pro"> & {
  email: string | null;
  language: string | null;
};

export type NativeProfile = NativePublicProfile | NativePrivateProfile;

export type NativeProfilePatch = Partial<
  Pick<NativePrivateProfile, "username" | "bio" | "profile_pic" | "vibes_pro_portrait" | "interests" | "language">
>;

export type NativeProfileCreateInput = {
  username: string;
  language: string;
};

export type NativeProfileSearchResult = Pick<NativePublicProfile, "id" | "username" | "profile_pic">;

const PUBLIC_PROFILE_COLUMNS = "id, username, bio, profile_pic, vibes_pro_portrait, vibes_pro";
const PRIVATE_PROFILE_COLUMNS = "id, username, bio, profile_pic, vibes_pro_portrait, interests, language";
const ENTITLEMENT_COLUMNS = "is_vibes_pro, vibes_pro_until";
const EDITABLE_PROFILE_COLUMNS = [
  "username",
  "bio",
  "profile_pic",
  "vibes_pro_portrait",
  "interests",
  "language",
] as const satisfies readonly (keyof NativeProfilePatch)[];

type PublicProfileRow = {
  id: string;
  username: string | null;
  bio: string | null;
  profile_pic: string | null;
  vibes_pro_portrait: string | null;
  vibes_pro: boolean | null;
};

type PrivateProfileRow = Omit<PublicProfileRow, "vibes_pro"> & {
  interests: string[] | null;
  language: string | null;
};

export function mapNativePublicProfile(row: PublicProfileRow): NativePublicProfile {
  return {
    id: row.id,
    username: row.username ?? row.id,
    bio: row.bio ?? null,
    profile_pic: row.profile_pic ?? null,
    vibes_pro_portrait: row.vibes_pro_portrait ?? null,
    vibes_pro: row.vibes_pro === true,
    interests: [],
  };
}

export function mapNativePrivateProfile(
  row: PrivateProfileRow,
  email: string | null,
): NativePrivateProfile {
  return {
    id: row.id,
    username: row.username ?? row.id,
    bio: row.bio ?? null,
    profile_pic: row.profile_pic ?? null,
    vibes_pro_portrait: row.vibes_pro_portrait ?? null,
    interests: Array.isArray(row.interests) ? row.interests.filter((value): value is string => typeof value === "string") : [],
    language: row.language ?? null,
    email,
  };
}

export function buildNativeProfileCreatePayload(input: NativeProfileCreateInput) {
  return {
    username: input.username,
    bio: "",
    profile_pic: null,
    interests: [],
    language: input.language,
  };
}

export function buildNativeProfilePatch(patch: NativeProfilePatch): NativeProfilePatch {
  const next: NativeProfilePatch = {};
  for (const key of EDITABLE_PROFILE_COLUMNS) {
    if (key in patch) {
      Object.assign(next, { [key]: patch[key] });
    }
  }
  if (Object.keys(next).length === 0) {
    throw new Error("No editable profile fields were provided.");
  }
  return next;
}

export type NativeProfileConnection = {
  id: string;
  username: string;
  profile_pic: string | null;
};

export type NativeFollowInfo = {
  isFollowing: boolean;
  isFollowedBy: boolean;
  followerCount: number;
  followingCount: number;
};

export type NativeConnectionTab = "friends" | "following" | "followers";

async function getAuthenticatedUser() {
  const { data, error } = await nativeSupabase.auth.getUser();
  if (error) throw error;
  if (!data.user) throw new Error("Authentication is required.");
  return data.user;
}

export async function getMyNativeEntitlements(): Promise<NativeEntitlements> {
  const user = await getAuthenticatedUser();
  const { data, error } = await nativeSupabase
    .from("profiles")
    .select(ENTITLEMENT_COLUMNS)
    .eq("id", user.id)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Your profile could not be found.");

  return normalizeNativeVibesProEntitlement(data as {
    is_vibes_pro?: boolean | null;
    vibes_pro_until?: string | null;
  });
}

export async function getMyNativeProfile(): Promise<NativePrivateProfile | null> {
  const user = await getAuthenticatedUser();
  const { data, error } = await nativeSupabase
    .from("profiles")
    .select(PRIVATE_PROFILE_COLUMNS)
    .eq("id", user.id)
    .maybeSingle();
  if (error) throw error;
  return data
    ? mapNativePrivateProfile(data as PrivateProfileRow, user.email ?? null)
    : null;
}

export async function getNativePublicProfileByUsername(username: string): Promise<NativePublicProfile | null> {
  const { data, error } = await nativeSupabase
    .from("public_profiles")
    .select(PUBLIC_PROFILE_COLUMNS)
    .eq("username", username)
    .maybeSingle();
  if (error) throw error;
  return data ? mapNativePublicProfile(data as PublicProfileRow) : null;
}

export async function getNativePublicProfileById(userId: string): Promise<NativePublicProfile | null> {
  const { data, error } = await nativeSupabase
    .from("public_profiles")
    .select(PUBLIC_PROFILE_COLUMNS)
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  return data ? mapNativePublicProfile(data as PublicProfileRow) : null;
}

export async function getNativePublicProfilesByIds(userIds: string[]) {
  const uniqueIds = [...new Set(userIds.filter(Boolean))];
  if (uniqueIds.length === 0) return new Map<string, NativePublicProfile>();
  const { data, error } = await nativeSupabase
    .from("public_profiles")
    .select(PUBLIC_PROFILE_COLUMNS)
    .in("id", uniqueIds);
  if (error) throw error;
  return new Map(
    (data ?? []).map((row) => {
      const profile = mapNativePublicProfile(row as PublicProfileRow);
      return [profile.id, profile] as const;
    }),
  );
}

export async function searchNativePublicProfiles(query: string): Promise<NativeProfileSearchResult[]> {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return [];
  const { data, error } = await nativeSupabase
    .from("public_profiles")
    .select("id, username, profile_pic")
    .ilike("username", `%${normalizedQuery}%`)
    .limit(20);
  if (error) throw error;
  return (data ?? []).flatMap((profile) => profile.username
    ? [{ id: profile.id, username: profile.username, profile_pic: profile.profile_pic }]
    : []);
}

export async function isNativeUsernameTaken(username: string, ownUserId: string): Promise<boolean> {
  const { data, error } = await nativeSupabase
    .from("public_profiles")
    .select("id")
    .eq("username", username)
    .maybeSingle();
  if (error) throw error;
  return Boolean(data && data.id !== ownUserId);
}

export async function createOrRecoverMyNativeProfile(input: NativeProfileCreateInput): Promise<void> {
  const user = await getAuthenticatedUser();
  const { error } = await nativeSupabase
    .from("profiles")
    .upsert({
      id: user.id,
      ...buildNativeProfileCreatePayload(input),
    });
  if (error) throw error;
}

export async function hasMyNativeProfile(): Promise<boolean> {
  const user = await getAuthenticatedUser();
  const { data, error } = await nativeSupabase
    .from("profiles")
    .select("id")
    .eq("id", user.id)
    .maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

export async function updateMyNativeProfile(patch: NativeProfilePatch): Promise<void> {
  const user = await getAuthenticatedUser();
  const { error } = await nativeSupabase
    .from("profiles")
    .update(buildNativeProfilePatch(patch))
    .eq("id", user.id);
  if (error) throw error;
}

export async function fetchNativeProfilePosts(
  authorId: string,
  viewerId: string,
  authorProfile?: NativePublicProfile | NativePrivateProfile | null,
): Promise<PostRecord[]> {
  const { data, error } = await nativeSupabase
    .from("posts")
    .select("id, author_id, text, image_url, image_original_url, video_url, audio_url, content_kind, likes_count, comments_count, highlighted, created_at")
    .eq("author_id", authorId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw error;

  const posts = await hydrateNativePostLikeCounts((data ?? []) as PostRecord[]);
  if (posts.length === 0) return posts;

  let author = authorProfile;
  if (author === undefined) {
    author = await getNativePublicProfileById(authorId);
  }

  const { data: likes, error: likesError } = await nativeSupabase
    .from("post_likes")
    .select("post_id")
    .eq("user_id", viewerId)
    .in("post_id", posts.map((post) => post.id));
  if (likesError) throw likesError;

  const likedIds = new Set((likes ?? []).map((like) => like.post_id));
  return posts.map((post) => ({
    ...post,
    profiles: author
      ? {
          username: author.username,
          profile_pic: author.profile_pic ?? null,
          is_vibes_pro: "vibes_pro" in author ? author.vibes_pro : null,
          vibes_pro: "vibes_pro" in author ? author.vibes_pro : null,
        }
      : null,
    liked: likedIds.has(post.id),
  }));
}

export async function fetchNativeFollowInfo(viewerId: string, profileId: string): Promise<NativeFollowInfo> {
  const [
    { data: followsProfile, error: followsProfileError },
    { data: profileFollowsViewer, error: profileFollowsViewerError },
    { count: followerCount, error: followerCountError },
    { count: followingCount, error: followingCountError },
  ] = await Promise.all([
    nativeSupabase
      .from("followers")
      .select("follower_id")
      .eq("follower_id", viewerId)
      .eq("following_id", profileId)
      .maybeSingle(),
    nativeSupabase
      .from("followers")
      .select("follower_id")
      .eq("follower_id", profileId)
      .eq("following_id", viewerId)
      .maybeSingle(),
    nativeSupabase
      .from("followers")
      .select("follower_id", { count: "exact", head: true })
      .eq("following_id", profileId),
    nativeSupabase
      .from("followers")
      .select("following_id", { count: "exact", head: true })
      .eq("follower_id", profileId),
  ]);
  if (followsProfileError) throw followsProfileError;
  if (profileFollowsViewerError) throw profileFollowsViewerError;
  if (followerCountError) throw followerCountError;
  if (followingCountError) throw followingCountError;

  return {
    isFollowing: Boolean(followsProfile),
    isFollowedBy: Boolean(profileFollowsViewer),
    followerCount: followerCount ?? 0,
    followingCount: followingCount ?? 0,
  };
}

export async function fetchNativeConnections(
  profileId: string,
  tab: NativeConnectionTab,
): Promise<NativeProfileConnection[]> {
  const [followersResult, followingResult] = await Promise.all([
    tab === "following"
      ? Promise.resolve(null)
      : nativeSupabase
          .from("followers")
          .select("follower_id, created_at")
          .eq("following_id", profileId)
          .order("created_at", { ascending: false }),
    tab === "followers"
      ? Promise.resolve(null)
      : nativeSupabase
          .from("followers")
          .select("following_id, created_at")
          .eq("follower_id", profileId)
          .order("created_at", { ascending: false }),
  ]);
  if (followersResult?.error) throw followersResult.error;
  if (followingResult?.error) throw followingResult.error;

  const followerIds = [...new Set((followersResult?.data ?? []).map((row) => row.follower_id as string))];
  const followingIds = [...new Set((followingResult?.data ?? []).map((row) => row.following_id as string))];
  const followingIdSet = new Set(followingIds);
  const ids = tab === "friends"
    ? followerIds.filter((id) => followingIdSet.has(id))
    : tab === "followers"
      ? followerIds
      : followingIds;
  if (!ids.length) return [];

  const profileById = await getNativePublicProfilesByIds(ids);
  return ids.flatMap((id) => {
    const profile = profileById.get(id);
    return profile ? [{
      id: profile.id,
      username: profile.username ?? profile.id,
      profile_pic: profile.profile_pic ?? null,
    }] : [];
  });
}

export async function setNativeFollow(viewerId: string, profileId: string, follow: boolean) {
  const query = follow
    ? nativeSupabase.from("followers").insert({
        follower_id: viewerId,
        following_id: profileId,
        created_at: new Date().toISOString(),
      })
    : nativeSupabase.from("followers").delete().match({
        follower_id: viewerId,
        following_id: profileId,
      });
  const { error } = await query;
  if (error) throw error;
}
