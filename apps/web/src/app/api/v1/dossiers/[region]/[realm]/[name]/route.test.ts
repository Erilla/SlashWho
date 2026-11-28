import { recordDatabasePoolExhaustion } from "@slashwho/application";
import { describe, expect, it, vi } from "vitest";

const summary = vi.fn();
const authorizePublicRead = vi.fn(async () => ({ allowed: true as const }));

vi.mock("../../../../../../../server/container", () => ({
  getContainer: async () => ({
    botDossiers: { summary },
    searches: { authorizePublicRead }
  })
}));

vi.mock("../../../../../../../server/config", () => ({
  loadWebConfig: () => ({
    application: {
      BOT_API_KEY: "b".repeat(32),
      RATE_LIMIT_HASH_SECRET: "r".repeat(32)
    }
  })
}));

import { GET } from "./route";

const key = { region: "eu", realm: "silvermoon", name: "ryii" };

describe("GET /api/v1/dossiers/{key}", () => {
  it("fails the whole summary when a database checkout timed out under it (#819)", async () => {
    // Break caught: without the whole-read opt-in, a read whose timed-out
    // checkout a tolerant step swallowed answers as if nothing were missing.
    summary.mockImplementation(async () => {
      recordDatabasePoolExhaustion();
      return { kind: "not_found" };
    });
    const response = await GET(
      new Request(
        "https://slashwho.example/api/v1/dossiers/eu/silvermoon/ryii",
        {
          headers: { authorization: `Bearer ${"b".repeat(32)}` }
        }
      ),
      { params: Promise.resolve(key) }
    );
    expect(summary).toHaveBeenCalledOnce();
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(
      ((await response.json()) as { error: { code: string } }).error.code
    ).toBe("upstream_unavailable");
  });
});
