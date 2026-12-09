import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  alert: vi.fn(),
  defaultPreferences: {
    messages: true,
    incomingCalls: true,
    missedCalls: true,
    callsInProgress: true,
    outgoingCalls: true,
    postLikes: true,
    postComments: true,
    newFollowers: true,
    serviceUpdates: true,
  },
  fetchPreferences: vi.fn(),
  reportError: vi.fn(),
  requireConnection: vi.fn(),
  savePreferences: vi.fn(),
}));

vi.mock("react-native", async () => {
  const React = await import("react");
  return {
    Alert: { alert: mocks.alert },
    Pressable: ({
      accessibilityLabel,
      children,
      onPress,
    }: {
      accessibilityLabel: string;
      children: ReactNode;
      onPress: () => void;
    }) => React.createElement("button", { "aria-label": accessibilityLabel, onClick: onPress }, children),
    ScrollView: ({ children }: { children: ReactNode }) => React.createElement("div", null, children),
    StyleSheet: { create: (styles: object) => styles },
    Switch: ({
      accessibilityLabel,
      disabled,
      onValueChange,
      value,
    }: {
      accessibilityLabel: string;
      disabled: boolean;
      onValueChange: (enabled: boolean) => void;
      value: boolean;
    }) => React.createElement("input", {
      "aria-label": accessibilityLabel,
      type: "checkbox",
      checked: value,
      disabled,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onValueChange(event.currentTarget.checked),
    }),
    Text: ({ children }: { children: ReactNode }) => React.createElement("span", null, children),
    View: ({ children }: { children: ReactNode }) => React.createElement("div", null, children),
  };
});

vi.mock("expo-linear-gradient", () => ({
  LinearGradient: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("expo-router", () => ({ useRouter: () => ({ back: vi.fn() }) }));

vi.mock("../contexts/NativeAuthProvider", () => ({
  useNativeAuth: () => ({ session: { user: { id: "user-a" } } }),
}));

vi.mock("../contexts/NativeThemeProvider", () => ({
  NATIVE_THEME_COLORS: {
    dark: {
      accent: "#0af",
      background: ["#000", "#000", "#000"],
      border: "#444",
      control: "#333",
      muted: "#aaa",
      raised: "#222",
      surface: "#111",
      text: "#fff",
    },
  },
  useNativeTheme: () => ({ theme: "dark" }),
}));

vi.mock("../lib/nativeNotificationPreferences", () => ({
  DEFAULT_NATIVE_NOTIFICATION_PREFERENCES: mocks.defaultPreferences,
  fetchNativeNotificationPreferences: mocks.fetchPreferences,
  saveNativeNotificationPreferences: mocks.savePreferences,
}));

vi.mock("../lib/nativeErrorPresentation", () => ({
  reportNativeError: mocks.reportError,
}));

vi.mock("../lib/networkStatus", () => ({
  requireNativeConnectionForAction: mocks.requireConnection,
}));

import NativeNotificationPreferencesScreen from "./NativeNotificationPreferencesScreen";

describe("NativeNotificationPreferencesScreen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchPreferences.mockResolvedValue(mocks.defaultPreferences);
    mocks.savePreferences.mockResolvedValue(undefined);
    mocks.requireConnection.mockResolvedValue(true);
  });

  it("loads saved values and persists a changed preference", async () => {
    const existing = { ...mocks.defaultPreferences, postLikes: false };
    mocks.fetchPreferences.mockResolvedValue(existing);
    render(<NativeNotificationPreferencesScreen />);

    const postLikes = await screen.findByRole("checkbox", { name: "Post likes" }) as HTMLInputElement;
    await waitFor(() => expect(postLikes.disabled).toBe(false));
    expect(postLikes.checked).toBe(false);

    fireEvent.click(screen.getByRole("checkbox", { name: "Messages" }));

    await waitFor(() => expect(mocks.savePreferences).toHaveBeenCalledWith("user-a", {
      ...existing,
      messages: false,
    }));
    expect((screen.getByRole("checkbox", { name: "Messages" }) as HTMLInputElement).checked).toBe(false);
  });
});
