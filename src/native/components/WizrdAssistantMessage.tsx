import Markdown, { type RenderRules } from "react-native-markdown-display";
import type { WizrdCopySegment } from "../lib/wizrdCopyableBlocks";
import { parseWizrdCopySegments } from "../lib/wizrdCopyableBlocks";
import { createNativeWizrdCodeBlockRenderer } from "./NativeWizrdCodeBlock";
import WizrdInlineCopyText from "./WizrdInlineCopyText";

type Colors = {
  text: string;
  muted: string;
  control: string;
  border: string;
};

type Props = {
  content: string;
  colors: Colors;
  canCopyBlocks: boolean;
};

function createMarkdownRules(
  colors: Colors,
  canCopyBlocks: boolean,
): RenderRules | undefined {
  if (!canCopyBlocks) return undefined;
  const renderCodeBlock = createNativeWizrdCodeBlockRenderer(colors);
  return { fence: renderCodeBlock, code_block: renderCodeBlock };
}

export default function WizrdAssistantMessage({
  content,
  colors,
  canCopyBlocks,
}: Props) {
  const segments = parseWizrdCopySegments(content);
  const markdownRules = createMarkdownRules(colors, canCopyBlocks);
  const markdownStyle = {
    body: { color: colors.text, fontSize: 14, lineHeight: 21 },
    text: { color: colors.text },
    paragraph: {
      color: colors.text,
      marginTop: 0,
      marginBottom: 7,
      fontSize: 14,
      lineHeight: 21,
    },
    heading1: {
      color: colors.text,
      fontSize: 21,
      fontWeight: "900" as const,
      marginTop: 5,
      marginBottom: 7,
    },
    heading2: {
      color: colors.text,
      fontSize: 18,
      fontWeight: "900" as const,
      marginTop: 5,
      marginBottom: 6,
    },
    heading3: {
      color: colors.text,
      fontSize: 16,
      fontWeight: "800" as const,
      marginTop: 4,
      marginBottom: 5,
    },
    bullet_list: { marginTop: 2, marginBottom: 7 },
    ordered_list: { marginTop: 2, marginBottom: 7 },
    list_item: { marginVertical: 2 },
    code_inline: {
      color: colors.text,
      backgroundColor: colors.control,
      borderRadius: 4,
    },
    code_block: {
      color: colors.text,
      backgroundColor: colors.control,
      borderRadius: 8,
      padding: 8,
    },
    fence: {
      color: colors.text,
      backgroundColor: colors.control,
      borderRadius: 8,
      padding: 8,
    },
    blockquote: {
      borderLeftColor: "#8b5cf6",
      borderLeftWidth: 3,
      paddingLeft: 9,
      opacity: 0.9,
    },
    link: { color: "#93c5fd", textDecorationLine: "underline" as const },
    strong: { color: colors.text, fontWeight: "900" as const },
    em: { color: colors.text, fontStyle: "italic" as const },
    hr: { backgroundColor: colors.border },
  };

  return (
    <>
      {segments.map((segment: WizrdCopySegment, index) =>
        segment.kind === "block"
          ? (
            <WizrdInlineCopyText
              canCopy={canCopyBlocks}
              colors={colors}
              key={`block-${index}`}
              segment={segment}
            />
          )
          : segment.content
          ? (
            <Markdown
              key={`text-${index}`}
              rules={markdownRules}
              style={markdownStyle}
            >
              {segment.content}
            </Markdown>
          )
          : null
      )}
    </>
  );
}