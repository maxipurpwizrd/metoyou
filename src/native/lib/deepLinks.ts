const CANONICAL_ORIGIN = "https://metoyouvibes.com";
const CANONICAL_HOSTS = new Set(["metoyouvibes.com", "www.metoyouvibes.com"]);
const SAFE_FALLBACK = "/(app)/(tabs)";
const SAFE_RETURN_ORIGIN = "https://native-return.invalid";

type SearchParamsLike = Pick<URLSearchParams, "get" | "getAll" | "keys">;
type RouteParams = Record<string, unknown>;

function encodeSegment(value: string) {
  return encodeURIComponent(value);
}

function decodeSafeSegment(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    if (
      !decoded ||
      decoded.trim() === "" ||
      decoded.length > 512 ||
      decoded === "." ||
      decoded === ".." ||
      /[\/\\\u0000-\u001f\u007f]/.test(decoded)
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function readSingleParam(params: RouteParams, key: string): string | null {
  const value = params[key];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") return value[0];
  return null;
}

function appendSurfaceQuery(postId?: string | null, showComments?: string | null) {
  const params = new URLSearchParams();
  if (postId) params.set("postId", postId);
  if (showComments === "1") params.set("showComments", "1");
  const query = params.toString();
  return query ? `?${query}` : "";
}

function feedDestination(postId?: string | null, showComments?: string | null) {
  return `/(app)/(tabs)${appendSurfaceQuery(postId, showComments)}`;
}

function clipsDestination(postId?: string | null, showComments?: string | null) {
  return `/(app)/(tabs)/clips${appendSurfaceQuery(postId, showComments)}`;
}

function flicksDestination(postId?: string | null, showComments?: string | null) {
  return `/(app)/(tabs)/flicks${appendSurfaceQuery(postId, showComments)}`;
}

function profileDestination(username: string) {
  return `/(app)/profile/${encodeSegment(username)}`;
}

export function postShareUrl(postId: string | number) {
  return `${CANONICAL_ORIGIN}/posts/${encodeSegment(String(postId))}`;
}

export function profileShareUrl(username: string) {
  return `${CANONICAL_ORIGIN}/profiles/${encodeSegment(username)}`;
}

export function clipShareUrl(postId: string | number) {
  return `${CANONICAL_ORIGIN}/clips/${encodeSegment(String(postId))}`;
}

export function flickShareUrl(postId: string | number) {
  return `${CANONICAL_ORIGIN}/flicks/${encodeSegment(String(postId))}`;
}

function mapPublicContentPath(pathname: string, searchParams: SearchParamsLike): string | null {
  const match = pathname.match(/^\/(posts|profiles|clips|flicks)\/([^/]+)\/?$/);
  if (!match) return null;

  const [, type, encodedValue] = match;
  const value = decodeSafeSegment(encodedValue);
  if (!value) return null;
  const showComments = searchParams.get("showComments");

  if (type === "posts") return feedDestination(value, showComments);
  if (type === "profiles") return profileDestination(value);
  if (type === "clips") return clipsDestination(value, showComments);
  return flicksDestination(value, showComments);
}

function mapExistingAppPath(pathname: string, searchParams: SearchParamsLike): string | null {
  const publicDestination = mapPublicContentPath(pathname, searchParams);
  if (publicDestination) return publicDestination;

  const profileMatch = pathname.match(/^\/profile\/([^/]+)\/?$/);
  if (profileMatch) {
    const username = decodeSafeSegment(profileMatch[1]);
    return username ? profileDestination(username) : SAFE_FALLBACK;
  }

  const postId = searchParams.get("postId");
  const safePostId = postId ? decodeSafeSegment(postId) : null;
  const showComments = searchParams.get("showComments");

  if (pathname === "/" || pathname === "/feed" || pathname === "/feed/") {
    return postId && !safePostId ? SAFE_FALLBACK : feedDestination(safePostId, showComments);
  }
  if (pathname === "/profile" || pathname === "/profile/") {
    return `/(app)/(tabs)/profile`;
  }
  if (pathname === "/clips" || pathname === "/clips/") {
    if (postId && !safePostId) return SAFE_FALLBACK;
    return clipsDestination(safePostId, showComments);
  }
  if (pathname === "/flicks" || pathname === "/flicks/") {
    if (postId && !safePostId) return SAFE_FALLBACK;
    return flicksDestination(safePostId, showComments);
  }
  return null;
}

function isSafeLocalPath(pathname: string) {
  return pathname.startsWith("/") &&
    !pathname.startsWith("//") &&
    !pathname.includes("\\") &&
    !/[\u0000-\u001f\u007f]/.test(pathname);
}

export function mapIncomingNativeUrl(input: string | null | undefined): string {
  if (!input || input.includes("\\") || /[\u0000-\u001f\u007f]/.test(input)) return SAFE_FALLBACK;

  let url: URL;
  try {
    url = new URL(input, `${CANONICAL_ORIGIN}/`);
  } catch {
    return SAFE_FALLBACK;
  }

  if (url.protocol === "https:" || url.protocol === "http:") {
    if (
      !CANONICAL_HOSTS.has(url.hostname.toLowerCase()) ||
      url.username ||
      url.password ||
      url.port
    ) {
      return SAFE_FALLBACK;
    }
    return mapPublicContentPath(url.pathname, url.searchParams) ?? SAFE_FALLBACK;
  }

  if (url.protocol !== "metoyou:" || url.username || url.password || url.port) {
    return SAFE_FALLBACK;
  }

  const pathname = url.hostname ? `/${url.hostname}${url.pathname}` : url.pathname || "/";
  if (!isSafeLocalPath(pathname)) return SAFE_FALLBACK;
  const mapped = mapExistingAppPath(pathname, url.searchParams);
  if (mapped) return mapped;
  return `${pathname}${url.search}`;
}

export function getProtectedNativeReturnTo(pathname: string, params: RouteParams): string | null {
  const showComments = readSingleParam(params, "showComments");
  const rawPostId = readSingleParam(params, "postId");
  const postId = rawPostId ? decodeSafeSegment(rawPostId) : null;
  if (rawPostId && !postId) return null;

  if (["/", "/(app)/(tabs)", "/(app)/(tabs)/index"].includes(pathname) && postId) {
    return feedDestination(postId, showComments);
  }
  if (["/clips", "/(app)/(tabs)/clips"].includes(pathname) && postId) {
    return clipsDestination(postId, showComments);
  }
  if (["/flicks", "/(app)/(tabs)/flicks"].includes(pathname) && postId) {
    return flicksDestination(postId, showComments);
  }

  const profilePath = pathname.startsWith("/(app)/profile/")
    ? pathname.slice("/(app)/profile/".length)
    : pathname.startsWith("/profile/")
      ? pathname.slice("/profile/".length)
      : null;
  if (profilePath) {
    const username = decodeSafeSegment(profilePath.replace(/\/$/, ""));
    return username ? profileDestination(username) : null;
  }
  return null;
}

export function getSafeNativeAuthReturnTo(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    !isSafeLocalPath(value) ||
    value.startsWith("/\\") ||
    value.includes("#")
  ) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(value, SAFE_RETURN_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== SAFE_RETURN_ORIGIN) return null;

  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => key !== "postId" && key !== "showComments")) return null;
  if (url.searchParams.getAll("postId").length > 1 || url.searchParams.getAll("showComments").length > 1) {
    return null;
  }
  const showComments = url.searchParams.get("showComments");
  if (showComments !== null && showComments !== "1") return null;
  const rawPostId = url.searchParams.get("postId");
  const postId = rawPostId ? decodeSafeSegment(rawPostId) : null;
  if (rawPostId && !postId) return null;

  if (url.pathname === "/(app)/(tabs)" && postId) {
    return feedDestination(postId, showComments);
  }
  if (url.pathname === "/(app)/(tabs)/clips" && postId) {
    return clipsDestination(postId, showComments);
  }
  if (url.pathname === "/(app)/(tabs)/flicks" && postId) {
    return flicksDestination(postId, showComments);
  }
  if (!rawPostId && !showComments && url.search === "") {
    const profilePrefix = "/(app)/profile/";
    if (url.pathname.startsWith(profilePrefix)) {
      const username = decodeSafeSegment(url.pathname.slice(profilePrefix.length));
      if (username) return profileDestination(username);
    }
  }
  return null;
}
