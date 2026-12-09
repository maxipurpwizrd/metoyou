import { describe, expect, it } from "vitest";
import {
  buildInternalPlanningSystemPrompt,
  buildWizrdSystemPrompt,
} from "./wizrdBehavior.ts";

describe("WiZrd copyable message response guidance", () => {
  it("asks the response model to isolate ready-to-send text in a message block", () => {
    const prompt = buildWizrdSystemPrompt({ complexity: "direct" });

    expect(prompt).toContain("standalone, ready-to-use piece of text");
    expect(prompt).toContain(
      '<wizrd-copy type="message" title="Birthday wish">',
    );
    expect(prompt).toContain("never show or explain the block tags to the user");
  });

  it("keeps copy-block formatting instructions out of private planning output", () => {
    const prompt = buildInternalPlanningSystemPrompt();

    expect(prompt).not.toContain("<wizrd-copy");
  });
});
