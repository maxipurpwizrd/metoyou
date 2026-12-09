import type { RealtimeChannel } from "@supabase/supabase-js";
import {
  cacheDirectory,
  deleteAsync,
  downloadAsync,
  getInfoAsync,
} from "expo-file-system/legacy";
import type { Message } from "../../types/message";
import {
  createSupabaseMediaReferenceResolver,
  parseMediaReference,
} from "../../lib/mediaReference";
import { getNativePublicProfileById } from "./profile";
import {
  deleteNativeR2Media,
  uploadNativePrivateR2Media,
} from "./r2MediaUpload";
import { nativeSupabase } from "./supabase";

export type NativeChatAttachment = {
  uri: string;
  name: string;
  mimeType: string;
  size: number | null;
  kind: "image" | "video" | "file";
};

export type NativeChatUpload = {
  imageUrl?: string;
  videoUrl?: string;
  audioUrl?: string;
  attachmentMetadata?: Record<string, unknown>;
};

export type NativeMessageCursor = {
  createdAt: string;
  id: string;
};

const MAX_CHAT_ATTACHMENT_BYTES = 25 * 1024 * 1024;
let privateMediaResolver: ReturnType<typeof createSupabaseMediaReferenceResolver> | null = null;
let privateMediaResolverScope: string | null = null;

function safeErrorName(cause: unknown) {
  return cause instanceof Error ? cause.name : "UnknownError";
}

function getPrivateMediaResolver(userId: string) {
  if (!privateMediaResolver || privateMediaResolverScope !== userId) {
    privateMediaResolver = createSupabaseMediaReferenceResolver(nativeSupabase, {
      cacheScope: userId,
    });
    privateMediaResolverScope = userId;
  }
  return privateMediaResolver;
}

export async function resolveNativeChatMediaUrl(
  reference: string,
  messageId: string,
  userId: string,
  refresh = false,
) {
  if (parseMediaReference(reference).kind !== "r2-private") return reference;
  const resolver = getPrivateMediaResolver(userId);
  return refresh
    ? resolver.refresh(reference, messageId)
    : resolver.resolve(reference, messageId);
}

export function clearNativeChatMediaUrlCache() {
  privateMediaResolver?.clearPrivateUrlCache();
  privateMediaResolver = null;
  privateMediaResolverScope = null;
}

async function uploadChatFile(input: {
  conversationId: string;
  uri: string;
  mimeType: string;
  sizeBytes?: number | null;
}) {
  if (input.sizeBytes !== undefined && input.sizeBytes !== null &&
    input.sizeBytes > MAX_CHAT_ATTACHMENT_BYTES) {
    throw new Error("Attachments must be 25 MB or smaller.");
  }
  return uploadNativePrivateR2Media({
    category: "message-attachment",
    conversationId: input.conversationId,
    uri: input.uri,
    contentType: input.mimeType,
    sizeBytes: input.sizeBytes ?? undefined,
  });
}

export async function uploadNativeChatAttachment(
  attachment: NativeChatAttachment,
  conversationId: string,
): Promise<NativeChatUpload> {
  if (attachment.size !== null && attachment.size > MAX_CHAT_ATTACHMENT_BYTES) {
    throw new Error("Attachments must be 25 MB or smaller.");
  }
  const url = await uploadChatFile({
    conversationId,
    uri: attachment.uri,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.size,
  });

  if (attachment.kind === "image") return { imageUrl: url };
  if (attachment.kind === "video") return { videoUrl: url };
  return {
    attachmentMetadata: {
      attachment_url: url,
      attachment_name: attachment.name,
      attachment_mime_type: attachment.mimeType,
      attachment_size: attachment.size,
    },
  };
}

export async function uploadNativeVoiceNote(uri: string, conversationId: string) {
  return uploadChatFile({
    conversationId,
    uri,
    mimeType: "audio/mp4",
  });
}

async function isNativeChatMediaReferenced(reference: string) {
  const checks = [
    nativeSupabase.from("messages").select("id").eq("image_url", reference).limit(1),
    nativeSupabase.from("messages").select("id").eq("video_url", reference).limit(1),
    nativeSupabase.from("messages").select("id").eq("audio_url", reference).limit(1),
    nativeSupabase
      .from("messages")
      .select("id")
      .contains("metadata", { attachment_url: reference })
      .limit(1),
  ];
  for (const check of checks) {
    const { data, error } = await check;
    if (error) throw error;
    if (data?.length) return true;
  }
  return false;
}

