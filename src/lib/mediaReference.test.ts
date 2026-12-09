import { describe, expect, it, vi } from "vitest";
import {
  createMediaReferenceResolver,
  createPrivateMediaReference,
  parseMediaReference,
  resolvePublicMediaUrl,
  createSupabaseMediaReferenceResolver,
} from "./mediaReference";

const publicBaseUrl = "https://media.example.test/assets";

describe("media reference contract", () => {
  it("passes existing Supabase Storage URLs through unchanged", async () => {
    const legacyUrl =
      "https://project.supabase.co/storage/v1/object/public/posts-images/user/photo.jpg?cache=1";
    const resolver = createMediaReferenceResolver({
      cacheScope: "account-a",
      resolvePrivateUrl: vi.fn(),
    });

    expect(parseMediaReference(legacyUrl).kind).toBe("supabase-storage");
    await expect(resolver.resolve(legacyUrl)).resolves.toBe(legacyUrl);
  });

  it("recognizes and resolves a public R2 URL without rewriting it", async () => {
    const publicUrl = resolvePublicMediaUrl("user/post-image/photo.jpg", publicBaseUrl);
    const resolver = createMediaReferenceResolver({
      publicBaseUrl,
      cacheScope: "account-a",
      resolvePrivateUrl: vi.fn(),
    });

    expect(parseMediaReference(publicUrl, publicBaseUrl).kind).toBe("r2-public");
    expect(parseMediaReference(publicUrl, publicBaseUrl).objectKey)
      .toBe("user/post-image/photo.jpg");
    await expect(resolver.resolve(publicUrl)).resolves.toBe(publicUrl);
  });

  it("recognizes private references and resolves them through the provided resolver", async () => {
    const reference = createPrivateMediaReference(
      "message-attachment",
      "owner/message-attachment/conversation/photo.jpg",
    );
    const resolvePrivateUrl = vi.fn().mockResolvedValue({
      url: "https://signed.example.test/temporary",
      expiresIn: 300,
      expiresAt: Date.now() + 300_000,
    });
    const resolver = createMediaReferenceResolver({
      cacheScope: "account-a",
      resolvePrivateUrl,
    });

    expect(parseMediaReference(reference)).toMatchObject({
      kind: "r2-private",
      category: "message-attachment",
      objectKey: "owner/message-attachment/conversation/photo.jpg",
    });
    await expect(resolver.resolve(reference, "message-id")).resolves.toBe(
      "https://signed.example.test/temporary",
    );
    expect(resolvePrivateUrl).toHaveBeenCalledOnce();
  });

  it("resolves private references through the authenticated Supabase Edge Function API", async () => {
    const invoke = vi.fn().mockResolvedValue({
      data: {
        url: "https://signed.example.test/file",
        expiresIn: 300,
        expiresAt: Date.now() + 300_000,
      },
      error: null,
    });
    const resolver = createSupabaseMediaReferenceResolver({
      functions: { invoke },
    }, { cacheScope: "account-a" });
    const reference = createPrivateMediaReference(
      "message-attachment",
      "owner/message-attachment/conversation/photo.jpg",
    );

    await expect(resolver.resolve(reference, "message-id")).resolves.toBe(
      "https://signed.example.test/file",
    );
    expect(invoke).toHaveBeenCalledWith("media-storage", {
      body: {
        action: "resolve-private",
        reference,
        resourceId: "message-id",
      },
    });
  });

  it("rejects malformed or unknown references", async () => {
    const resolver = createMediaReferenceResolver({
      publicBaseUrl,
      cacheScope: "account-a",
      resolvePrivateUrl: vi.fn(),
    });

    expect(parseMediaReference("r2-private://v2/a/b/c/d").kind).toBe("unknown");
    expect(parseMediaReference("not a url").kind).toBe("unknown");
    expect(parseMediaReference("https://malicious.example/storage/v1/object/public/x/y").kind)
      .toBe("unknown");
    await expect(resolver.resolve("not a url")).rejects.toThrow(/invalid/i);
  });

  it("requires a configured HTTPS public URL and rejects the storage endpoint as its substitute", () => {
    expect(() => resolvePublicMediaUrl("user/post-image/a.jpg")).toThrow(
      /R2_PUBLIC_BASE_URL/,
    );
    expect(() =>
      resolvePublicMediaUrl("user/post-image/a.jpg", "http://media.example.test"),
    ).toThrow(/R2_PUBLIC_BASE_URL/);
  });

  it("caches private URLs only until safely before their actual expiry", async () => {
    let now = 1_000;
    const resolvePrivateUrl = vi.fn().mockResolvedValue({
      url: "https://signed.example.test/temporary",
      expiresIn: 60,
      expiresAt: 61_000,
    });
    const resolver = createMediaReferenceResolver({
      cacheScope: "account-a",
      now: () => now,
      privateUrlCacheSafetyMs: 10_000,
      privateUrlCacheMaximumMs: 20_000,
      resolvePrivateUrl,
    });
    const reference = createPrivateMediaReference(
      "support-attachment",
      "owner/support-attachment/ticket/file.pdf",
    );

    await resolver.resolve(reference, "ticket");
    now += 19_000;
    await resolver.resolve(reference, "ticket");
    expect(resolvePrivateUrl).toHaveBeenCalledOnce();

    now += 2_000;
    await resolver.resolve(reference, "ticket");
    expect(resolvePrivateUrl).toHaveBeenCalledTimes(2);
  });

  it("refreshes a private URL on demand without refreshing other references", async () => {
    const resolvePrivateUrl = vi.fn()
      .mockResolvedValueOnce({
        url: "https://signed.example.test/first",
        expiresIn: 300,
        expiresAt: Date.now() + 300_000,
      })
      .mockResolvedValueOnce({
        url: "https://signed.example.test/refreshed",
        expiresIn: 300,
        expiresAt: Date.now() + 300_000,
      });
    const resolver = createMediaReferenceResolver({
      cacheScope: "account-a",
      resolvePrivateUrl,
    });
    const reference = createPrivateMediaReference(
      "message-attachment",
      "owner/message-attachment/conversation/photo.jpg",
    );

    await expect(resolver.resolve(reference, "message-id")).resolves.toBe(
      "https://signed.example.test/first",
    );
    await expect(resolver.refresh(reference, "message-id")).resolves.toBe(
      "https://signed.example.test/refreshed",
    );
    expect(resolvePrivateUrl).toHaveBeenCalledTimes(2);
  });

  it("does not cache a URL if the remaining lifetime is within the safety window", async () => {
    const resolvePrivateUrl = vi.fn().mockResolvedValue({
      url: "https://signed.example.test/temporary",
      expiresIn: 20,
      expiresAt: Date.now() + 20_000,
    });
    const resolver = createMediaReferenceResolver({
      cacheScope: "account-a",
      resolvePrivateUrl,
    });
    const reference = createPrivateMediaReference(
      "message-attachment",
      "owner/message-attachment/conversation/photo.jpg",
    );

    await resolver.resolve(reference, "message-id");
    await resolver.resolve(reference, "message-id");
    expect(resolvePrivateUrl).toHaveBeenCalledTimes(2);
  });

  it("never returns an already-expired signed URL", async () => {
    const resolver = createMediaReferenceResolver({
      cacheScope: "account-a",
      now: () => 2_000,
      resolvePrivateUrl: vi.fn().mockResolvedValue({
        url: "https://signed.example.test/expired",
        expiresIn: 300,
        expiresAt: 1_999,
      }),
    });
    const reference = createPrivateMediaReference(
      "message-attachment",
      "owner/message-attachment/conversation/photo.jpg",
    );

    await expect(resolver.resolve(reference, "message-id")).rejects.toThrow(
      /valid private media URL/i,
    );
  });

  it("does not repeatedly request a private URL after a permanent authorization failure", async () => {
    let now = 5_000;
    const forbidden = Object.assign(new Error("Not authorized"), { status: 403 });
    const resolvePrivateUrl = vi.fn().mockRejectedValue(forbidden);
    const resolver = createMediaReferenceResolver({
      cacheScope: "account-a",
      now: () => now,
      resolvePrivateUrl,
    });
    const reference = createPrivateMediaReference(
      "message-attachment",
      "owner/message-attachment/conversation/photo.jpg",
    );

    await expect(resolver.resolve(reference, "message-id")).rejects.toBe(forbidden);
    await expect(resolver.resolve(reference, "message-id")).rejects.toBe(forbidden);
    expect(resolvePrivateUrl).toHaveBeenCalledOnce();

    now += 60_001;
    await expect(resolver.resolve(reference, "message-id")).rejects.toBe(forbidden);
    expect(resolvePrivateUrl).toHaveBeenCalledTimes(2);
  });

  it("rejects a malformed signed download URL", async () => {
    const resolver = createMediaReferenceResolver({
      cacheScope: "account-a",
      resolvePrivateUrl: vi.fn().mockResolvedValue({
        url: "file:///private",
        expiresIn: 300,
        expiresAt: Date.now() + 300_000,
      }),
    });
    const reference = createPrivateMediaReference(
      "message-attachment",
      "owner/message-attachment/conversation/photo.jpg",
    );

    await expect(resolver.resolve(reference, "message-id")).rejects.toThrow(
      /valid private media URL/i,
    );
  });

  it("deduplicates concurrent resolution calls for the same object and account", async () => {
    let finish!: (value: { url: string; expiresIn: number; expiresAt: number }) => void;
    const resolvePrivateUrl = vi.fn(() => new Promise<{
      url: string;
      expiresIn: number;
      expiresAt: number;
    }>((resolve) => {
      finish = resolve;
    }));
    const resolver = createMediaReferenceResolver({
      cacheScope: "account-a",
      resolvePrivateUrl,
    });
    const reference = createPrivateMediaReference(
      "message-attachment",
      "owner/message-attachment/conversation/photo.jpg",
    );

    const first = resolver.resolve(reference, "message-id");
    const second = resolver.resolve(reference, "message-id");
    expect(resolvePrivateUrl).toHaveBeenCalledOnce();
    finish({
      url: "https://signed.example.test/file",
      expiresIn: 300,
      expiresAt: Date.now() + 300_000,
    });
    await expect(Promise.all([first, second])).resolves.toEqual([
      "https://signed.example.test/file",
      "https://signed.example.test/file",
    ]);
  });
});
