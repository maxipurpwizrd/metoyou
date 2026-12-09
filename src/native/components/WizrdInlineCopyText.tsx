import { Platform, StyleSheet, Text, View } from "react-native";
import type { WizrdCopySegment } from "../lib/wizrdCopyableBlocks";
import WizrdCopyButton from "./WizrdCopyButton";

type Colors = {
  text: string;
  muted: string;
  control: string;
  border: string;
};

type Props = {
  segment: Extract<WizrdCopySegment, { kind: "block" }>;
  colors: Colors;
  canCopy: boolean;
};

const COPY_ACTIONS = {
  "copilot-prompt": { actionLabel: "Copy prompt", targetLabel: "prompt" },
  code: { actionLabel: "Copy code", targetLabel: "code" },
  message: { actionLabel: "Copy message", targetLabel: "message" },
  command: { actionLabel: "Copy command", targetLabel: "command" },
  generic: { actionLabel: "Copy text", targetLabel: "text" },
} as const;

const styles = StyleSheet.create({
  container: {
    overflow: "hidden",
    marginVertical: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
  },
  toolbar: {
    minHeight: 40,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingLeft: 11,
    paddingRight: 4,
  },
  title: { flex: 1, fontSize: 11, fontWeight: "800" },
  content: {
    paddingHorizontal: 11,
    paddingBottom: 10,
    fontSize: 13,
    lineHeight: 19,
  },
  code: {
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 12,
    lineHeight: 18,
  },
});

export default function WizrdInlineCopyText({
  segment,
  colors,
  canCopy,
}: Props) {
  const isCode = segment.type === "code" || segment.type === "command";

  return (
    <View
      style={[
        styles.container,
        { backgroundColor: colors.control, borderColor: colors.border },
      ]}
    >
      <View style={styles.toolbar}>
        <Text style={[styles.title, { color: colors.muted }]}>
          {segment.title}
        </Text>
        {canCopy && segment.complete
          ? (
            <WizrdCopyButton
              color={colors.text}
              content={segment.content}
              kind="block"
              mutedColor={colors.muted}
              {...COPY_ACTIONS[segment.type]}
            />
          )
          : null}
      </View>
      <Text
        selectable
        style={[
          styles.content,
          isCode && styles.code,
          { color: colors.text },
        ]}
      >
        {segment.content}
      </Text>
    </View>
  );
}