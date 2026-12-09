import { nativeSupabase } from "./supabase";

export type NativeNotificationPreferences = {
  messages: boolean;
  incomingCalls: boolean;
  missedCalls: boolean;
  callsInProgress: boolean;
  outgoingCalls: boolean;
  postLikes: boolean;
  postComments: boolean;
  newFollowers: boolean;
  serviceUpdates: boolean;
};

export type NativeNotificationPreferenceKey = keyof NativeNotificationPreferences;

export const DEFAULT_NATIVE_NOTIFICATION_PREFERENCES: NativeNotificationPreferences = {
  messages: true,
  incomingCalls: true,
  missedCalls: true,
  callsInProgress: true,
  outgoingCalls: true,
  postLikes: true,
  postComments: true,
  newFollowers: true,
  serviceUpdates: true,
};

const DATABASE_COLUMNS = {
  messages: "messages",
  incomingCalls: "incoming_calls",
  missedCalls: "missed_calls",
  callsInProgress: "calls_in_progress",
  outgoingCalls: "outgoing_calls",
  postLikes: "post_likes",
  postComments: "post_comments",
  newFollowers: "new_followers",
  serviceUpdates: "service_updates",
} as const satisfies Record<NativeNotificationPreferenceKey, string>;

const SELECT_COLUMNS = Object.values(DATABASE_COLUMNS).join(", ");

const NOTIFICATION_PREFERENCE_BY_TYPE: Record<string, NativeNotificationPreferenceKey> = {
  message: "messages",
  new_message: "messages",
  message_received: "messages",
  call: "incomingCalls",
  incoming_call: "incomingCalls",
  native_call_invitation: "incomingCalls",
  missed_call: "missedCalls",
  call_missed: "missedCalls",
  call_in_progress: "callsInProgress",
  call_started: "callsInProgress",
  call_ended: "callsInProgress",
  outgoing_call: "outgoingCalls",
  call_outgoing: "outgoingCalls",
  like: "postLikes",
  post_like: "postLikes",
  comment: "postComments",
  post_comment: "postComments",
  follow: "newFollowers",
  follow_back: "newFollowers",
  new_follower: "newFollowers",
  service: "serviceUpdates",
  service_update: "serviceUpdates",
  account_update: "serviceUpdates",
};

export function normalizeNativeNotificationPreferences(
  row: unknown,
): NativeNotificationPreferences {
  const record: Record<string, unknown> = row && typeof row === "object"
    ? row as Record<string, unknown>
    : {};
  return Object.fromEntries(
    Object.entries(DATABASE_COLUMNS).map(([key, column]) => [
      key,
      typeof record[column] === "boolean"
        ? record[column]
        : DEFAULT_NATIVE_NOTIFICATION_PREFERENCES[key as NativeNotificationPreferenceKey],
    ]),
  ) as NativeNotificationPreferences;
}

export function isNativeNotificationEnabled(
  type: string,
  preferences: NativeNotificationPreferences,
) {
  const preference = NOTIFICATION_PREFERENCE_BY_TYPE[type];
  return preference ? preferences[preference] : true;
}

export async function fetchNativeNotificationPreferences(userId: string) {
  const { data, error } = await nativeSupabase
    .from("notification_preferences")
    .select(SELECT_COLUMNS)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return normalizeNativeNotificationPreferences(data);
}

export async function saveNativeNotificationPreferences(
  userId: string,
  preferences: NativeNotificationPreferences,
) {
  const row: Record<string, boolean | string> = {
    user_id: userId,
  };
  for (const [key, column] of Object.entries(DATABASE_COLUMNS)) {
    row[column] = preferences[key as NativeNotificationPreferenceKey];
  }

  const { error } = await nativeSupabase
    .from("notification_preferences")
    .upsert(row, { onConflict: "user_id" });
  if (error) throw error;
}
