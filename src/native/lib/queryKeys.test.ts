import { describe, expect, it } from "vitest";
import {
  nativeAccountQueryFilter,
  nativeEntitlementQueryKey,
  nativePrivateProfileQueryKey,
  nativePublicProfileQueryKey,
  nativeProfileConnectionsQueryKey,
} from "./queryKeys";

describe("Native profile query key isolation", () => {
  it("separates public profiles, private profiles, and entitlements", () => {
    const privateProfileKey = nativePrivateProfileQueryKey("user-a");
    const publicProfileKey = nativePublicProfileQueryKey("user-a", "other-user");
    const entitlementKey = nativeEntitlementQueryKey("user-a");

    expect(new Set([
      JSON.stringify(privateProfileKey),
      JSON.stringify(publicProfileKey),
      JSON.stringify(entitlementKey),
    ]).size).toBe(3);
    expect(privateProfileKey).toEqual(["native", "private-profile", "user-a"]);
  });

  it("matches account-scoped private and public profile caches for removal", () => {
    const { predicate } = nativeAccountQueryFilter("user-a");

    expect(predicate({ queryKey: nativePrivateProfileQueryKey("user-a") })).toBe(true);
    expect(predicate({ queryKey: nativeEntitlementQueryKey("user-a") })).toBe(true);
    expect(predicate({ queryKey: nativePublicProfileQueryKey("user-a", "friend") })).toBe(true);
    expect(predicate({ queryKey: nativePrivateProfileQueryKey("user-b") })).toBe(false);
  });

  it("isolates profile connection queries by viewer and tab", () => {
    const viewerAFollowers = nativeProfileConnectionsQueryKey("user-a", "profile-x", "followers");
    const viewerBFollowers = nativeProfileConnectionsQueryKey("user-b", "profile-x", "followers");
    const viewerAFollowing = nativeProfileConnectionsQueryKey("user-a", "profile-x", "following");

    expect(viewerAFollowers).toEqual([
      "native",
      "profile",
      "user-a",
      "profile-x",
      "connections",
      "followers",
    ]);
    expect(viewerAFollowers).not.toEqual(viewerBFollowers);
    expect(viewerAFollowers).not.toEqual(viewerAFollowing);
  });

  it("cleans up connection queries by viewer rather than viewed profile", () => {
    const { predicate } = nativeAccountQueryFilter("user-a");

    expect(predicate({
      queryKey: nativeProfileConnectionsQueryKey("user-a", "profile-x", "followers"),
    })).toBe(true);
    expect(predicate({
      queryKey: nativeProfileConnectionsQueryKey("user-b", "profile-x", "followers"),
    })).toBe(false);
  });
});
