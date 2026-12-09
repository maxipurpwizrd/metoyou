import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  hasMyNativeProfile: vi.fn(),
  createOrRecoverMyNativeProfile: vi.fn(),
}));

vi.mock("./supabase", () => ({
  nativeSupabase: {
    auth: {
      signInWithPassword: mocks.signInWithPassword,
      signUp: mocks.signUp,
    },
  },
}));

vi.mock("./profile", () => ({
  hasMyNativeProfile: mocks.hasMyNativeProfile,
  createOrRecoverMyNativeProfile: mocks.createOrRecoverMyNativeProfile,
}));

import { signIn, signUp } from "./auth";

describe("Native registration and profile recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates a profile on signup when Auth returns an active session", async () => {
    mocks.signUp.mockResolvedValue({
      data: {
        user: { id: "new-user" },
        session: { access_token: "session" },
      },
      error: null,
    });

    await signUp("new@example.com", "password", "First", "Last");

    expect(mocks.createOrRecoverMyNativeProfile).toHaveBeenCalledWith({
      username: "First Last",
      language: "en-basic",
    });
  });

  it("defers profile creation when signup requires email confirmation", async () => {
    mocks.signUp.mockResolvedValue({
      data: { user: { id: "new-user" }, session: null },
      error: null,
    });

    await signUp("new@example.com", "password", "First", "Last");

    expect(mocks.createOrRecoverMyNativeProfile).not.toHaveBeenCalled();
  });

  it("keeps sign-in profile recovery as an upsert-backed repository operation", async () => {
    mocks.signInWithPassword.mockResolvedValue({
      data: {
        user: { id: "existing-auth-user", user_metadata: { username: "Me", language: "en-street" } },
        session: { access_token: "session" },
      },
      error: null,
    });
    mocks.hasMyNativeProfile.mockResolvedValue(false);

    await signIn("me@example.com", "password");

    expect(mocks.hasMyNativeProfile).toHaveBeenCalledOnce();
    expect(mocks.createOrRecoverMyNativeProfile).toHaveBeenCalledWith({
      username: "Me",
      language: "en-street",
    });
  });
});
