import { useEffect } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { Redirect, Stack, useGlobalSearchParams, useLocalSearchParams, usePathname, type Href } from "expo-router";
import { useNativeAuth } from "../../src/native/contexts/NativeAuthProvider";
import { NativeCallProvider } from "../../src/native/contexts/NativeCallProvider";
import { NativePresenceProvider } from "../../src/native/contexts/NativePresenceProvider";
import { getProtectedNativeReturnTo, getSafeNativeAuthReturnTo } from "../../src/native/lib/deepLinks";
import { initializeNativeClipUploadManager } from "../../src/native/lib/clipUploadManager";

export const unstable_settings = {
  initialRouteName: "(tabs)",
};

export default function AuthenticatedLayout() {
  const { session, loading, status } = useNativeAuth();
  const pathname = usePathname();
  const globalParams = useGlobalSearchParams();
  const incomingAuthParams = useLocalSearchParams<{ returnTo?: string | string[] }>();
  useEffect(() => {
    if (!session) return;
    void initializeNativeClipUploadManager().catch((cause: unknown) => {
      console.warn(
        "Could not restore saved Clip uploads.",
        cause instanceof Error ? cause.message : "The upload manager could not be initialized.",
      );
    });
  }, [session?.user.id]);

  const requestedReturnTo = Array.isArray(incomingAuthParams.returnTo)
    ? incomingAuthParams.returnTo[0]
    : incomingAuthParams.returnTo;
  const safeAuthReturnTo = getSafeNativeAuthReturnTo(requestedReturnTo);
  const protectedReturnTo = getProtectedNativeReturnTo(pathname, globalParams);

  if (loading) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator color="#0284c7" />
      </View>
    );
  }

  if (!session && status !== "offlineDeferred") {
    return (
      <Redirect
        href={protectedReturnTo
          ? { pathname: "/(auth)/login", params: { returnTo: protectedReturnTo } }
          : "/(auth)/login"}
      />
    );
  }
  if (status === "authenticated" && safeAuthReturnTo) {
    return <Redirect href={safeAuthReturnTo as Href} />;
  }
  return (
    <NativePresenceProvider>
      <NativeCallProvider>
        <>
          <Stack
            screenOptions={{
              headerShown: false,
              contentStyle: { backgroundColor: "transparent" },
            }}
          />
        </>
      </NativeCallProvider>
    </NativePresenceProvider>
  );
}

const styles = StyleSheet.create({
  loading: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#e8f8ff",
  },
});