import { savedKeysCookie } from "./server-read";

export const credentialStorageKey = "slashwho:api-credentials";

export type StoredApiCredentials = {
  blizzardClientId: string;
  blizzardClientSecret: string;
  raiderIoAccessKey: string;
  wclClientId: string;
  wclClientSecret: string;
};

const empty: StoredApiCredentials = {
  blizzardClientId: "",
  blizzardClientSecret: "",
  raiderIoAccessKey: "",
  wclClientId: "",
  wclClientSecret: ""
};

export function readStoredCredentials(): StoredApiCredentials {
  try {
    const raw = window.localStorage.getItem(credentialStorageKey);
    if (!raw) return { ...empty };
    const parsed = JSON.parse(raw) as Partial<StoredApiCredentials>;
    return {
      blizzardClientId: parsed.blizzardClientId ?? "",
      blizzardClientSecret: parsed.blizzardClientSecret ?? "",
      raiderIoAccessKey: parsed.raiderIoAccessKey ?? "",
      wclClientId: parsed.wclClientId ?? "",
      wclClientSecret: parsed.wclClientSecret ?? ""
    };
  } catch {
    return { ...empty };
  }
}

/**
 * Keeps the cookie that says only whether this browser has saved keys in step
 * with them, so that the server leaves such a visitor to the browser's own
 * read (#1068). Any saved value counts, as it does for the early read.
 */
export function syncSavedKeysCookie(): void {
  const saved = Object.values(readStoredCredentials()).some(Boolean);
  document.cookie = `${savedKeysCookie}=1; path=/; samesite=lax; max-age=${saved ? 31_536_000 : 0}`;
}

export function writeStoredCredentials(value: StoredApiCredentials): void {
  try {
    window.localStorage.setItem(credentialStorageKey, JSON.stringify(value));
  } catch {
    // Storage unavailable (private browsing, quota). Credentials simply
    // won't persist across reloads; nothing else depends on this write.
  }
  syncSavedKeysCookie();
}

export function clearStoredCredentials(): void {
  try {
    window.localStorage.removeItem(credentialStorageKey);
  } catch {
    // See writeStoredCredentials.
  }
  syncSavedKeysCookie();
}

export type BrowserCredentialProvider =
  "blizzard" | "raiderio" | "warcraftlogs";

export function browserProviderValues(
  credentials: StoredApiCredentials,
  provider: BrowserCredentialProvider
): Record<string, string> | null {
  if (provider === "raiderio")
    return credentials.raiderIoAccessKey
      ? { accessKey: credentials.raiderIoAccessKey }
      : null;
  const clientId =
    provider === "blizzard"
      ? credentials.blizzardClientId
      : credentials.wclClientId;
  const clientSecret =
    provider === "blizzard"
      ? credentials.blizzardClientSecret
      : credentials.wclClientSecret;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function clearStoredProvider(provider: BrowserCredentialProvider): void {
  const current = readStoredCredentials();
  if (provider === "blizzard") {
    current.blizzardClientId = "";
    current.blizzardClientSecret = "";
  }
  if (provider === "raiderio") current.raiderIoAccessKey = "";
  if (provider === "warcraftlogs") {
    current.wclClientId = "";
    current.wclClientSecret = "";
  }
  writeStoredCredentials(current);
}

export function credentialHeaders(
  credentials: StoredApiCredentials
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (credentials.blizzardClientId && credentials.blizzardClientSecret) {
    headers["x-blizzard-client-id"] = credentials.blizzardClientId;
    headers["x-blizzard-client-secret"] = credentials.blizzardClientSecret;
  }
  if (credentials.raiderIoAccessKey) {
    headers["x-raiderio-access-key"] = credentials.raiderIoAccessKey;
  }
  if (credentials.wclClientId && credentials.wclClientSecret) {
    headers["x-wcl-client-id"] = credentials.wclClientId;
    headers["x-wcl-client-secret"] = credentials.wclClientSecret;
  }
  return headers;
}

/** Resolve the current session before attaching browser-only credentials. */
export async function credentialHeadersForRequest(): Promise<
  Record<string, string>
> {
  const headers = credentialHeaders(readStoredCredentials());
  if (Object.keys(headers).length === 0) return headers;
  try {
    const response = await fetch("/api/account/session", { cache: "no-store" });
    if (!response.ok) return {};
    const body: unknown = await response.json();
    if (body && typeof body === "object" && "account" in body && body.account)
      return {};
  } catch {
    return {};
  }
  return headers;
}
