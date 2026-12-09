import { describe, expect, it } from "vitest";
import {
  classifyNativeError,
  getNativeErrorPresentation,
  getNativeErrorMessage,
} from "./nativeErrorPresentation";

describe("native error presentation", () => {
  it("uses a consistent offline message for DNS and fetch failures", () => {
    expect(classifyNativeError(new Error("java.net.UnknownHostException: Unable to resolve host project.supabase.co"))).toBe("connectivity");
    expect(getNativeErrorPresentation(new Error("Network request failed"))).toEqual({
      category: "connectivity",
      title: "You're offline",
      message: "Connect to the internet and try again.",
    });
  });

  it.each([
    [{ status: 401, message: "JWT expired" }, "authentication"],
    [{ status: 403, message: "permission denied" }, "authorization"],
    [{ status: 422, message: "invalid input" }, "validation"],
    [{ status: 503, message: "internal database details" }, "server"],
  ] as const)("classifies backend failure without exposing its payload", (cause, category) => {
    expect(classifyNativeError(cause)).toBe(category);
    expect(getNativeErrorMessage(cause)).not.toContain("database");
  });

  it("never returns backend hostnames, raw URLs, or unknown error payloads", () => {
    const raw = new Error("Fetch failed at https://private-project.supabase.co/rest/v1/profiles");

    expect(getNativeErrorMessage(raw)).toBe("Connect to the internet and try again.");
    expect(getNativeErrorMessage(raw)).not.toContain("supabase");
    expect(getNativeErrorMessage(raw)).not.toContain("https://");
  });
});
