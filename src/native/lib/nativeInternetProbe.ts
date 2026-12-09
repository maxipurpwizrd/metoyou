const NATIVE_INTERNET_PROBE_TIMEOUT_MS = 1_500;

export async function probeNativeInternetReachability(): Promise<boolean> {
  const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
  if (!supabaseUrl) {
    throw new Error("Set EXPO_PUBLIC_SUPABASE_URL in .env to check the internet connection.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), NATIVE_INTERNET_PROBE_TIMEOUT_MS);
  try {
    await fetch(new URL("/auth/v1/health", supabaseUrl), {
      method: "HEAD",
      signal: controller.signal,
    });
    return true;
  } catch (cause) {
    if (controller.signal.aborted || cause instanceof TypeError) return false;
    throw cause;
  } finally {
    clearTimeout(timeout);
  }
}
