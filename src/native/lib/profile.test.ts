import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  from: vi.fn(),
}));

vi.mock("./supabase", () => ({
  nativeSupabase: {
    auth: { getUser: mocks.getUser },
    from: mocks.from,
  },
}));

function makeBuilder(result: { data?: unknown; error?: Error | null } = { data: null, error: null }) {
  const builder = {
    select: vi.fn(() => builder),
    eq: vi.fn(() => builder),
    in: vi.fn(async () => result),
    ilike: vi.fn(() => builder),
    limit: vi.fn(async () => result),
    maybeSingle: vi.fn(async () => result),
    upsert: vi.fn(async () => ({ error: null })),
    update: vi.fn(() => ({
      eq: vi.fn(async () => ({ error: null })),
    })),
    order: vi.fn(() => builder),
  };
  return builder;
}

import {
  buildNativeProfileCreatePayload,
  buildNativeProfilePatch,
  createOrRecoverMyNativeProfile,
  getMyNativeEntitlements,
  getMyNativeProfile,
  getNativePublicProfileByUsername,
  updateMyNativeProfile,
} from "./profile";

describe("Native profile repository", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({
      data: { user: { id: "current-user", email: "private@example.com" } },
      error: null,
    });
  });

  it("maps public profiles without requesting or inventing interests", async () => {
    const builder = makeBuilder({
      data: {
        id: "author",
        username: "author",
        bio: null,
        profile_pic: null,
        vibes_pro_portrait: "portrait-url",
        vibes_pro: true,
      },
      error: null,
    });
    mocks.from.mockReturnValue(builder);

    const profile = await getNativePublicProfileByUsername("author");

    expect(mocks.from).toHaveBeenCalledWith("public_profiles");
    expect(builder.select).toHaveBeenCalledWith(
      "id, username, bio, profile_pic, vibes_pro_portrait, vibes_pro",
    );
    expect(profile).toMatchObject({
      id: "author",
      username: "author",
      bio: null,
      profile_pic: null,
      vibes_pro_portrait: "portrait-url",
      vibes_pro: true,
      interests: [],
    });
    expect(profile).not.toHaveProperty("email");
    expect(profile).not.toHaveProperty("language");
    expect(profile).not.toHaveProperty("vibes_pro_until");
  });

  it("maps only the current user's private profile and gets email from Auth", async () => {
    const builder = makeBuilder({
      data: {
        id: "current-user",
        username: "me",
        bio: "About me",
        profile_pic: null,
        vibes_pro_portrait: null,
        interests: ["music"],
        language: "en-basic",
      },
      error: null,
    });
    mocks.from.mockReturnValue(builder);

    const profile = await getMyNativeProfile();

    expect(mocks.getUser).toHaveBeenCalledOnce();
    expect(builder.select).toHaveBeenCalledWith(
      "id, username, bio, profile_pic, vibes_pro_portrait, interests, language",
    );
    expect(builder.eq).toHaveBeenCalledWith("id", "current-user");
    expect(profile).toMatchObject({
      id: "current-user",
      email: "private@example.com",
      interests: ["music"],
      language: "en-basic",
    });
    expect(profile).not.toHaveProperty("is_admin");
    expect(profile).not.toHaveProperty("stripe_customer_id");
  });

  it("recovers safely from missing optional private fields", async () => {
    const builder = makeBuilder({
      data: {
        id: "current-user",
        username: null,
        interests: null,
        language: null,
      },
      error: null,
    });
    mocks.from.mockReturnValue(builder);

    const profile = await getMyNativeProfile();

    expect(profile).toMatchObject({
      id: "current-user",
      username: "current-user",
      bio: null,
      profile_pic: null,
      vibes_pro_portrait: null,
      interests: [],
      language: null,
      email: "private@example.com",
    });
  });

  it("uses only the verified account id for entitlement reads", async () => {
    const builder = makeBuilder({
      data: { is_vibes_pro: true, vibes_pro_until: "2099-01-01T00:00:00.000Z" },
      error: null,
    });
    mocks.from.mockReturnValue(builder);

    const entitlement = await getMyNativeEntitlements();

    expect(builder.select).toHaveBeenCalledWith("is_vibes_pro, vibes_pro_until");
    expect(builder.eq).toHaveBeenCalledWith("id", "current-user");
    expect(entitlement.isVibesPro).toBe(true);
    expect(entitlement.expiresAt).toBe("2099-01-01T00:00:00.000Z");
  });

  it("limits registration and profile patches to ordinary editable fields", () => {
    expect(buildNativeProfileCreatePayload({ username: "me", language: "en-basic" })).toEqual({
      username: "me",
      bio: "",
      profile_pic: null,
      interests: [],
      language: "en-basic",
    });
    expect(buildNativeProfilePatch({ bio: "Hello", interests: ["music"] })).toEqual({
      bio: "Hello",
      interests: ["music"],
    });
    expect(() => buildNativeProfilePatch({ is_admin: true } as never)).toThrow(
      "No editable profile fields were provided.",
    );
  });

  it("uses an upsert payload with identity derived from the authenticated user", async () => {
    const builder = makeBuilder();
    mocks.from.mockReturnValue(builder);

    await createOrRecoverMyNativeProfile({ username: "me", language: "en-basic" });

    expect(mocks.from).toHaveBeenCalledWith("profiles");
    expect(builder.upsert).toHaveBeenCalledWith({
      id: "current-user",
      username: "me",
      bio: "",
      profile_pic: null,
      interests: [],
      language: "en-basic",
    });
  });

  it("updates only the authenticated user's profile", async () => {
    const builder = makeBuilder();
    mocks.from.mockReturnValue(builder);

    await updateMyNativeProfile({ profile_pic: "new-picture" });

    expect(mocks.from).toHaveBeenCalledWith("profiles");
    expect(builder.update).toHaveBeenCalledWith({ profile_pic: "new-picture" });
    expect(builder.update.mock.results[0]?.value.eq).toHaveBeenCalledWith("id", "current-user");
  });
});
