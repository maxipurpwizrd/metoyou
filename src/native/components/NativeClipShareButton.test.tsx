import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import NativeClipShareButton from "./NativeClipShareButton";

const mocks = vi.hoisted(() => ({
  alert: vi.fn(),
  launchPicker: vi.fn(),
  playerPause: vi.fn(),
  playerReplace: vi.fn(),
  enqueue: vi.fn(),
  getUploadPolicy: vi.fn(),
  actualFileSize: 1024,
  requestPermission: vi.fn(),
}));

vi.mock("react-native", async () => {
  const React = await import("react");
  return {
    ActivityIndicator: () => React.createElement("span", null, "Loading"),
    Alert: { alert: mocks.alert },
    Modal: ({ children, visible, onRequestClose }: any) => visible
      ? React.createElement(
        "div",
        null,
        React.createElement("button", { onClick: onRequestClose }, "Close composer"),
        children,
      )
      : null,
    Pressable: ({ accessibilityLabel, children, disabled, onPress }: any) => React.createElement(
      "button",
      { "aria-label": accessibilityLabel, disabled, onClick: onPress },
      children,
    ),
    StyleSheet: { absoluteFill: {}, create: (styles: unknown) => styles },
    Text: ({ accessibilityRole, children }: any) => React.createElement(
      accessibilityRole === "alert" ? "div" : "span",
      accessibilityRole === "alert" ? { role: "alert" } : null,
      children,
    ),
    TextInput: ({ accessibilityLabel, editable, onChangeText, value }: any) => React.createElement(
      "textarea",
      {
        "aria-label": accessibilityLabel,
        disabled: !editable,
        onChange: (event: { currentTarget: { value: string } }) => onChangeText(event.currentTarget.value),
        value,
      },
    ),
    VideoView: () => React.createElement("video"),
    View: ({ children }: any) => React.createElement("div", null, children),
  };
});

vi.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: mocks.launchPicker,
  requestMediaLibraryPermissionsAsync: mocks.requestPermission,
}));

vi.mock("expo-file-system", () => ({
  File: class {
    size = mocks.actualFileSize;
    constructor(_uri: string) {}
  },
}));

vi.mock("expo-video", () => ({
  VideoView: () => null,
  useVideoPlayer: () => ({
    addListener: () => ({ remove: vi.fn() }),
    duration: 10,
    pause: mocks.playerPause,
    playing: false,
    replace: mocks.playerReplace,
  }),
}));

vi.mock("lucide-react-native", async () => {
  const React = await import("react");
  return { Plus: () => React.createElement("span", null, "+") };
});

vi.mock("../contexts/NativeAuthProvider", () => ({
  useNativeAuth: () => ({ session: { user: { id: "clips-user" } } }),
}));

vi.mock("../contexts/NativeThemeProvider", () => ({
  NATIVE_THEME_COLORS: {
    dark: { text: "#fff", accent: "#fff", accentText: "#000" },
  },
  useNativeTheme: () => ({ theme: "dark" }),
}));

vi.mock("../lib/clipUploadManager", () => ({
  enqueueNativeClipUpload: mocks.enqueue,
}));

vi.mock("../lib/clipMultipart", () => ({
  getClipUploadPolicy: mocks.getUploadPolicy,
}));

function selectedVideo(overrides: Record<string, unknown> = {}) {
  return {
    uri: "file:///videos/clip.mp4",
    type: "video/mp4",
    fileName: "clip.mp4",
    fileSize: 1024,
    width: 1080,
    height: 1920,
    duration: 12_000,
    ...overrides,
  };
}

async function openComposer(video = selectedVideo(), actualFileSize = video.fileSize) {
  mocks.actualFileSize = actualFileSize;
  mocks.launchPicker.mockResolvedValue({ canceled: false, assets: [video] });
  fireEvent.click(screen.getByRole("button", { name: "Create a Clip" }));
  await screen.findByRole("textbox", { name: "Add a caption" });
}

