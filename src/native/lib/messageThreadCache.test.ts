import { describe, expect, it } from "vitest";
import {
  buildNativeChatRouteMetadata,
  parseNativeMessageThreadCache,
} from "./messageThreadCache";

describe("native message thread cache metadata", () => {
  it("reads legacy cached thread summaries without requiring avatar fields", () => {
    const [thread] = parseNativeMessageThreadCache(JSON.stringify([{
      conversationId: "conversation-1",
      otherId: "recipient-1",
      otherUsername: "alex",
      lastText: "Hi",
    }]));

    expect(thread).toMatchObject({
      conversationId: "conversation-1",
      otherId: "recipient-1",
      otherUsername: "alex",
      otherProfilePic: null,
    });
    expect(buildNativeChatRouteMetadata(thread)).toEqual({
      recipientId: "recipient-1",
      conversationId: "conversation-1",
      recipientName: "alex",
      recipientUsername: "alex",
    });
  });

  it("preserves cached recipient display metadata in chat navigation parameters", () => {
    const [thread] = parseNativeMessageThreadCache(JSON.stringify([{
      conversationId: "conversation-2",
      otherId: "recipient-2",
      otherUsername: "sam",
      otherName: "Sam",
      otherProfilePic: "https://cdn.example/avatar.jpg",
    }]));

    expect(buildNativeChatRouteMetadata(thread)).toEqual({
      recipientId: "recipient-2",
      conversationId: "conversation-2",
      recipientName: "Sam",
      recipientUsername: "sam",
      recipientAvatar: "https://cdn.example/avatar.jpg",
    });
  });
});
