export type WizrdCopyBlockType =
  | "copilot-prompt"
  | "code"
  | "message"
  | "command"
  | "generic";

export type WizrdCopySegment =
  | { kind: "text"; content: string }
  | {
    kind: "block";
    type: WizrdCopyBlockType;
    title: string;
    content: string;
    complete: boolean;
  };

const OPEN_TAG = "<wizrd-copy";
const CLOSE_TAG = "</wizrd-copy>";
const DEFAULT_TITLES: Record<WizrdCopyBlockType, string> = {
  "copilot-prompt": "Prompt",
  code: "Code",
  message: "Message",
  command: "Command",
  generic: "Copyable text",
};
const BLOCK_TYPES = new Set<WizrdCopyBlockType>([
  "copilot-prompt",
  "code",
  "message",
  "command",
  "generic",
]);

function parseOpeningTag(
  tag: string,
): { type: WizrdCopyBlockType; title: string } | null {
  if (!/^<wizrd-copy(?:\s|>)/i.test(tag) || !tag.endsWith(">")) return null;

  const attributesText = tag.slice(OPEN_TAG.length, -1);
  const attributes: Record<string, string> = {};
  let remaining = attributesText;

  while (remaining.trim()) {
    const match =
      /^\s+([a-z][a-z0-9-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(
        remaining,
      );
    if (!match) return null;
    const name = match[1].toLowerCase();
    if (name !== "type" && name !== "title") return null;
    if (Object.hasOwn(attributes, name)) return null;
    attributes[name] = match[2] ?? match[3] ?? "";
    remaining = remaining.slice(match[0].length);
  }

  const type = attributes.type?.toLowerCase() as WizrdCopyBlockType | undefined;
  if (!type || !BLOCK_TYPES.has(type)) return null;

  const title = attributes.title
    ?.replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);

  return { type, title: title || DEFAULT_TITLES[type] };
}

function removeBoundaryNewlines(content: string): string {
  return content.replace(/^(?:\r\n|\n|\r)/, "").replace(/(?:\r\n|\n|\r)$/, "");
}

function removePartialClosingTag(content: string): string {
  const lowerContent = content.toLowerCase();
  for (let length = Math.min(CLOSE_TAG.length - 1, content.length); length > 0; length--) {
    if (CLOSE_TAG.startsWith(lowerContent.slice(-length))) {
      return content.slice(0, -length);
    }
  }
  return content;
}

function removePartialOpeningTagSuffix(content: string): string {
  const lowerContent = content.toLowerCase();
  for (let length = Math.min(OPEN_TAG.length - 1, content.length); length > 0; length--) {
    if (OPEN_TAG.startsWith(lowerContent.slice(-length))) {
      return content.slice(0, -length);
    }
  }
  return content;
}

export function parseWizrdCopySegments(source: string): WizrdCopySegment[] {
  const segments: WizrdCopySegment[] = [];
  const lowerSource = source.toLowerCase();
  let cursor = 0;

  const appendText = (content: string) => {
    const safeContent = content.replace(/<\/wizrd-copy\s*>/gi, "");
    if (!safeContent) return;
    const previous = segments.at(-1);
    if (previous?.kind === "text") {
      previous.content += safeContent;
    } else {
      segments.push({ kind: "text", content: safeContent });
    }
  };

  while (cursor < source.length) {
    const openingIndex = lowerSource.indexOf(OPEN_TAG, cursor);
    if (openingIndex < 0) {
      appendText(removePartialOpeningTagSuffix(source.slice(cursor)));
      break;
    }

    appendText(source.slice(cursor, openingIndex));
    const tagEnd = source.indexOf(">", openingIndex + OPEN_TAG.length);
    if (tagEnd < 0) break;

    const openingTag = source.slice(openingIndex, tagEnd + 1);
    const parsedTag = parseOpeningTag(openingTag);
    cursor = tagEnd + 1;
    if (!parsedTag) continue;

    const closingIndex = lowerSource.indexOf(CLOSE_TAG, cursor);
    if (closingIndex < 0) {
      const partialContent = removePartialClosingTag(source.slice(cursor));
      segments.push({
        kind: "block",
        ...parsedTag,
        content: removeBoundaryNewlines(partialContent),
        complete: false,
      });
      break;
    }

    segments.push({
      kind: "block",
      ...parsedTag,
      content: removeBoundaryNewlines(source.slice(cursor, closingIndex)),
      complete: true,
    });
    cursor = closingIndex + CLOSE_TAG.length;
  }

  return segments;
}

export function getWizrdMessageCopyContent(content: string): string {
  const segments = parseWizrdCopySegments(content);
  const plainText = segments.map((segment) => segment.content).join("");
  if (
    !segments.some((segment) => segment.kind === "block") &&
    plainText === content
  ) {
    return content;
  }
  return plainText;
}