describe("NativeClipShareButton", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requestPermission.mockResolvedValue({ granted: true });
    mocks.launchPicker.mockResolvedValue({ canceled: true, assets: [] });
    mocks.enqueue.mockResolvedValue("clip-job");
    mocks.getUploadPolicy.mockResolvedValue({
      maxUploadBytes: 20_000_000,
      directUploadMaxBytes: 20_000_000,
      multipartEnabled: false,
    });
  });

  it("requests video-only library access and leaves the composer closed on cancellation", async () => {
    render(<NativeClipShareButton />);
    fireEvent.click(screen.getByRole("button", { name: "Create a Clip" }));

    await waitFor(() => expect(mocks.launchPicker).toHaveBeenCalledWith(expect.objectContaining({
      mediaTypes: ["videos"],
      allowsEditing: false,
      allowsMultipleSelection: false,
      selectionLimit: 1,
    })));
    expect(mocks.requestPermission).toHaveBeenCalledOnce();
    expect(screen.queryByRole("textbox", { name: "Add a caption" })).toBeNull();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("allows a video longer than 20 seconds", async () => {
    render(<NativeClipShareButton />);
    await openComposer(selectedVideo({ duration: 5 * 60 * 1000 }));

    expect(screen.queryByText(/20 seconds or shorter/)).toBeNull();
    expect(screen.getByRole("button", { name: "Post Clip" }).hasAttribute("disabled")).toBe(false);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("blocks a video over the configured limit immediately after selection", async () => {
    render(<NativeClipShareButton />);
    mocks.actualFileSize = 20_000_001;
    mocks.launchPicker.mockResolvedValue({
      canceled: false,
      assets: [selectedVideo({ fileSize: 20_000_001 })],
    });
    fireEvent.click(screen.getByRole("button", { name: "Create a Clip" }));

    await waitFor(() => expect(mocks.alert).toHaveBeenCalledWith(
      "Video too large",
      "Sorry, we can't upload videos over 20 MB right now. Please choose a smaller video.",
    ));
    expect(screen.queryByRole("textbox", { name: "Add a caption" })).toBeNull();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("uses the actual local file size rather than the picker-reported size", async () => {
    render(<NativeClipShareButton />);
    mocks.actualFileSize = 20_000_001;
    mocks.launchPicker.mockResolvedValue({
      canceled: false,
      assets: [selectedVideo({ fileSize: 100 })],
    });
    fireEvent.click(screen.getByRole("button", { name: "Create a Clip" }));

    await waitFor(() => expect(mocks.alert).toHaveBeenCalledWith(
      "Video too large",
      "Sorry, we can't upload videos over 20 MB right now. Please choose a smaller video.",
    ));
    expect(screen.queryByRole("textbox", { name: "Add a caption" })).toBeNull();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("allows a video exactly at the configured size limit", async () => {
    render(<NativeClipShareButton />);
    await openComposer(selectedVideo({ fileSize: 20_000_000 }), 20_000_000);

    expect(screen.getByRole("textbox", { name: "Add a caption" })).toBeTruthy();
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it("allows a video one byte below the configured size limit", async () => {
    render(<NativeClipShareButton />);
    await openComposer(selectedVideo({ fileSize: 19_999_999 }), 19_999_999);

    expect(screen.getByRole("textbox", { name: "Add a caption" })).toBeTruthy();
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it("allows an empty caption and persists the job before the editor closes", async () => {
    render(<NativeClipShareButton />);
    await openComposer();
    fireEvent.click(screen.getByRole("button", { name: "Post Clip" }));

    await waitFor(() => expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      id: expect.stringMatching(/^clip-/),
      authorId: "clips-user",
      asset: expect.objectContaining({ uri: "file:///videos/clip.mp4", type: "video" }),
      caption: "",
      onPreparationProgress: expect.any(Function),
    })));
    expect(mocks.alert).toHaveBeenCalledWith("Clip upload started", "You can follow its progress in Clips.");
    expect(screen.queryByRole("textbox", { name: "Add a caption" })).toBeNull();
  });

  it("retains the selected video and caption after preparation failure for retry", async () => {
    mocks.enqueue
      .mockRejectedValueOnce(new Error("Upload failed"))
      .mockResolvedValueOnce("clip-job");
    render(<NativeClipShareButton />);
    await openComposer();
    const caption = screen.getByRole("textbox", { name: "Add a caption" });
    fireEvent.change(caption, { target: { value: "A first Clip" } });

    fireEvent.click(screen.getByRole("button", { name: "Post Clip" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Upload failed");
    expect((screen.getByRole("textbox", { name: "Add a caption" }) as HTMLTextAreaElement).value).toBe("A first Clip");
    expect(screen.getByText("clip.mp4")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Post Clip" }));
    await waitFor(() => expect(mocks.enqueue).toHaveBeenCalledTimes(2));
    expect(mocks.enqueue.mock.calls[0][0]).toMatchObject({ caption: "A first Clip" });
    expect(mocks.enqueue.mock.calls[1][0]).toMatchObject({ caption: "A first Clip" });
    expect(mocks.enqueue.mock.calls[1][0].id).toBe(mocks.enqueue.mock.calls[0][0].id);
  });

  it("prevents concurrent duplicate submissions", async () => {
    let finishPublish: ((jobId: string) => void) | undefined;
    mocks.enqueue.mockImplementation(() => new Promise<string>((resolve) => {
      finishPublish = resolve;
    }));
    render(<NativeClipShareButton />);
    await openComposer();

    const postButton = screen.getByRole("button", { name: "Post Clip" });
    fireEvent.click(postButton);
    fireEvent.click(postButton);
    expect(mocks.enqueue).toHaveBeenCalledOnce();

    finishPublish?.("clip-job");
    await waitFor(() => expect(mocks.alert).toHaveBeenCalledOnce());
  });

  it("shows a permission error when media-library access is denied", async () => {
    mocks.requestPermission.mockResolvedValue({ granted: false });
    render(<NativeClipShareButton />);
    fireEvent.click(screen.getByRole("button", { name: "Create a Clip" }));

    await waitFor(() => expect(mocks.alert).toHaveBeenCalledWith(
      "Video access needed",
      expect.stringContaining("Allow photo and video access"),
    ));
    expect(mocks.launchPicker).not.toHaveBeenCalled();
  });
});
