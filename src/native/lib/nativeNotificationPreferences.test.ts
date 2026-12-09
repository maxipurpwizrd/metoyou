import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  eq: vi.fn(),
  from: vi.fn(),
  maybeSingle: vi.fn(),
  select: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("./supabase", () => ({
  nativeSupabase: { from: mocks.from },
}));

import {
  DEFAULT_NATIVE_NOTIFICATION_PREFERENCES,
  fetchNativeNotificationPreferences,
  isNativeNotificationEnabled,
  normalizeNativeNotificationPreferences,
  saveNativeNotificationPreferences,
} from "./nativeNotificationPreferences";

describe("native notification preferences", () => {
  const query = {
    eq: mocks.eq,
    maybeSingle: mocks.maybeSingle,
    select: mocks.select,
    upsert: mocks.upsert,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockReturnValue(query);
    mocks.select.mockReturnValue(query);
    mocks.eq.mockReturnValue(query);
    mocks.maybeSingle.mockResolvedValue({ data: null, error: null });
    mocks.upsert.mockResolvedValue({ error: null });
  });

  it("defaults every notification category to enabled for new accounts", () => {
    expect(normalizeNativeNotificationPreferences(null)).toEqual(
      DEFAULT_NATIVE_NOTIFICATION_PREFERENCES,
    );
  });

  it("preserves explicit false values for all nine categories", () => {
    expect(normalizeNativeNotificationPreferences({
      messages: false,
      incoming_calls: false,
      missed_calls: false,
      calls_in_progress: false,
      outgoing_calls: false,
      post_likes: false,
      post_comments: false,
      new_followers: false,
      service_updates: false,
    })).toEqual({
      messages: false,
      incomingCalls: false,
      missedCalls: false,
      callsInProgress: false,
      outgoingCalls: false,
      postLikes: false,
      postComments: false,
      newFollowers: false,
      serviceUpdates: false,
    });
  });

  it("defaults missing rows and missing category values to enabled", async () => {
    expect(normalizeNativeNotificationPreferences({ messages: false })).toEqual({
      ...DEFAULT_NATIVE_NOTIFICATION_PREFERENCES,
      messages: false,
    });
    await expect(fetchNativeNotificationPreferences("user-a")).resolves.toEqual(
      DEFAULT_NATIVE_NOTIFICATION_PREFERENCES,
    );
    expect(mocks.from).toHaveBeenCalledWith("notification_preferences");
    expect(mocks.eq).toHaveBeenCalledWith("user_id", "user-a");
  });

  it("uses each category preference for its notification types", () => {
    const preferences = {
      ...DEFAULT_NATIVE_NOTIFICATION_PREFERENCES,
      postLikes: false,
      incomingCalls: false,
      serviceUpdates: false,
    };

    expect(isNativeNotificationEnabled("like", preferences)).toBe(false);
    expect(isNativeNotificationEnabled("native_call_invitation", preferences)).toBe(false);
    expect(isNativeNotificationEnabled("service_update", preferences)).toBe(false);
    expect(isNativeNotificationEnabled("post_comment", preferences)).toBe(true);
    expect(isNativeNotificationEnabled("unknown_type", preferences)).toBe(true);
  });

  it("upserts repeated saves against the unique user_id without dropping false values", async () => {
    const disabled = {
      ...DEFAULT_NATIVE_NOTIFICATION_PREFERENCES,
      messages: false,
      incomingCalls: false,
    };

    await saveNativeNotificationPreferences("user-a", disabled);
    await saveNativeNotificationPreferences("user-a", disabled);

    expect(mocks.from).toHaveBeenCalledTimes(2);
    expect(mocks.upsert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        user_id: "user-a",
        messages: false,
        incoming_calls: false,
        missed_calls: true,
        calls_in_progress: true,
        outgoing_calls: true,
        post_likes: true,
        post_comments: true,
        new_followers: true,
        service_updates: true,
      }),
      { onConflict: "user_id" },
    );
    expect(mocks.upsert).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ user_id: "user-a", messages: false, incoming_calls: false }),
      { onConflict: "user_id" },
    );
  });
});
