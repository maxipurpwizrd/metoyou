import { beforeEach, describe, expect, it } from "vitest";
import {
  getNativeNetworkStatus,
  requireNativeConnectionForAction,
  reportNativeNetworkRequestFailure,
  reportNativeNetworkRequestSuccess,
  setNativeConnectivityOffline,
  subscribeToNativeOfflineActionAttempt,
} from "./networkStatus";

describe("native network status", () => {
  beforeEach(() => {
    setNativeConnectivityOffline(false, true, true);
    reportNativeNetworkRequestSuccess();
  });

  it("keeps request failures separate from physical connectivity", () => {
    reportNativeNetworkRequestFailure(new Error("Network request failed"));

    expect(getNativeNetworkStatus()).toMatchObject({
      isOffline: false,
      isConnectivityOffline: false,
      hasRequestFailure: true,
    });
  });

  it("does not let a successful request clear reported physical offline state", () => {
    setNativeConnectivityOffline(true, false, true);

    reportNativeNetworkRequestSuccess();

    expect(getNativeNetworkStatus()).toMatchObject({
      isOffline: true,
      isConnectivityOffline: true,
      hasRequestFailure: false,
    });
  });

  it("clears request failure after a successful request", () => {
    reportNativeNetworkRequestFailure(new Error("Network request failed"));

    reportNativeNetworkRequestSuccess();

    expect(getNativeNetworkStatus()).toMatchObject({
      isOffline: false,
      isConnectivityOffline: false,
      hasRequestFailure: false,
    });
  });

  it("blocks offline actions and notifies the app immediately", async () => {
    setNativeConnectivityOffline(true, false, false);
    let promptCount = 0;
    const unsubscribe = subscribeToNativeOfflineActionAttempt(() => {
      promptCount += 1;
    });

    await expect(requireNativeConnectionForAction()).resolves.toBe(false);
    expect(promptCount).toBe(1);

    unsubscribe();
  });

  it("treats a Wi-Fi connection without validated Internet as offline", async () => {
    setNativeConnectivityOffline(true, false, true);
    let probeCount = 0;
    let promptCount = 0;
    const unsubscribe = subscribeToNativeOfflineActionAttempt(() => {
      promptCount += 1;
    });

    await expect(requireNativeConnectionForAction(undefined, async () => {
      probeCount += 1;
      return true;
    })).resolves.toBe(false);

    expect(probeCount).toBe(0);
    expect(promptCount).toBe(1);
    unsubscribe();
  });

  it("probes a connected Wi-Fi network when Internet reachability is unknown", async () => {
    setNativeConnectivityOffline(false, null, true);
    let promptCount = 0;
    const unsubscribe = subscribeToNativeOfflineActionAttempt(() => {
      promptCount += 1;
    });
    let probeCount = 0;

    await expect(requireNativeConnectionForAction(undefined, async () => {
      probeCount += 1;
      return false;
    })).resolves.toBe(false);

    expect(probeCount).toBe(1);
    expect(promptCount).toBe(1);
    expect(getNativeNetworkStatus()).toMatchObject({
      isOffline: true,
      hasRequestFailure: true,
    });
    unsubscribe();
  });

  it("allows a connected Wi-Fi network after the Internet probe succeeds", async () => {
    setNativeConnectivityOffline(false, null, true);

    await expect(requireNativeConnectionForAction(undefined, async () => true)).resolves.toBe(true);

    expect(getNativeNetworkStatus()).toMatchObject({
      isOffline: false,
      hasRequestFailure: false,
    });
  });

  it("allows actions while connected without showing the offline prompt", async () => {
    let promptCount = 0;
    const unsubscribe = subscribeToNativeOfflineActionAttempt(() => {
      promptCount += 1;
    });

    await expect(requireNativeConnectionForAction()).resolves.toBe(true);
    expect(promptCount).toBe(0);

    unsubscribe();
  });
});
