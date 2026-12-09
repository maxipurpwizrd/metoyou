import type { MessageThread } from "../../types/message";

export type NativeMessageThread = MessageThread & {
  otherName?: string;
  otherProfilePic?: string | null;
};

export type NativeChatRouteMetadata = {
  recipientId: string;
  conversationId: string;
  recipientName?: string;
  recipientUsername?: string;
  recipientAvatar?: string;
};

export function parseNativeMessageThreadCache(raw: string): NativeMessageThread[] {
  const parsed: unknown = JSON.parse(raw);
  if (
    !Array.isArray(parsed) ||
    !parsed.every((thread) =>
      thread &&
      typeof thread.conversationId === "string" &&
      typeof thread.otherId === "string" &&
      typeof thread.otherUsername === "string"
    )
  ) {
    throw new Error("Saved conversations are invalid. Refresh to load them again.");
  }

  return parsed.map((thread) => ({
    ...thread,
    otherName: typeof thread.otherName === "string" ? thread.otherName : undefined,
    otherProfilePic: typeof thread.otherProfilePic === "string" ? thread.otherProfilePic : null,
  })) as NativeMessageThread[];
}

export function buildNativeChatRouteMetadata(thread: NativeMessageThread): NativeChatRouteMetadata {
  return {
    recipientId: thread.otherId,
    conversationId: thread.conversationId,
    recipientName: thread.otherName || thread.otherUsername,
    recipientUsername: thread.otherUsername,
    ...(thread.otherProfilePic ? { recipientAvatar: thread.otherProfilePic } : {}),
  };
}
