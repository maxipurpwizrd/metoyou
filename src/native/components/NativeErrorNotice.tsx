import { Pressable, StyleSheet, Text, View } from "react-native";
import { getNativeErrorPresentation, reportNativeError } from "../lib/nativeErrorPresentation";
import { useNativeTheme, NATIVE_THEME_COLORS } from "../contexts/NativeThemeProvider";
import { useEffect } from "react";

export default function NativeErrorNotice({
  error,
  onRetry,
  compact = false,
}: {
  error: unknown;
  onRetry: () => void;
  compact?: boolean;
}) {
  const { theme } = useNativeTheme();
  const colors = NATIVE_THEME_COLORS[theme];
  const presentation = getNativeErrorPresentation(error);

  useEffect(() => {
    reportNativeError(error);
  }, [error]);

  return (
    <View
      accessibilityRole="alert"
      style={[
        styles.notice,
        compact && styles.compact,
        { backgroundColor: colors.surface, borderColor: colors.border },
      ]}
    >
      <View style={styles.copy}>
        <Text style={[styles.title, { color: colors.text }]}>{presentation.title}</Text>
        <Text style={[styles.message, { color: colors.muted }]}>{presentation.message}</Text>
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={onRetry}
        style={({ pressed }) => [
          styles.button,
          { backgroundColor: colors.accent },
          pressed && styles.pressed,
        ]}
      >
        <Text style={[styles.buttonText, { color: colors.accentText }]}>Try again</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  notice: {
    alignItems: "flex-start",
    gap: 12,
    padding: 14,
    borderWidth: 1,
    borderRadius: 18,
  },
  compact: { padding: 10, borderRadius: 14 },
  copy: { gap: 4 },
  title: { fontSize: 14, fontWeight: "800" },
  message: { fontSize: 12, lineHeight: 18 },
  button: {
    minHeight: 38,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
    borderRadius: 11,
  },
  buttonText: { fontSize: 12, fontWeight: "800" },
  pressed: { opacity: 0.72 },
});
