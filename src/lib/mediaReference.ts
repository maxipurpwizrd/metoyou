export const PRIVATE_MEDIA_CATEGORIES = [
  "message-attachment",
  "support-attachment",
] as const;

export type PrivateMediaCategory = (typeof PRIVATE_MEDIA_CATEGORIES)[number];

export type MediaReferenceKind =
  | "supabase-storage"
  | "r2-public"
  | "r2-private"
  | "unknown";

export type ParsedMediaReference = {
  kind: MediaReferenceKind;
  reference: string;
  category?: PrivateMediaCategory;
  objectKey?: string;
};

export type PrivateMediaUrlResponse = {
  url: string;
  expiresIn: number;
  expiresAt: number;
};

export type MediaReferenceResolverOptions = {
  publicBaseUrl?: string;
  cacheScope: string;
  resolvePrivateUrl: (input: {
    reference: string;
    category: PrivateMediaCategory;
    objectKey: string;
    resourceId: string;
  }) => Promise<PrivateMediaUrlResponse>;
  now?: () => number;
  privateUrlCacheSafetyMs?: number;
  privateUrlCacheMaximumMs?: number;
};

export type MediaStorageFunctionClient = {
  functions: {
    invoke(
      functionName: string,
      options: { body: Record<string, unknown> },
    ): Promise<{ data: unknown; error: Error | null }>;
  };
};

const DEFAULT_CACHE_SAFETY_MS = 30_000;
const DEFAULT_CACHE_MAXIMUM_MS = 4 * 60_000;
const PRIVATE_RESOLUTION_FAILURE_TTL_MS = 60_000;

