import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  NATIVE_DEVICE_LANGUAGE_KEY,
  readNativeDeviceLanguage,
  writeNativeDeviceLanguage,
} from "./nativeDevicePreferences";

const mocks = vi.hoisted(() => ({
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

describe("native device preferences", () => {
  beforeEach(() => mocks.storage.clear());

  it("restores the existing native language key and uses the provided fallback when absent", async () => {
    mocks.storage.set(NATIVE_DEVICE_LANGUAGE_KEY, "fr-fr");
    await expect(readNativeDeviceLanguage()).resolves.toBe("fr-fr");

    mocks.storage.delete(NATIVE_DEVICE_LANGUAGE_KEY);
    await expect(readNativeDeviceLanguage("en-street")).resolves.toBe("en-street");
  });

  it("persists language changes locally using the existing storage key", async () => {
    await writeNativeDeviceLanguage("en-street");

    await expect(readNativeDeviceLanguage()).resolves.toBe("en-street");
    expect(mocks.storage.get(NATIVE_DEVICE_LANGUAGE_KEY)).toBe("en-street");
  });
});
