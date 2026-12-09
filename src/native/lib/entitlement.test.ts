import { describe, expect, it } from "vitest";
import { normalizeNativeVibesProEntitlement } from "./entitlement";

describe("Native VibesPro entitlement normalization", () => {
  const now = Date.parse("2026-11-25T00:00:00.000Z");

  it("keeps a true backend entitlement active before its expiration", () => {
    expect(normalizeNativeVibesProEntitlement({
      is_vibes_pro: true,
      vibes_pro_until: "2026-11-26T00:00:00.000Z",
    }, now)).toEqual({
      isVibesPro: true,
      expiresAt: "2026-11-26T00:00:00.000Z",
    });
  });

  it("does not treat an expired entitlement as active", () => {
    expect(normalizeNativeVibesProEntitlement({
      is_vibes_pro: true,
      vibes_pro_until: "2026-11-24T23:59:59.000Z",
    }, now)).toEqual({
      isVibesPro: false,
      expiresAt: "2026-11-24T23:59:59.000Z",
    });
  });

  it("preserves the existing backend-flag behavior for null expiry", () => {
    expect(normalizeNativeVibesProEntitlement({
      is_vibes_pro: true,
      vibes_pro_until: null,
    }, now)).toEqual({
      isVibesPro: true,
      expiresAt: null,
    });
  });

  it("fails closed for malformed non-null expiration", () => {
    expect(normalizeNativeVibesProEntitlement({
      is_vibes_pro: true,
      vibes_pro_until: "not-a-date",
    }, now).isVibesPro).toBe(false);
  });
});
