// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearStoredCredentials,
  clearStoredProvider,
  credentialStorageKey,
  credentialHeaders,
  credentialHeadersForRequest,
  readStoredCredentials,
  syncSavedKeysCookie,
  writeStoredCredentials
} from "./api-credentials";

afterEach(() => {
  clearStoredCredentials();
  vi.unstubAllGlobals();
});

describe("api-credentials", () => {
  it("omits browser keys for signed-in sessions and on session lookup failure", async () => {
    writeStoredCredentials({
      blizzardClientId: "old",
      blizzardClientSecret: "other-account",
      raiderIoAccessKey: "",
      wclClientId: "",
      wclClientSecret: ""
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ account: { email: "alice@example.com" } })
        )
    );
    expect(await credentialHeadersForRequest()).toEqual({});
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await credentialHeadersForRequest()).toEqual({});
  });
  it("returns empty strings when nothing is stored", () => {
    expect(readStoredCredentials()).toEqual({
      blizzardClientId: "",
      blizzardClientSecret: "",
      raiderIoAccessKey: "",
      wclClientId: "",
      wclClientSecret: ""
    });
  });

  it("round-trips written credentials", () => {
    writeStoredCredentials({
      blizzardClientId: "id",
      blizzardClientSecret: "secret",
      raiderIoAccessKey: "key",
      wclClientId: "wid",
      wclClientSecret: "wsecret"
    });
    expect(readStoredCredentials()).toEqual({
      blizzardClientId: "id",
      blizzardClientSecret: "secret",
      raiderIoAccessKey: "key",
      wclClientId: "wid",
      wclClientSecret: "wsecret"
    });
  });

  it("tells the server only that keys are saved, for as long as they are", () => {
    // Break caught (#1068): a key in a cookie would reach every request, and
    // a cookie left behind would keep a visitor from the faster page.
    const cookies = () => document.cookie;
    const keys = {
      blizzardClientId: "",
      blizzardClientSecret: "",
      raiderIoAccessKey: "invented-key",
      wclClientId: "",
      wclClientSecret: ""
    };
    expect(cookies()).toBe("");
    writeStoredCredentials(keys);
    expect(cookies()).toBe("slashwho-browser-keys=1");
    clearStoredProvider("raiderio");
    expect(cookies()).toBe("");

    writeStoredCredentials(keys);
    clearStoredCredentials();
    expect(cookies()).toBe("");

    // Saved before the cookie existed, or since it expired.
    localStorage.setItem(credentialStorageKey, JSON.stringify(keys));
    syncSavedKeysCookie();
    expect(cookies()).toBe("slashwho-browser-keys=1");
    localStorage.removeItem(credentialStorageKey);
    syncSavedKeysCookie();
    expect(cookies()).toBe("");
  });

  it("omits headers for empty fields and includes headers for filled ones", () => {
    const headers = credentialHeaders({
      blizzardClientId: "id",
      blizzardClientSecret: "secret",
      raiderIoAccessKey: "",
      wclClientId: "",
      wclClientSecret: ""
    });
    expect(headers).toEqual({
      "x-blizzard-client-id": "id",
      "x-blizzard-client-secret": "secret"
    });
  });
});
