import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  NativeThemeProvider,
  useNativeTheme,
} from "./NativeThemeProvider";
import { nativeThemePreferenceKey } from "../lib/nativeDevicePreferences";

type TestEntitlement = {
  status: "unknown" | "loading" | "error" | "free" | "vibesPro";
  userId: string | null;
  isVibesPro: boolean | null;
  expiresAt: string | null;
  error: Error | null;
};

const mocks = vi.hoisted(() => ({
  cacheUserId: "account-1" as string | null,
  entitlement: null as TestEntitlement | null,
  storage: new Map<string, string>(),
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    async getItem(key: string) {
      return mocks.storage.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      mocks.storage.set(key, value);
    },
    async removeItem(key: string) {
      mocks.storage.delete(key);
    },
  },
}));

vi.mock("./NativeAuthProvider", () => ({
  useNativeAuth: () => ({ cacheUserId: mocks.cacheUserId }),
}));

vi.mock("./NativeEntitlementProvider", () => ({
  useNativeEntitlement: () => ({ entitlement: mocks.entitlement }),
}));

let themeContext: ReturnType<typeof useNativeTheme> | null = null;

function ThemeProbe() {
  themeContext = useNativeTheme();
  return (
    <>
      <output data-testid="theme">{themeContext.theme}</output>
      <output data-testid="premium">{String(themeContext.isVibesPro)}</output>
      <div data-testid="navigator">Navigator content</div>
    </>
  );
}

function entitlement(status: TestEntitlement["status"], userId = "account-1"): TestEntitlement {
  return {
    status,
    userId,
    isVibesPro: status === "vibesPro" ? true : status === "free" ? false : null,
    expiresAt: null,
    error: status === "error" ? new Error("Offline") : null,
  };
}

function renderThemeProvider() {
  return render(
    <NativeThemeProvider>
      <ThemeProbe />
    </NativeThemeProvider>,
  );
}

describe("NativeThemeProvider", () => {
  beforeEach(() => {
    mocks.cacheUserId = "account-1";
    mocks.entitlement = entitlement("loading");
    mocks.storage.clear();
    themeContext = null;
  });

  it("renders navigation immediately and restores a saved premium appearance while entitlement is pending", async () => {
    mocks.storage.set(nativeThemePreferenceKey("account-1"), "pink");

    renderThemeProvider();

    expect(screen.getByTestId("navigator")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("theme").textContent).toBe("pink"));
    expect(screen.getByTestId("premium").textContent).toBe("false");
  });

  it("allows a local Standard change offline but does not authorize a new premium theme", async () => {
    mocks.storage.set(nativeThemePreferenceKey("account-1"), "pink");
    const view = renderThemeProvider();
    await waitFor(() => expect(screen.getByTestId("theme").textContent).toBe("pink"));

    mocks.entitlement = entitlement("error");
    view.rerender(
      <NativeThemeProvider>
        <ThemeProbe />
      </NativeThemeProvider>,
    );

    await expect(themeContext?.setTheme("bluesky")).rejects.toThrow("Offline");
    await act(async () => {
      await themeContext?.setTheme("standard");
    });

    expect(screen.getByTestId("theme").textContent).toBe("standard");
    expect(mocks.storage.get(nativeThemePreferenceKey("account-1"))).toBe("standard");
    expect(screen.getByTestId("premium").textContent).toBe("false");
  });

  it("uses Standard after entitlement expires without deleting the saved appearance", async () => {
    mocks.storage.set(nativeThemePreferenceKey("account-1"), "pink");
    mocks.entitlement = entitlement("free");

    renderThemeProvider();

    await waitFor(() => expect(screen.getByTestId("theme").textContent).toBe("standard"));
    expect(mocks.storage.get(nativeThemePreferenceKey("account-1"))).toBe("pink");
  });

  it("restores each account's locally saved theme after account switching", async () => {
    mocks.storage.set(nativeThemePreferenceKey("account-1"), "dark");
    mocks.storage.set(nativeThemePreferenceKey("account-2"), "bluesky");
    const view = renderThemeProvider();
    await waitFor(() => expect(screen.getByTestId("theme").textContent).toBe("dark"));

    mocks.cacheUserId = "account-2";
    mocks.entitlement = entitlement("loading", "account-2");
    view.rerender(
      <NativeThemeProvider>
        <ThemeProbe />
      </NativeThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("theme").textContent).toBe("bluesky"));
  });
});