export async function cleanupUnreferencedNativeChatUpload(
  upload: NativeChatUpload,
  conversationId: string,
) {
  const candidates = [
    upload.imageUrl,
    upload.videoUrl,
    upload.audioUrl,
    upload.attachmentMetadata?.attachment_url,
  ];
  const references = [...new Set(candidates.filter(
    (candidate): candidate is string => typeof candidate === "string",
  ))];
  for (const reference of references) {
    const parsed = parseMediaReference(reference);
    if (parsed.kind !== "r2-private" || !parsed.objectKey) continue;
    const segments = parsed.objectKey.split("/");
    if (parsed.category !== "message-attachment" || segments[2] !== conversationId) {
      console.warn("Skipped cleanup of a private chat attachment with a mismatched conversation.");
      continue;
    }
    try {
      if (await isNativeChatMediaReferenced(reference)) {
        console.warn("Skipped cleanup of a private chat attachment that is still referenced.");
        continue;
      }
      await deleteNativeR2Media(reference);
    } catch (cleanupCause) {
      console.warn(
        "Could not clean up an unsent private chat attachment.",
        safeErrorName(cleanupCause),
      );
    }
  }
}

function getForwardedContentType(
  reference: string,
  kind: "image" | "video" | "audio" | "file",
  metadataType?: unknown,
) {
  if (typeof metadataType === "string" && metadataType.includes("/")) {
    return metadataType;
  }
  const extension = parseMediaReference(reference).objectKey
    ?.split("/")
    .at(-1)
    ?.split(".")
    .at(-1)
    ?.toLowerCase();
  const types: Record<string, string> = {
    aac: "audio/aac",
    csv: "text/csv",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    heic: "image/heic",
    heif: "image/heif",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    m4a: "audio/mp4",
    mp3: "audio/mpeg",
    mov: "video/quicktime",
    mp4: "video/mp4",
    ogg: "audio/ogg",
    pdf: "application/pdf",
    png: "image/png",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    rtf: "application/rtf",
    txt: "text/plain",
    wav: "audio/wav",
    webm: kind === "video" ? "video/webm" : "audio/webm",
    webp: "image/webp",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return types[extension ?? ""] ?? (kind === "image"
    ? "image/jpeg"
    : kind === "video"
      ? "video/mp4"
      : kind === "audio"
        ? "audio/mp4"
        : "application/octet-stream");
}

async function copyPrivateChatMediaForForward(
  reference: string,
  contentType: string,
  sourceMessageId: string,
  destinationConversationId: string,
  userId: string,
) {
  const parsed = parseMediaReference(reference);
  if (parsed.kind !== "r2-private") return reference;
  if (parsed.category !== "message-attachment") {
    throw new Error("This private attachment cannot be forwarded from chat.");
  }
  if (!cacheDirectory) throw new Error("Temporary media storage is unavailable.");
  const signedUrl = await resolveNativeChatMediaUrl(reference, sourceMessageId, userId);
  const localUri = `${cacheDirectory}/chat-forward-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
  try {
    const downloaded = await downloadAsync(signedUrl, localUri);
    if (downloaded.status < 200 || downloaded.status >= 300) {
      throw new Error(`The forwarded attachment could not be downloaded (${downloaded.status}).`);
    }
    const info = await getInfoAsync(localUri);
    if (!info.exists || info.isDirectory || !Number.isSafeInteger(info.size) || info.size <= 0) {
      throw new Error("The forwarded attachment could not be read.");
    }
    if (info.size > MAX_CHAT_ATTACHMENT_BYTES) {
      throw new Error("Attachments must be 25 MB or smaller.");
    }
    return await uploadNativePrivateR2Media({
      category: "message-attachment",
      conversationId: destinationConversationId,
      contentType,
      uri: localUri,
      sizeBytes: info.size,
    });
  } finally {
    try {
      await deleteAsync(localUri, { idempotent: true });
    } catch (cleanupCause) {
      console.warn(
        "Could not remove a temporary forwarded chat attachment.",
        safeErrorName(cleanupCause),
      );
    }
  }
}

export async function prepareNativeChatForwardUpload(
  message: Message,
  destinationConversationId: string,
  userId: string,
): Promise<NativeChatUpload> {
  const attachmentUrl = message.metadata?.attachment_url;
  const upload: NativeChatUpload = {
    imageUrl: message.image_url ?? undefined,
    videoUrl: message.video_url ?? undefined,
    audioUrl: message.audio_url ?? undefined,
    ...(typeof attachmentUrl === "string"
      ? {
          attachmentMetadata: {
            attachment_url: attachmentUrl,
            attachment_name: message.metadata?.attachment_name,
            attachment_mime_type: message.metadata?.attachment_mime_type,
            attachment_size: message.metadata?.attachment_size,
          },
        }
      : {}),
  };

  try {
    if (upload.imageUrl) {
      upload.imageUrl = await copyPrivateChatMediaForForward(
        upload.imageUrl,
        getForwardedContentType(upload.imageUrl, "image"),
        message.id,
        destinationConversationId,
        userId,
      );
    }
    if (upload.videoUrl) {
      upload.videoUrl = await copyPrivateChatMediaForForward(
        upload.videoUrl,
        getForwardedContentType(upload.videoUrl, "video"),
        message.id,
        destinationConversationId,
        userId,
      );
    }
    if (upload.audioUrl) {
      upload.audioUrl = await copyPrivateChatMediaForForward(
        upload.audioUrl,
        getForwardedContentType(upload.audioUrl, "audio"),
        message.id,
        destinationConversationId,
        userId,
      );
    }
    const forwardedAttachmentMetadata = upload.attachmentMetadata;
    const forwardedAttachmentUrl = forwardedAttachmentMetadata?.attachment_url;
    if (forwardedAttachmentMetadata && typeof forwardedAttachmentUrl === "string") {
      upload.attachmentMetadata = {
        ...forwardedAttachmentMetadata,
        attachment_url: await copyPrivateChatMediaForForward(
          forwardedAttachmentUrl,
          getForwardedContentType(
            forwardedAttachmentUrl,
            "file",
            forwardedAttachmentMetadata.attachment_mime_type,
          ),
          message.id,
          destinationConversationId,
          userId,
        ),
      };
    }
    return upload;
  } catch (cause) {
    await cleanupUnreferencedNativeChatUpload(upload, destinationConversationId);
    throw cause;
  }
}

export async function resolveNativeConversation(otherUserId: string) {
  if (!otherUserId) throw new Error("A conversation recipient is required.");
  const { data, error } = await nativeSupabase.rpc("resolve_or_create_conversation", {
    p_other_user_id: otherUserId,
  });
  if (error) throw error;

  const conversationId = typeof data === "string"
    ? data
    : data && typeof data === "object" && "id" in data && typeof data.id === "string"
      ? data.id
      : null;
  if (!conversationId) throw new Error("The conversation could not be opened.");

  const { data: conversation, error: conversationError } = await nativeSupabase
    .from("conversations")
    .select("id, user_1, user_2")
    .eq("id", conversationId)
    .maybeSingle();
  if (conversationError) throw conversationError;
  if (!conversation) throw new Error("The conversation could not be found.");

  return conversation;
}

export async function fetchNativeChatRecipient(userId: string) {
  const profile = await getNativePublicProfileById(userId);
  if (!profile) throw new Error("This profile could not be found.");
  return profile;
}

export async function fetchNativeConversationMessages(
  conversationId: string,
  before?: NativeMessageCursor,
  limit = 30,
): Promise<{ messages: Message[]; hasMore: boolean }> {
  let query = nativeSupabase
    .from("messages")
    .select("*")
    .eq("conversation_id", conversationId);
  if (before) {
    query = query.or(
      `created_at.lt.${before.createdAt},and(created_at.eq.${before.createdAt},id.lt.${before.id})`,
    );
  }
  const { data, error } = await query
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit + 1);
  if (error) throw error;
  const page = (data ?? []) as Message[];
  const hasMore = page.length > limit;
  return { messages: page.slice(0, limit).reverse(), hasMore };
}

export async function sendNativeMessage(
  conversationId: string,
  senderId: string,
  input: {
    text?: string;
    replyTo?: Message;
    upload?: NativeChatUpload;
    messageType?: string;
    forwarded?: boolean;
  },
): Promise<Message> {
  const metadata: Record<string, unknown> = {
    ...(input.upload?.attachmentMetadata ?? {}),
  };
  if (input.forwarded) metadata.forwarded = true;
  if (input.replyTo) {
    metadata.reply_to_id = input.replyTo.id;
    metadata.reply_to_text = input.replyTo.text ?? null;
  }
  const { data, error } = await nativeSupabase
    .from("messages")
    .insert({
      conversation_id: conversationId,
      sender_id: senderId,
      text: input.text?.trim() || null,
      image_url: input.upload?.imageUrl ?? null,
      video_url: input.upload?.videoUrl ?? null,
      audio_url: input.upload?.audioUrl ?? null,
      message_type: input.messageType ?? null,
      status: "sent",
      metadata: Object.keys(metadata).length ? metadata : null,
    })
    .select("*")
    .single();
  if (error) throw error;
  if (!data) throw new Error("The message was not saved.");

  const { error: conversationError } = await nativeSupabase
    .from("conversations")
    .update({ last_message_at: data.created_at })
    .eq("id", conversationId);
  if (conversationError) {
    console.error("Message was sent, but conversation activity could not be updated.", conversationError);
  }
  return data as Message;
}

export async function markNativeMessagesAsRead(conversationId: string, userId: string) {
  const { data: unreadMessages, error: fetchError } = await nativeSupabase
    .from("messages")
    .select("id")
    .eq("conversation_id", conversationId)
    .neq("sender_id", userId)
    .is("read_at", null);
  if (fetchError) throw fetchError;
  const ids = (unreadMessages ?? []).map((message) => message.id);
  if (!ids.length) return;

  const { error } = await nativeSupabase.rpc("mark_messages_read", {
    p_message_ids: ids,
  });
  if (error) throw error;
}

export function subscribeToNativeMessages(
  conversationId: string,
  onChange: (message: Message, event: "INSERT" | "UPDATE" | "DELETE") => void,
): RealtimeChannel {
  return nativeSupabase
    .channel(`native-messages:${conversationId}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "messages", filter: `conversation_id=eq.${conversationId}` },
      (payload) => {
        if (payload.eventType === "DELETE") {
          const deleted = payload.old as Partial<Message>;
          if (deleted.id) {
            onChange({ id: deleted.id } as Message, "DELETE");
          }
          return;
        }
        const message = payload.new as Message;
        if (message?.id) onChange(message, payload.eventType);
      },
    )
    .subscribe();
}

