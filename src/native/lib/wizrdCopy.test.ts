import { describe, expect, it } from "vitest";
import {
  canCopyWizrdMessage,
  getWizrdMessageCopyContent,
  getWizrdCodeBlockContent,
  getWizrdCodeBlockLanguage,
  parseWizrdCopySegments,
} from "./wizrdCopy";

describe("WiZrd copy content", () => {
  it.each([
    ["tsx", "  const value: number = 1;\n  console.log(value);", "tsx"],
    ["javascript", "  const value = 1;\n  console.log(value);", "javascript"],
    ["", "  const value = 1;\n  console.log(value);", null],
  ])(
    "copies fenced %s code without changing its text",
    (language, code, expectedLanguage) => {
      const block = {
        content: `${code}\n`,
        sourceInfo: language || undefined,
      };

      expect(getWizrdCodeBlockLanguage(block.sourceInfo)).toBe(
        expectedLanguage,
      );
      expect(getWizrdCodeBlockContent(block.content)).toBe(code);
    },
  );

  it("preserves whitespace and extracts multiple blocks independently", () => {
    const first = "function first() {\n    return 1;\n}";
    const second = "  const second = [\n    1,\n    2,\n  ];";
    const blocks = [
      { content: `${first}\n`, sourceInfo: "ts" },
      { content: `${second}\n`, sourceInfo: "js" },
    ];

    expect(blocks).toHaveLength(2);
    expect(blocks.map((block) => getWizrdCodeBlockContent(block.content)))
      .toEqual([
        first,
        second,
      ]);
  });

  it("does not truncate long code or assistant message content", () => {
    const longCode = Array.from(
      { length: 1200 },
      (_, index) => `  line${index};`,
    ).join("\n");
    const block = { content: `${longCode}\n`, sourceInfo: "js" };
    const fullMessage = `Intro\n\n\`\`\`js\n${longCode}\n\`\`\`\n\nConclusion`;

    expect(getWizrdCodeBlockContent(block.content)).toBe(longCode);
    expect(fullMessage).toContain(longCode);
    expect(fullMessage.length).toBeGreaterThan(10_000);
  });

  it("allows copy only for complete assistant messages", () => {
    expect(canCopyWizrdMessage({ role: "assistant" })).toBe(true);
    expect(canCopyWizrdMessage({ role: "user" })).toBe(false);
    expect(canCopyWizrdMessage({ role: "assistant", isStreaming: true })).toBe(
      false,
    );
    expect(canCopyWizrdMessage({ role: "assistant", isIncomplete: true })).toBe(
      false,
    );
  });

  it("parses every supported copyable block type", () => {
    const types = ["copilot-prompt", "code", "message", "command", "generic"];
    const source = types.map((type, index) =>
      `<wizrd-copy type="${type}" title="Title ${index}">\ncontent ${index}\n</wizrd-copy>`
    ).join("\n\n");
    const segments = parseWizrdCopySegments(source);
    expect(segments.filter((segment) => segment.kind === "block")).toHaveLength(
      5,
    );
    expect(
      segments.filter((segment) => segment.kind === "block").map((segment) =>
        segment.type
      ),
    ).toEqual(types);
  });

  it("preserves ordinary text around multiple blocks and block whitespace", () => {
    const source =
      `Before the answer.\n\n<wizrd-copy type="command" title="Install">\ncd app\n  npm install\n</wizrd-copy>\n\nBetween.\n\n<wizrd-copy type="message" title="Email">Hello\n\nBest,\nMax</wizrd-copy>\n\nAfter.`;
    const segments = parseWizrdCopySegments(source);
    expect(segments.map((segment) => segment.kind)).toEqual([
      "text",
      "block",
      "text",
      "block",
      "text",
    ]);
    const command = segments[1];
    const message = segments[3];
    expect(command.kind === "block" && command.content).toBe(
      "cd app\n  npm install",
    );
    expect(message.kind === "block" && message.content).toBe(
      "Hello\n\nBest,\nMax",
    );
  });

  it("keeps markers split across chunks out of user-visible text", () => {
    const chunks = [
      "Here is ",
      "<wizrd",
      '-copy type="copilot-prompt" title="Reset',
      ' password prompt">\nImplement',
      " password reset",
      " with validation.\n</wiz",
      "rd-copy>",
      "\nDone.",
    ];
    let streamed = "";
    let lastSegments = parseWizrdCopySegments("");
    for (const chunk of chunks) {
      streamed += chunk;
      lastSegments = parseWizrdCopySegments(streamed);
    }
    expect(JSON.stringify(lastSegments)).not.toContain("<wizrd");
    expect(lastSegments).toContainEqual({
      kind: "text",
      content: "Here is ",
    });
    expect(lastSegments).toContainEqual({
      kind: "block",
      type: "copilot-prompt",
      title: "Reset password prompt",
      content: "Implement password reset with validation.",
      complete: true,
    });
  });

  it("handles incomplete and malformed blocks without leaking raw markers", () => {
    const incomplete = parseWizrdCopySegments(
      `Before\n<wizrd-copy type="code" title="Partial">\nconst x =`,
    );
    expect(incomplete).toContainEqual({
      kind: "block",
      type: "code",
      title: "Partial",
      content: "const x =",
      complete: false,
    });
    expect(JSON.stringify(incomplete)).not.toContain("<wizrd-copy");

    const malformed = parseWizrdCopySegments(
      `<wizrd-copy broken="yes">secret</wizrd-copy>`,
    );
    expect(JSON.stringify(malformed)).not.toContain("<wizrd-copy");
  });

  it("copies structured block contents without exposing their markers", () => {
    const source =
      `Before.\n\n<wizrd-copy type="command" title="Install">\ncd app\n</wizrd-copy>\n\nAfter.`;

    expect(getWizrdMessageCopyContent(source)).toBe(
      "Before.\n\ncd app\n\nAfter.",
    );
  });

  it("preserves ordinary Markdown when no structured blocks are present", () => {
    const source = "A normal answer.\n\n```ts\nconst value = 1;\n```";
    expect(getWizrdMessageCopyContent(source)).toBe(source);
  });

  it("removes malformed copy markers from copied content", () => {
    const source = `<wizrd-copy broken="yes">Keep this text</wizrd-copy>`;
    expect(getWizrdMessageCopyContent(source)).toBe("Keep this text");
  });
});
