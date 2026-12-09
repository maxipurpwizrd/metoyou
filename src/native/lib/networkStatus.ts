import { getNativeErrorMessage as presentNativeErrorMessage } from "./nativeErrorPresentation";
import { probeNativeInternetReachability } from "./nativeInternetProbe";

export type NativeNetworkStatus = {
  isOffline: boolean;
  isConnectivityOffline: boolean;
  hasRequestFailure: boolean;
  isKnown: boolean;
};

export const NATIVE_OFFLINE_MESSAGE = "Oops, you're not connected to the internet. Try checking your internet connection.";

type NetworkStatusListener = (status: NativeNetworkStatus) => void;
type AuthRejectionListener = () => void;
type OfflineActionAttemptListener = () => void;

const INTERNET_PROBE_CACHE_MS = 1_000;
let connectivityOffline = false;
let hasRequestFailure = false;
let connectivityKnown = false;
let internetReachable: boolean | null = null;
let lastProbeResult: boolean | null = null;
let lastProbeAt = 0;
let protectedRequestsAllowed = false;
let protectedRequestsDeferred = false;
let internetProbePromise: Promise<boolean> | null = null;
const listeners = new Set<NetworkStatusListener>();
const authRejectionListeners = new Set<AuthRejectionListener>();
const offlineActionAttemptListeners = new Set<OfflineActionAttemptListener>();
const offlineActionDismissCallbacks = new Set<() => void>();

function getStatus(): NativeNetworkStatus {
  return {
    isOffline: connectivityOffline,
    isConnectivityOffline: connectivityOffline,
    hasRequestFailure,
    isKnown: connectivityKnown,
  };
}

function publishStatus() {
  const status = getStatus();
  for (const listener of listeners) listener(status);
}

export function getNativeNetworkStatus() {
  return getStatus();
}

export function subscribeToNativeNetworkStatus(listener: NetworkStatusListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeToNativeAuthRejection(listener: AuthRejectionListener) {
  authRejectionListeners.add(listener);
  return () => {
    authRejectionListeners.delete(listener);
  };
}

export function subscribeToNativeOfflineActionAttempt(listener: OfflineActionAttemptListener) {
  offlineActionAttemptListeners.add(listener);
  return () => {
    offlineActionAttemptListeners.delete(listener);
  };
}

function notifyOfflineActionAttempt(onOfflinePromptDismiss?: () => void) {
  if (onOfflinePromptDismiss) offlineActionDismissCallbacks.add(onOfflinePromptDismiss);
  for (const listener of offlineActionAttemptListeners) listener();
}

export async function requireNativeConnectionForAction(
  onOfflinePromptDismiss?: () => void,
  probe: () => Promise<boolean> = probeNativeInternetReachability,
) {
  if (internetReachable === false || connectivityOffline && !hasRequestFailure) {
    notifyOfflineActionAttempt(onOfflinePromptDismiss);
    return false;
  }
  if (internetReachable === true && !hasRequestFailure) return true;
  if (lastProbeResult !== null && Date.now() - lastProbeAt < INTERNET_PROBE_CACHE_MS) {
    if (!lastProbeResult) notifyOfflineActionAttempt(onOfflinePromptDismiss);
    return lastProbeResult;
  }

  let reachable: boolean;
  try {
    if (!internetProbePromise) {
      internetProbePromise = probe().finally(() => {
        internetProbePromise = null;
      });
    }
    reachable = await internetProbePromise;
  } catch (cause) {
    console.warn("Could not verify internet reachability before the action.", cause);
    reachable = false;
  }

  lastProbeResult = reachable;
  lastProbeAt = Date.now();
  connectivityKnown = true;
  connectivityOffline = !reachable;
  hasRequestFailure = !reachable;
  publishStatus();
  if (!reachable) notifyOfflineActionAttempt(onOfflinePromptDismiss);
  return reachable;
}

export function dismissNativeOfflineActionPrompt() {
  for (const callback of offlineActionDismissCallbacks) callback();
  offlineActionDismissCallbacks.clear();
}

export function reportNativeAuthRejection() {
  for (const listener of authRejectionListeners) listener();
}

export function setNativeProtectedRequestsAllowed(allowed: boolean, deferred = false) {
  protectedRequestsAllowed = allowed;
  protectedRequestsDeferred = !allowed && deferred;
}

export function canMakeNativeProtectedRequest() {
  return protectedRequestsAllowed;
}

export function areNativeProtectedRequestsDeferred() {
  return protectedRequestsDeferred;
}

export function setNativeConnectivityOffline(
  isOffline: boolean,
  reportedInternetReachable: boolean | null,
  isConnected: boolean | null = null,
) {
  if (isOffline || reportedInternetReachable !== null || isConnected === true) connectivityKnown = true;
  connectivityOffline = isOffline;
  internetReachable = reportedInternetReachable;
  lastProbeResult = null;
  lastProbeAt = 0;
  if (reportedInternetReachable === true) hasRequestFailure = false;
  publishStatus();
}

export function isNativeNetworkRequestError(cause: unknown): cause is Error {
  if (!(cause instanceof Error) || cause.name === "AbortError") return false;
  if (cause.name === "AuthRetryableFetchError") return true;
  if (cause.message.includes(NATIVE_OFFLINE_MESSAGE)) return true;
  return /unknownhostexception|unable to resolve host|name or service not known|enotfound|eai_again|network request failed|failed to fetch|fetch failed|network error|connection (?:failed|lost|reset|refused)|timed? out|offline|dns/i.test(cause.message);
}

export function getNativeErrorMessage(cause: unknown, _fallback: string) {
  return presentNativeErrorMessage(cause);
}

export function reportNativeNetworkRequestFailure(cause: unknown) {
  if (!isNativeNetworkRequestError(cause)) return;
  connectivityKnown = true;
  if (hasRequestFailure) return;
  hasRequestFailure = true;
  publishStatus();
}

export function reportNativeNetworkRequestSuccess() {
  const shouldPublish = !connectivityKnown || hasRequestFailure;
  connectivityKnown = true;
  hasRequestFailure = false;
  if (shouldPublish) publishStatus();
}
