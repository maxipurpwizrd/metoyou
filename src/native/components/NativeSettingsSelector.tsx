import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { NativeThemePalette } from "../contexts/NativeThemeProvider";

export default function NativeSettingsSelector({
  title,
  selectedValue,
  expanded,
  onToggle,
  colors,
  children,
}: {
  title: string;
  selectedValue: string;
  expanded: boolean;
  onToggle: () => void;
  colors: NativeThemePalette;
  children: ReactNode;
}) {
  return (
    <View style={styles.container}>
      <Pressable
        accessibilityLabel={`${title}: ${selectedValue}`}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityHint={expanded ? "Collapse options" : "Expand options"}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.header,
          { backgroundColor: colors.raised, borderColor: colors.border },
          pressed && styles.pressed,
        ]}
      >
        <View style={styles.copy}>
          <Text style={[styles.title, { color: colors.text }]}>{title}</Text>
          <Text numberOfLines={1} style={[styles.value, { color: colors.muted }]}>{selectedValue}</Text>
        </View>
        <Text accessibilityElementsHidden style={[styles.chevron, { color: colors.muted }]}>
          {expanded ? "⌃" : "⌄"}
        </Text>
      </Pressable>
      {expanded ? <View style={styles.options}>{children}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 7 },
  header: {
    minHeight: 58,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderRadius: 17,
  },
  copy: { flex: 1, gap: 3 },
  title: { fontSize: 14, lineHeight: 20, fontWeight: "700" },
  value: { fontSize: 11, lineHeight: 16 },
  chevron: { width: 24, textAlign: "center", fontSize: 24, fontWeight: "700" },
  options: { gap: 7 },
  pressed: { opacity: 0.72 },
});