function parsePublicBaseUrl(value?: string) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function decodePathSegments(pathname: string) {
  try {
    const withoutLeadingSlash = pathname.startsWith("/")
      ? pathname.slice(1)
      : pathname;
    if (!withoutLeadingSlash) return [];
    return withoutLeadingSlash.split("/").map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
}

export function createPrivateMediaReference(
  category: PrivateMediaCategory,
  objectKey: string,
) {
  if (!PRIVATE_MEDIA_CATEGORIES.includes(category)) {
    throw new Error("Unsupported private media category.");
  }
  const segments = objectKey.split("/");
  if (
    segments.length < 3 ||
    segments[1] !== category ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error("Invalid private media object key.");
  }
  return `r2-private://v1/${segments.map(encodeURIComponent).join("/")}`;
}

export function parseMediaReference(
  reference: string,
  publicBaseUrl?: string,
): ParsedMediaReference {
  if (typeof reference !== "string" || !reference.trim()) {
    return { kind: "unknown", reference };
  }

  let url: URL;
  try {
    url = new URL(reference);
  } catch {
    return { kind: "unknown", reference };
  }

  if (url.protocol === "r2-private:") {
    if (
      url.hostname !== "v1" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return { kind: "unknown", reference };
    }
    const segments = decodePathSegments(url.pathname);
    if (!segments || segments.length < 4) {
      return { kind: "unknown", reference };
    }
    const [ownerId, category, resourceId, filename, ...extra] = segments;
    if (
      !ownerId ||
      !resourceId ||
      !filename ||
      extra.length > 0 ||
      (category !== "message-attachment" && category !== "support-attachment")
    ) {
      return { kind: "unknown", reference };
    }
    return {
      kind: "r2-private",
      reference,
      category,
      objectKey: segments.join("/"),
    };
  }

  const baseUrl = parsePublicBaseUrl(publicBaseUrl);
  if (url.protocol === "https:" && baseUrl) {
    const base = new URL(baseUrl);
    const pathPrefix = `${base.pathname.replace(/\/+$/, "")}/`;
    const encodedKey = url.pathname.startsWith(pathPrefix)
      ? url.pathname.slice(pathPrefix.length)
      : "";
    const objectKey = encodedKey
      ? decodePathSegments(encodedKey)?.join("/")
      : undefined;
    if (
      url.origin === base.origin &&
      !url.username &&
      !url.password &&
      objectKey
    ) {
      return { kind: "r2-public", reference, objectKey };
    }
  }

  const isSupabaseHost =
    url.hostname.endsWith(".supabase.co") ||
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1";
  if (
    (url.protocol === "https:" || url.protocol === "http:") &&
    isSupabaseHost &&
    url.pathname.includes("/storage/v1/object/")
  ) {
    return { kind: "supabase-storage", reference };
  }

  return { kind: "unknown", reference };
}

export function resolvePublicMediaUrl(objectKey: string, publicBaseUrl?: string) {
  const normalizedBase = parsePublicBaseUrl(publicBaseUrl);
  if (!normalizedBase) {
    throw new Error("R2_PUBLIC_BASE_URL must be a valid HTTPS URL.");
  }
  const segments = objectKey.split("/");
  if (
    !objectKey ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error("The public media object key is invalid.");
  }
  const encodedKey = segments.map(encodeURIComponent).join("/");
  return `${normalizedBase}/${encodedKey}`;
}

export function createMediaReferenceResolver(
  options: MediaReferenceResolverOptions,
) {
  const now = options.now ?? Date.now;
  const cacheSafetyMs = options.privateUrlCacheSafetyMs ?? DEFAULT_CACHE_SAFETY_MS;
  const cacheMaximumMs = options.privateUrlCacheMaximumMs ?? DEFAULT_CACHE_MAXIMUM_MS;
  const privateUrlCache = new Map<string, { url: string; expiresAt: number }>();
  const privateUrlFailureCache = new Map<string, { error: unknown; expiresAt: number }>();
  const pendingPrivateUrls = new Map<string, Promise<string>>();
  let cacheGeneration = 0;

  const cacheKeyFor = (reference: string, resourceId: string) =>
    `${options.cacheScope}\n${resourceId}\n${reference}`;

  function isPermanentResolutionFailure(error: unknown) {
    if (!error || typeof error !== "object") return false;
    const candidate = error as {
      status?: unknown;
      context?: { status?: unknown };
    };
    const status = typeof candidate.status === "number"
      ? candidate.status
      : candidate.context?.status;
    return typeof status === "number" &&
      status >= 400 &&
      status < 500 &&
      status !== 408 &&
      status !== 429;
  }

  return {
    async resolve(reference: string, resourceId?: string): Promise<string> {
      const parsed = parseMediaReference(reference, options.publicBaseUrl);
      if (parsed.kind === "supabase-storage" || parsed.kind === "r2-public") {
        return reference;
      }
      if (
        parsed.kind !== "r2-private" ||
        !parsed.category ||
        !parsed.objectKey ||
        !resourceId
      ) {
        throw new Error("The media reference is invalid or missing its access context.");
      }

      const cacheKey = cacheKeyFor(reference, resourceId);
      const failed = privateUrlFailureCache.get(cacheKey);
      if (failed && failed.expiresAt > now()) throw failed.error;
      if (failed) privateUrlFailureCache.delete(cacheKey);
      const cached = privateUrlCache.get(cacheKey);
      if (cached && cached.expiresAt > now()) return cached.url;
      if (cached) privateUrlCache.delete(cacheKey);

      const pending = pendingPrivateUrls.get(cacheKey);
      if (pending) return pending;

      const generation = cacheGeneration;
      const resolution = (async () => {
        try {
          const signed = await options.resolvePrivateUrl({
            reference,
            category: parsed.category!,
            objectKey: parsed.objectKey!,
            resourceId,
          });
          let signedUrl: URL | null = null;
          try {
            signedUrl = new URL(signed.url);
          } catch {
            signedUrl = null;
          }
          if (
            !signedUrl ||
            signedUrl.protocol !== "https:" ||
            signedUrl.username ||
            signedUrl.password ||
            !Number.isFinite(signed.expiresIn) ||
            signed.expiresIn <= 0 ||
            !Number.isFinite(signed.expiresAt) ||
            signed.expiresAt <= now()
          ) {
            throw new Error("A valid private media URL could not be resolved.");
          }

          const cacheDuration = Math.min(
            signed.expiresAt - now() - cacheSafetyMs,
            cacheMaximumMs,
          );
          if (signed.expiresAt <= now()) {
            throw new Error("A valid private media URL could not be resolved.");
          }
          if (cacheDuration > 0 && generation === cacheGeneration) {
            privateUrlCache.set(cacheKey, {
              url: signed.url,
              expiresAt: now() + cacheDuration,
            });
          }
          return signed.url;
        } catch (error) {
          if (isPermanentResolutionFailure(error)) {
            privateUrlFailureCache.set(cacheKey, {
              error,
              expiresAt: now() + PRIVATE_RESOLUTION_FAILURE_TTL_MS,
            });
          }
          throw error;
        }
      })();
      pendingPrivateUrls.set(cacheKey, resolution);
      try {
        return await resolution;
      } finally {
        if (pendingPrivateUrls.get(cacheKey) === resolution) {
          pendingPrivateUrls.delete(cacheKey);
        }
      }
    },
    async refresh(reference: string, resourceId?: string): Promise<string> {
      const parsed = parseMediaReference(reference, options.publicBaseUrl);
      if (parsed.kind !== "r2-private" || !resourceId) {
        return this.resolve(reference, resourceId);
      }
      const cacheKey = cacheKeyFor(reference, resourceId);
      const pending = pendingPrivateUrls.get(cacheKey);
      if (pending) return pending;
      privateUrlCache.delete(cacheKey);
      privateUrlFailureCache.delete(cacheKey);
      return this.resolve(reference, resourceId);
    },
    clearPrivateUrlCache() {
      cacheGeneration += 1;
      privateUrlCache.clear();
      privateUrlFailureCache.clear();
      pendingPrivateUrls.clear();
    },
  };
}

export function createSupabaseMediaReferenceResolver(
  client: MediaStorageFunctionClient,
  options: Omit<MediaReferenceResolverOptions, "resolvePrivateUrl">,
) {
  return createMediaReferenceResolver({
    ...options,
    resolvePrivateUrl: async ({ reference, resourceId }) => {
      const { data, error } = await client.functions.invoke("media-storage", {
        body: { action: "resolve-private", reference, resourceId },
      });
      if (error) throw error;
      if (
        !data ||
        typeof data !== "object" ||
        !("url" in data) ||
        typeof data.url !== "string" ||
        !("expiresIn" in data) ||
        typeof data.expiresIn !== "number" ||
        !("expiresAt" in data) ||
        typeof data.expiresAt !== "number"
      ) {
        throw new Error("The media-storage function returned an invalid private URL response.");
      }
      return { url: data.url, expiresIn: data.expiresIn, expiresAt: data.expiresAt };
    },
  });
}
