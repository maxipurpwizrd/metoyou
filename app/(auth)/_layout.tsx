import { ActivityIndicator, StyleSheet, View } from "react-native";
import { Redirect, Stack, useLocalSearchParams, type Href } from "expo-router";
import { useNativeAuth } from "../../src/native/contexts/NativeAuthProvider";
import { getSafeNativeAuthReturnTo } from "../../src/native/lib/deepLinks";

export default function AuthLayout() {
  const { status, loading } = useNativeAuth();
  const params = useLocalSearchParams<{ returnTo?: string | string[] }>();
  const rawReturnTo = Array.isArray(params.returnTo) ? params.returnTo[0] : params.returnTo;
  const returnTo = getSafeNativeAuthReturnTo(rawReturnTo);

  if (loading) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator color="#0284c7" />
      </View>
    );
  }

  if (status === "authenticated") {
    return <Redirect href={returnTo ? (returnTo as Href) : "/(app)/(tabs)"} />;
  }
  if (status === "offlineDeferred") return <Redirect href="/(app)/(tabs)" />;
  return <Stack screenOptions={{ headerShown: false, animation: "fade" }} />;
}

const styles = StyleSheet.create({
  loading: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#e8f8ff",
  },
});