import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import NativeSettingsSelector from "./NativeSettingsSelector";

vi.mock("react-native", async () => {
  const React = await import("react");
  return {
    Pressable: ({
      accessibilityLabel,
      accessibilityState,
      children,
      onPress,
    }: {
      accessibilityLabel: string;
      accessibilityState: { expanded: boolean };
      children: ReactNode;
      onPress: () => void;
    }) => React.createElement("button", {
      "aria-label": accessibilityLabel,
      "aria-expanded": accessibilityState.expanded,
      onClick: onPress,
    }, children),
    StyleSheet: { create: (styles: object) => styles },
    Text: ({ children }: { children: ReactNode }) => React.createElement("span", null, children),
    View: ({ children }: { children: ReactNode }) => React.createElement("div", null, children),
  };
});

const colors = {
  background: ["#000", "#000", "#000"] as const,
  surface: "#111",
  raised: "#222",
  control: "#333",
  border: "#444",
  text: "#fff",
  muted: "#aaa",
  accent: "#0af",
  accentText: "#000",
};

describe("NativeSettingsSelector", () => {
  it("keeps options collapsed until opened and exposes expanded state accessibly", () => {
    const onToggle = vi.fn();
    const view = render(
      <NativeSettingsSelector
        colors={colors}
        expanded={false}
        onToggle={onToggle}
        selectedValue="Basic English"
        title="Language"
      >
        <button>French</button>
      </NativeSettingsSelector>,
    );
    const selector = screen.getByRole("button", { name: "Language: Basic English" });

    expect(selector.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("French")).toBeNull();
    fireEvent.click(selector);
    expect(onToggle).toHaveBeenCalledTimes(1);

    view.rerender(
      <NativeSettingsSelector
        colors={colors}
        expanded
        onToggle={onToggle}
        selectedValue="Basic English"
        title="Language"
      >
        <button>French</button>
      </NativeSettingsSelector>,
    );

    expect(screen.getByRole("button", { name: "Language: Basic English" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("French")).toBeTruthy();
  });
});