export async function editNativeMessage(messageId: string, senderId: string, text: string) {
  const { data, error } = await nativeSupabase
    .from("messages")
    .update({ text, edited_at: new Date().toISOString() })
    .eq("id", messageId)
    .eq("sender_id", senderId)
    .select("*")
    .single();
  if (error) throw error;
  return data as Message;
}

export async function deleteNativeMessage(messageId: string, senderId: string) {
  const { data, error } = await nativeSupabase
    .from("messages")
    .delete()
    .eq("id", messageId)
    .eq("sender_id", senderId)
    .select("id, conversation_id, image_url, video_url, audio_url, metadata");
  if (error) throw error;
  if (!data?.length) throw new Error("The message could not be found or deleted.");
  const deleted = data[0] as {
    conversation_id: string;
    image_url: string | null;
    video_url: string | null;
    audio_url: string | null;
    metadata: Record<string, unknown> | null;
  };
  await cleanupUnreferencedNativeChatUpload({
    imageUrl: deleted.image_url ?? undefined,
    videoUrl: deleted.video_url ?? undefined,
    audioUrl: deleted.audio_url ?? undefined,
    attachmentMetadata: deleted.metadata ?? undefined,
  }, deleted.conversation_id);
}

export async function reactToNativeMessage(messageId: string, emoji: string, action: "add" | "remove") {
  const { data, error } = await nativeSupabase.rpc("react_to_message", {
    p_message_id: messageId,
    p_emoji: emoji,
    p_action: action,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== "object" || !("id" in row)) {
    throw new Error("The reaction could not be saved.");
  }
  return row as { id: string; reactions: Record<string, string[]> };
}
