export type NativeErrorCategory =
  | "connectivity"
  | "authentication"
  | "authorization"
  | "validation"
  | "server"
  | "unknown";

export type NativeErrorPresentation = {
  category: NativeErrorCategory;
  title: string;
  message: string;
};

const ERROR_PRESENTATIONS: Record<NativeErrorCategory, Omit<NativeErrorPresentation, "category">> = {
  connectivity: {
    title: "You're offline",
    message: "Connect to the internet and try again.",
  },
  authentication: {
    title: "Sign in required",
    message: "Please sign in again to continue.",
  },
  authorization: {
    title: "Access unavailable",
    message: "You don't have permission to complete this action.",
  },
  validation: {
    title: "Check your information",
    message: "Review your information and try again.",
  },
  server: {
    title: "Service unavailable",
    message: "We couldn't complete your request. Please try again.",
  },
  unknown: {
    title: "Something went wrong",
    message: "We couldn't complete your request. Please try again.",
  },
};

type ErrorFacts = {
  text: string;
  name: string;
  status: number | null;
  code: string;
};

function collectErrorFacts(cause: unknown): ErrorFacts {
  const parts: string[] = [];
  let name = "";
  let code = "";
  let status: number | null = null;
  const visited = new Set<object>();
  const pending: unknown[] = [cause];

  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      parts.push(value);
      continue;
    }
    if (!value || typeof value !== "object" || visited.has(value)) continue;
    visited.add(value);

    const record = value as Record<string, unknown>;
    if (!name && typeof record.name === "string") name = record.name;
    if (!code && typeof record.code === "string") code = record.code;
    const candidateStatus = record.status ?? record.statusCode;
    if (status === null && typeof candidateStatus === "number") status = candidateStatus;
    for (const key of ["message", "details", "hint"]) {
      if (typeof record[key] === "string") parts.push(record[key]);
    }
    if (record.cause) pending.push(record.cause);
    if (record.error) pending.push(record.error);
    if (record.response) pending.push(record.response);
  }

  return { text: parts.join(" ").toLowerCase(), name: name.toLowerCase(), status, code: code.toLowerCase() };
}

export function classifyNativeError(cause: unknown): NativeErrorCategory {
  const facts = collectErrorFacts(cause);
  if (
    facts.name.includes("authretryablefetch") ||
    /unknownhostexception|unable to resolve host|name or service not known|enotfound|eai_again|network request failed|failed to fetch|fetch failed|network error|connection (?:failed|lost|reset|refused)|timed? out|offline|dns/i.test(facts.text) ||
    /unknownhost|network|fetch/.test(facts.name)
  ) {
    return "connectivity";
  }
  if (
    facts.status === 401 ||
    facts.code === "invalid_token" ||
    facts.code === "jwt_expired" ||
    /authentication required|not authenticated|invalid jwt|jwt expired|session has expired/i.test(facts.text)
  ) {
    return "authentication";
  }
  if (facts.status === 403 || /not authorized|permission denied|insufficient privilege|row-level security/i.test(facts.text)) {
    return "authorization";
  }
  if (
    facts.status === 400 ||
    facts.status === 422 ||
    /^23\d{3}$/.test(facts.code) ||
    /invalid input|validation|must be .*|is required/i.test(facts.text)
  ) {
    return "validation";
  }
  if (facts.status !== null && facts.status >= 500) return "server";
  return "unknown";
}

export function getNativeErrorPresentation(cause: unknown): NativeErrorPresentation {
  const category = classifyNativeError(cause);
  return { category, ...ERROR_PRESENTATIONS[category] };
}

export function getNativeErrorMessage(cause: unknown) {
  return getNativeErrorPresentation(cause).message;
}

export function reportNativeError(cause: unknown) {
  if (typeof __DEV__ !== "undefined" && !__DEV__) return;
  const facts = collectErrorFacts(cause);
  const diagnostic = {
    category: classifyNativeError(cause),
    name: /^[a-z0-9_.-]{1,48}$/i.test(facts.name) ? facts.name : "Error",
    status: facts.status,
    code: /^[a-z0-9_-]{1,32}$/i.test(facts.code) ? facts.code : undefined,
  };
  console.warn("[native-error]", diagnostic);
}
