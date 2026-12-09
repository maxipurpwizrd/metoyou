import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearNativeAccountStorage } from "./nativeAccountStorage";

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
    async multiRemove(keys: string[]) {
      keys.forEach((key) => mocks.storage.delete(key));
    },
  },
}));

describe("native account storage cleanup", () => {
  beforeEach(() => mocks.storage.clear());

  it("clears account caches without deleting its device-local theme preference", async () => {
    mocks.storage.set("metoyou-threads:account-1", "cached threads");
    mocks.storage.set("metoyou-native-theme:account-1", "dark");

    await clearNativeAccountStorage("account-1");

    expect(mocks.storage.has("metoyou-threads:account-1")).toBe(false);
    expect(mocks.storage.get("metoyou-native-theme:account-1")).toBe("dark");
  });
});
