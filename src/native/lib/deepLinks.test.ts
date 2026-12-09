import { describe, expect, it } from "vitest";
import {
  clipShareUrl,
  flickShareUrl,
  getProtectedNativeReturnTo,
  getSafeNativeAuthReturnTo,
  mapIncomingNativeUrl,
  postShareUrl,
  profileShareUrl,
} from "./deepLinks";

describe("canonical native share URLs", () => {
  it("uses the canonical HTTPS host and content identifiers", () => {
    expect(postShareUrl("post-123")).toBe("https://metoyouvibes.com/posts/post-123");
    expect(profileShareUrl("alice")).toBe("https://metoyouvibes.com/profiles/alice");
    expect(clipShareUrl("clip-123")).toBe("https://metoyouvibes.com/clips/clip-123");
    expect(flickShareUrl("flick-123")).toBe("https://metoyouvibes.com/flicks/flick-123");
  });

  it("encodes dynamic URL segments", () => {
    expect(profileShareUrl("jo smith")).toBe("https://metoyouvibes.com/profiles/jo%20smith");
    expect(postShareUrl("post #1")).toBe("https://metoyouvibes.com/posts/post%20%231");
  });
});

describe("incoming native URL mapping", () => {
  it.each([
    ["metoyouvibes.com", "/posts/post-123", "/(app)/(tabs)?postId=post-123"],
    ["www.metoyouvibes.com", "/profiles/alice", "/(app)/profile/alice"],
    ["metoyouvibes.com", "/clips/clip-123", "/(app)/(tabs)/clips?postId=clip-123"],
    ["www.metoyouvibes.com", "/flicks/flick-123", "/(app)/(tabs)/flicks?postId=flick-123"],
  ])("maps HTTP and HTTPS links for %s%s to the same existing screen", (host, path, destination) => {
    expect(mapIncomingNativeUrl(`http://${host}${path}`)).toBe(destination);
    expect(mapIncomingNativeUrl(`https://${host}${path}`)).toBe(destination);
  });

  it("decodes and safely re-encodes URL-encoded path segments", () => {
    expect(mapIncomingNativeUrl("https://metoyouvibes.com/profiles/jo%20smith"))
      .toBe("/(app)/profile/jo%20smith");
    expect(mapIncomingNativeUrl("https://metoyouvibes.com/posts/post%201"))
      .toBe("/(app)/(tabs)?postId=post+1");
  });

  it("preserves supported comment query parameters", () => {
    expect(mapIncomingNativeUrl("https://metoyouvibes.com/posts/p-1?showComments=1&utm_source=share"))
      .toBe("/(app)/(tabs)?postId=p-1&showComments=1");
    expect(mapIncomingNativeUrl("https://www.metoyouvibes.com/clips/c-1?showComments=1"))
      .toBe("/(app)/(tabs)/clips?postId=c-1&showComments=1");
  });

  it("keeps existing custom-scheme surface links working", () => {
    expect(mapIncomingNativeUrl("metoyou://flicks?postId=legacy-1&showComments=1"))
      .toBe("/(app)/(tabs)/flicks?postId=legacy-1&showComments=1");
    expect(mapIncomingNativeUrl("metoyou://profile/alice")).toBe("/(app)/profile/alice");
  });

  it.each([
    "https://evil.example/posts/p-1",
    "http://evil.example/posts/p-1",
    "http://metoyouvibes.com:8080/posts/p-1",
    "http://user@metoyouvibes.com/posts/p-1",
    "https://metoyouvibes.com/posts/%2F%2Fevil.example",
    "https://metoyouvibes.com/posts/%ZZ",
    "javascript:alert(1)",
  ])("rejects unsupported or malformed external URLs: %s", (url) => {
    expect(mapIncomingNativeUrl(url)).toBe("/(app)/(tabs)");
  });
});

describe("native authentication return destinations", () => {
  it("preserves a protected content route and supported comment state", () => {
    expect(getProtectedNativeReturnTo("/", { postId: "post-1", showComments: "1" }))
      .toBe("/(app)/(tabs)?postId=post-1&showComments=1");
    expect(getProtectedNativeReturnTo("/profile/alice", { username: "alice" }))
      .toBe("/(app)/profile/alice");
    expect(getProtectedNativeReturnTo("/clips", { postId: "clip-1" }))
      .toBe("/(app)/(tabs)/clips?postId=clip-1");
    expect(getProtectedNativeReturnTo("/flicks", { postId: "flick-1" }))
      .toBe("/(app)/(tabs)/flicks?postId=flick-1");
  });

  it("allows only known in-app content destinations", () => {
    expect(getSafeNativeAuthReturnTo("/(app)/(tabs)?postId=p-1&showComments=1"))
      .toBe("/(app)/(tabs)?postId=p-1&showComments=1");
    expect(getSafeNativeAuthReturnTo("/(app)/profile/alice")).toBe("/(app)/profile/alice");
    expect(getSafeNativeAuthReturnTo("https://evil.example/")).toBeNull();
    expect(getSafeNativeAuthReturnTo("/(app)/(tabs)/messages/evil")).toBeNull();
    expect(getSafeNativeAuthReturnTo("/%2f%2fevil.example")).toBeNull();
  });
});
