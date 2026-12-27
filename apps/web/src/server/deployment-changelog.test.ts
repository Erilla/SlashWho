import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createCachedDeploymentChangelog,
  createChangelogCache,
  loadDeploymentChangelog,
  type ChangelogResult
} from "./deployment-changelog";

function jsonResponse(value: object, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("loads successful deployment entries and resolves references", async () => {
  const fetch = vi.fn(async (value: RequestInfo | URL) => {
    const url = String(value);
    if (url.includes("/deployments?environment=production")) {
      return jsonResponse([
        {
          id: 31,
          environment: "production",
          sha: "abc1234",
          created_at: "2026-09-14T09:10:00Z",
          statuses_url:
            "https://api.github.com/repos/acme/repo/deployments/31/statuses"
        }
      ]);
    }
    if (
      url.startsWith(
        "https://api.github.com/repos/acme/repo/deployments/31/statuses"
      )
    ) {
      return jsonResponse([
        { state: "success", created_at: "2026-09-14T09:15:00Z" }
      ]);
    }
    if (url.endsWith("/commits/abc1234")) {
      return jsonResponse({
        sha: "abc1234",
        commit: { message: "Ship deployment changelog entries (#45) and docs." }
      });
    }
    return jsonResponse({}, 404);
  });

  const changelog = await loadDeploymentChangelog({
    repository: "acme/repo",
    environments: ["production"],
    maxEntries: 5,
    maxDeploymentsPerEnvironment: 5,
    fetch
  });

  expect(changelog.kind).toBe("available");
  if (changelog.kind === "unavailable") throw new Error("unreachable");
  expect(changelog.entries).toHaveLength(1);
  expect(changelog.entries[0]).toMatchObject({
    environment: "production",
    commit: "abc1234",
    summary: "Ship deployment changelog entries (#45) and docs.",
    links: [{ number: 45, label: "#45" }]
  });
});

it("ignores failed deployment statuses", async () => {
  const fetch = vi.fn(async (value: RequestInfo | URL) => {
    const url = String(value);
    if (url.includes("/deployments?environment=production")) {
      return jsonResponse([
        {
          id: 44,
          environment: "production",
          sha: "bad111",
          created_at: "2026-09-14T09:10:00Z",
          statuses_url:
            "https://api.github.com/repos/acme/repo/deployments/44/statuses"
        }
      ]);
    }
    if (
      url.startsWith(
        "https://api.github.com/repos/acme/repo/deployments/44/statuses"
      )
    ) {
      return jsonResponse([
        { state: "failed", created_at: "2026-09-14T09:11:00Z" }
      ]);
    }
    return jsonResponse({}, 404);
  });

  const changelog = await loadDeploymentChangelog({
    repository: "acme/repo",
    environments: ["production"],
    fetch
  });

  expect(changelog.kind).toBe("available");
  if (changelog.kind === "unavailable") throw new Error("unreachable");
  expect(changelog.entries).toHaveLength(0);
});

it("includes deployments with a success before a later inactive status", async () => {
  const fetch = vi.fn(async (value: RequestInfo | URL) => {
    const url = String(value);
    if (url.includes("/deployments?environment=production")) {
      return jsonResponse([
        {
          id: 45,
          sha: "new456",
          created_at: "2026-09-14T10:00:00Z",
          statuses_url:
            "https://api.github.com/repos/acme/repo/deployments/45/statuses"
        },
        {
          id: 46,
          sha: "old123",
          created_at: "2026-09-14T09:00:00Z",
          statuses_url:
            "https://api.github.com/repos/acme/repo/deployments/46/statuses"
        }
      ]);
    }
    if (url.endsWith("/deployments/45/statuses?per_page=100"))
      return jsonResponse([
        { state: "success", created_at: "2026-09-14T10:01:00Z" }
      ]);
    if (url.endsWith("/deployments/46/statuses?per_page=100"))
      return jsonResponse([
        { state: "inactive", created_at: "2026-09-14T09:02:00Z" },
        { state: "success", created_at: "2026-09-14T09:01:00Z" }
      ]);
    return jsonResponse({ commit: { message: "Deployment" } });
  });
  const changelog = await loadDeploymentChangelog({
    repository: "acme/repo",
    environments: ["production"],
    fetch
  });
  expect(changelog.kind).toBe("available");
  if (changelog.kind === "unavailable") throw new Error("unreachable");
  expect(changelog.entries.map((entry) => entry.commit)).toEqual([
    "new456",
    "old123"
  ]);
});

it("keeps empty and partial upstream responses available", async () => {
  const fetch = vi.fn(async (value: RequestInfo | URL) => {
    const url = String(value);
    return url.includes("/deployments?environment=production")
      ? jsonResponse([
          { id: 50, sha: "", created_at: "invalid", statuses_url: "" }
        ])
      : jsonResponse({}, 404);
  });
  const changelog = await loadDeploymentChangelog({
    repository: "acme/repo",
    environments: ["production"],
    fetch
  });
  expect(changelog).toMatchObject({ kind: "available", entries: [] });
});

it("paginates deployment history when a page is full", async () => {
  const fetch = vi.fn(async (value: RequestInfo | URL) => {
    const url = String(value);
    const page = url.match(/[?&]page=(\d+)/)?.[1];
    if (page === "1" || page === "2") {
      const id = page === "1" ? 61 : 62;
      return jsonResponse([
        {
          id,
          sha: `commit${page}`,
          created_at: `2026-09-14T0${page}:00:00Z`,
          statuses_url: `https://api.github.com/repos/acme/repo/deployments/${id}/statuses`
        }
      ]);
    }
    if (page === "3") return jsonResponse([]);
    if (url.includes("/statuses?per_page=100"))
      return jsonResponse([
        { state: "success", created_at: "2026-09-14T10:01:00Z" }
      ]);
    return jsonResponse({ commit: { message: "Deployment" } });
  });
  const changelog = await loadDeploymentChangelog({
    repository: "acme/repo",
    environments: ["production"],
    maxEntries: 2,
    maxDeploymentsPerEnvironment: 1,
    fetch
  });
  expect(changelog.kind).toBe("available");
  if (changelog.kind === "unavailable") throw new Error("unreachable");
  expect(changelog.entries.map((entry) => entry.commit)).toEqual([
    "commit2",
    "commit1"
  ]);
});

it("returns unavailable if repository is not configured", async () => {
  const changelog = await loadDeploymentChangelog({ environment: {} });
  expect(changelog.kind).toBe("unavailable");
});

function deploymentFixture(id: number, sha: string, minute: number) {
  return {
    id,
    sha,
    created_at: `2026-09-14T10:${String(minute).padStart(2, "0")}:00Z`,
    statuses_url: `https://api.github.com/repos/acme/repo/deployments/${id}/statuses`
  };
}

it("reads deployment statuses and commits concurrently", async () => {
  let inFlight = 0;
  let maxStatusesInFlight = 0;
  let maxCommitsInFlight = 0;
  const fetch = vi.fn(async (value: RequestInfo | URL) => {
    const url = String(value);
    if (url.includes("/deployments?environment=production")) {
      return jsonResponse(
        [1, 2, 3, 4, 5, 6].map((id) =>
          deploymentFixture(id, `sha${id}`, 60 - id)
        )
      );
    }
    const isStatus = url.includes("/statuses");
    inFlight += 1;
    if (isStatus) maxStatusesInFlight = Math.max(maxStatusesInFlight, inFlight);
    else maxCommitsInFlight = Math.max(maxCommitsInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return isStatus
      ? jsonResponse([{ state: "success", created_at: "2026-09-14T11:00:00Z" }])
      : jsonResponse({ commit: { message: "Deployment" } });
  });

  const changelog = await loadDeploymentChangelog({
    repository: "acme/repo",
    environments: ["production"],
    fetch
  });

  expect(changelog).toMatchObject({ kind: "available" });
  if (changelog.kind === "unavailable") throw new Error("unreachable");
  expect(changelog.entries).toHaveLength(6);
  expect(maxStatusesInFlight).toBeGreaterThan(1);
  expect(maxCommitsInFlight).toBeGreaterThan(1);
});

it("keeps newest-first selection and only enriches selected entries", async () => {
  const fetch = vi.fn(async (value: RequestInfo | URL) => {
    const url = String(value);
    if (url.includes("/deployments?environment=production")) {
      return jsonResponse([
        deploymentFixture(4, "shaD", 10),
        deploymentFixture(1, "shaA", 40),
        deploymentFixture(3, "shaB", 20),
        deploymentFixture(2, "shaB", 30),
        deploymentFixture(5, "shaE", 5)
      ]);
    }
    if (url.includes("/deployments/1/statuses"))
      return jsonResponse([{ state: "failure", created_at: null }]);
    if (url.includes("/statuses"))
      return jsonResponse([{ state: "success", created_at: null }]);
    const sha = url.split("/commits/")[1];
    return jsonResponse({ commit: { message: `Ship ${sha}` } });
  });

  const changelog = await loadDeploymentChangelog({
    repository: "acme/repo",
    environments: ["production"],
    maxEntries: 2,
    fetch
  });

  expect(changelog.kind).toBe("available");
  if (changelog.kind === "unavailable") throw new Error("unreachable");
  expect(
    changelog.entries.map((entry) => [entry.id, entry.commit, entry.summary])
  ).toEqual([
    [2, "shaB", "Ship shaB"],
    [4, "shaD", "Ship shaD"]
  ]);
  const commitReads = fetch.mock.calls
    .map(([value]) => String(value))
    .filter((url) => url.includes("/commits/"));
  expect(commitReads.sort()).toEqual([
    "https://api.github.com/repos/acme/repo/commits/shaB",
    "https://api.github.com/repos/acme/repo/commits/shaD"
  ]);
});

describe("createChangelogCache", () => {
  const available = {
    kind: "available",
    source: "github_deployments",
    repository: "acme/repo",
    generatedAt: new Date(0),
    entries: []
  } as const;
  const unavailable = {
    kind: "unavailable",
    generatedAt: new Date(0),
    reason: "down"
  } as const;

  it("serves a loaded changelog until the TTL expires", async () => {
    let now = 0;
    const load = vi.fn(async () => available);
    const cached = createChangelogCache(load, {
      ttlMs: 1_000,
      unavailableTtlMs: 100,
      now: () => now
    });

    await cached();
    now = 999;
    await cached();
    expect(load).toHaveBeenCalledTimes(1);
    now = 1_000;
    await cached();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight load between concurrent callers", async () => {
    const load = vi.fn(async () => available);
    const cached = createChangelogCache(load, {
      ttlMs: 1_000,
      unavailableTtlMs: 100,
      now: () => 0
    });

    const results = await Promise.all([cached(), cached(), cached()]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(results.every((result) => result === available)).toBe(true);
  });

  it("holds an unavailable changelog only for the shorter TTL", async () => {
    let now = 0;
    const load = vi
      .fn<() => Promise<ChangelogResult>>()
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValue(available);
    const cached = createChangelogCache(load, {
      ttlMs: 1_000,
      unavailableTtlMs: 100,
      now: () => now
    });

    expect(await cached()).toBe(unavailable);
    now = 99;
    expect(await cached()).toBe(unavailable);
    now = 100;
    expect(await cached()).toBe(available);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps the last available changelog when a refresh is unavailable or rejects", async () => {
    let now = 0;
    const load = vi
      .fn<() => Promise<ChangelogResult>>()
      .mockResolvedValueOnce(available)
      .mockResolvedValueOnce(unavailable)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ ...available, repository: "acme/newer" });
    const cached = createChangelogCache(load, {
      ttlMs: 1_000,
      unavailableTtlMs: 100,
      now: () => now
    });

    await cached();
    now = 1_000;
    expect(await cached()).toBe(available);
    // Still retried on the short TTL, not held for the long one.
    now = 1_099;
    expect(await cached()).toBe(available);
    expect(load).toHaveBeenCalledTimes(2);
    now = 1_100;
    expect(await cached()).toBe(available);
    expect(load).toHaveBeenCalledTimes(3);
    now = 1_200;
    expect(await cached()).toMatchObject({ repository: "acme/newer" });
  });

  it("does not reload an unavailable changelog before its retry time", async () => {
    let now = 0;
    const load = vi
      .fn<() => Promise<ChangelogResult>>()
      .mockResolvedValueOnce({ ...unavailable, retryAt: new Date(5_000) })
      .mockResolvedValue(available);
    const cached = createChangelogCache(load, {
      ttlMs: 1_000,
      unavailableTtlMs: 100,
      now: () => now
    });

    await cached();
    now = 4_999;
    expect(await cached()).toMatchObject({ kind: "unavailable" });
    expect(load).toHaveBeenCalledTimes(1);
    now = 5_000;
    expect(await cached()).toBe(available);
  });

  it("retries after a load that rejects", async () => {
    const load = vi
      .fn<() => Promise<ChangelogResult>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(available);
    const cached = createChangelogCache(load, {
      ttlMs: 1_000,
      unavailableTtlMs: 100,
      now: () => 0
    });

    await expect(cached()).rejects.toThrow("boom");
    expect(await cached()).toBe(available);
  });
});

describe("changelog failures (#861)", () => {
  const options = {
    repository: "acme/repo",
    environments: ["production"],
    maxEntries: 5,
    maxDeploymentsPerEnvironment: 5
  };

  it("logs a GitHub error with its status class and still answers unavailable", async () => {
    const logger = { warn: vi.fn() };
    const changelog = await loadDeploymentChangelog({
      ...options,
      fetch: vi.fn(async () => jsonResponse({ message: "Fakename#1234" }, 503)),
      logger
    });

    expect(changelog).toMatchObject({
      kind: "unavailable",
      reason: "Deployment changelog metadata is unavailable right now."
    });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "deployment_changelog_failed",
      reason: "http_5xx",
      errorName: "Error",
      errorCode: null
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(
      /Fakename|https:|acme/
    );
  });

  it("logs a network failure by its class, never its message", async () => {
    const logger = { warn: vi.fn() };
    await loadDeploymentChangelog({
      ...options,
      fetch: vi.fn(async () => {
        throw new TypeError(
          "fetch failed https://api.github.com/repos/acme/repo Fakename#1234"
        );
      }),
      logger
    });

    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "deployment_changelog_failed",
      errorName: "TypeError",
      errorCode: null
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(
      /Fakename|https:|acme/
    );
  });

  it("does not log an unconfigured repository, which is not a failure", async () => {
    const logger = { warn: vi.fn() };
    await loadDeploymentChangelog({ environment: {}, logger });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("refreshing within GitHub's anonymous allowance (#1065)", () => {
  const TTL_MS = 5 * 60_000;
  const RETRY_MS = 30_000;

  type FakeDeployment = {
    id: number;
    state: string;
    updatedAt: string;
  };

  /** A local stand-in for GitHub: one repository, and an allowance to spend. */
  function fakeGithub() {
    const state = {
      now: Date.parse("2026-12-27T01:00:00Z"),
      deployments: {} as Record<string, FakeDeployment[]>,
      /** What a request matching the pattern gets instead of its data. */
      refuse: null as null | { match: RegExp; response: () => Response },
      requests: [] as string[]
    };
    const fetch = vi.fn(async (value: RequestInfo | URL) => {
      const url = new URL(String(value));
      const path = url.pathname.replace("/repos/acme/repo", "");
      state.requests.push(path);
      if (state.refuse?.match.test(path)) return state.refuse.response();
      if (path === "/deployments") {
        const environment = url.searchParams.get("environment")!;
        const size = Number(url.searchParams.get("per_page"));
        const page = Number(url.searchParams.get("page"));
        return jsonResponse(
          [...(state.deployments[environment] ?? [])]
            .sort((a, b) => b.id - a.id)
            .slice((page - 1) * size, page * size)
            .map(({ id, updatedAt }) => ({
              id,
              environment,
              sha: `sha${id}`,
              created_at: new Date(Date.UTC(2026, 11, 26, 0, id)).toISOString(),
              updated_at: updatedAt,
              statuses_url: `https://api.github.com/repos/acme/repo/deployments/${id}/statuses`
            }))
        );
      }
      const id = Number(/\/deployments\/(\d+)\/statuses$/.exec(path)?.[1]);
      if (id) {
        const found = Object.values(state.deployments)
          .flat()
          .find((deployment) => deployment.id === id)!;
        return jsonResponse([
          { state: found.state, created_at: found.updatedAt }
        ]);
      }
      return jsonResponse({
        commit: { message: `Ship ${path.split("/").at(-1)}` }
      });
    });
    const logger = { warn: vi.fn() };
    function changelog(options: { environments?: string[]; page?: number }) {
      const cached = createCachedDeploymentChangelog(
        {
          environment: {},
          repository: "acme/repo",
          environments: options.environments ?? ["production"],
          maxEntries: 20,
          maxDeploymentsPerEnvironment: options.page ?? 40,
          fetch,
          logger
        },
        {
          ttlMs: TTL_MS,
          unavailableTtlMs: RETRY_MS,
          now: () => state.now
        }
      );
      return async () => {
        state.requests.length = 0;
        const result = await cached();
        return result.kind === "available"
          ? result.entries.map((entry) => entry.summary)
          : result.kind;
      };
    }
    return { state, logger, changelog };
  }

  function deployment(id: number, state = "success"): FakeDeployment {
    return { id, state, updatedAt: `2026-12-26T01:${10 + id}:00Z` };
  }

  /** GitHub's answer once the hour's allowance is spent. */
  function spent(resetAt: number, status = 403) {
    return () =>
      new Response("{}", {
        status,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetAt / 1000)
        }
      });
  }

  it("spends one request per environment when nothing is new", async () => {
    const { state, changelog } = fakeGithub();
    state.deployments = {
      production: [deployment(1), deployment(2, "failure"), deployment(3)],
      staging: [deployment(4), deployment(5, "in_progress")]
    };
    const view = changelog({ environments: ["production", "staging"] });
    const first = await view();
    expect(first).toEqual(["Ship sha4", "Ship sha3", "Ship sha1"]);

    state.now += TTL_MS;
    expect(await view()).toEqual(first);
    expect(state.requests).toEqual(["/deployments", "/deployments"]);
  });

  it("does not page through an unchanged history again", async () => {
    const { state, changelog } = fakeGithub();
    state.deployments.production = [1, 2, 3, 4, 5].map((id) => deployment(id));
    const view = changelog({ page: 2 });
    const first = await view();
    expect(first).toHaveLength(5);

    state.now += TTL_MS;
    expect(await view()).toEqual(first);
    expect(state.requests).toEqual(["/deployments"]);
  });

  it("shows a new deployment after the cache time, reading only that one", async () => {
    const { state, changelog } = fakeGithub();
    state.deployments.production = [deployment(1), deployment(2)];
    const view = changelog({});
    await view();

    state.deployments.production.push(deployment(3));
    state.now += TTL_MS;
    expect(await view()).toEqual(["Ship sha3", "Ship sha2", "Ship sha1"]);
    expect(state.requests).toEqual([
      "/deployments",
      "/deployments/3/statuses",
      "/commits/sha3"
    ]);
  });

  it("shows a deployment that was still running at the last refresh", async () => {
    const { state, changelog } = fakeGithub();
    const running = deployment(2, "in_progress");
    state.deployments.production = [deployment(1), running];
    const view = changelog({});
    expect(await view()).toEqual(["Ship sha1"]);

    running.state = "success";
    running.updatedAt = "2026-12-26T02:00:00Z";
    state.now += TTL_MS;
    expect(await view()).toEqual(["Ship sha2", "Ship sha1"]);
  });

  it.each([/^\/commits/, /statuses$/])(
    "reads what failed again on the next refresh (%s)",
    async (match) => {
      const { state, changelog } = fakeGithub();
      state.deployments.production = [deployment(1)];
      state.refuse = { match, response: () => jsonResponse({}, 503) };
      const view = changelog({});
      await view();

      state.refuse = null;
      state.now += TTL_MS;
      expect(await view()).toEqual(["Ship sha1"]);
    }
  );

  it.each([
    ["an error", () => jsonResponse({}, 503)],
    ["a page that is not a list", () => jsonResponse({})]
  ])(
    "still shows the previous list when a refresh gets %s",
    async (_name, response) => {
      const { state, changelog } = fakeGithub();
      state.deployments.production = [deployment(1), deployment(2)];
      const view = changelog({});
      const first = await view();

      state.refuse = { match: /./, response };
      state.now += TTL_MS;
      expect(await view()).toEqual(first);

      state.refuse = null;
      state.deployments.production.push(deployment(3));
      state.now += RETRY_MS;
      expect(await view()).toHaveLength(3);
    }
  );

  it.each([403, 429])(
    "sends nothing after a %i rate-limit refusal until the reset",
    async (status) => {
      const { state, logger, changelog } = fakeGithub();
      state.deployments.production = [deployment(1)];
      const view = changelog({});
      const first = await view();

      state.now += TTL_MS;
      const resetAt = state.now + 50 * 60_000;
      state.refuse = { match: /./, response: spent(resetAt, status) };
      expect(await view()).toEqual(first);
      expect(state.requests).toHaveLength(1);

      state.refuse = null;
      state.deployments.production.push(deployment(2));
      for (; state.now < resetAt; state.now += RETRY_MS) {
        expect(await view()).toEqual(first);
        expect(state.requests).toEqual([]);
      }
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
        event: "deployment_changelog_failed",
        errorName: "GithubRateLimitError",
        errorCode: "github_rate_limited"
      });
      state.now = resetAt;
      expect(await view()).toEqual(["Ship sha2", "Ship sha1"]);
    }
  );

  it("does not replace the list when the refusal lands on a status read", async () => {
    // Break caught: a refused status read counted as "no success", so an
    // out-of-allowance refresh published a list with the deployment missing
    // and retried it at the next cache expiry, reset or not.
    const { state, changelog } = fakeGithub();
    state.deployments.production = [deployment(1)];
    const view = changelog({});
    await view();

    state.deployments.production.push(deployment(2));
    state.now += TTL_MS;
    const resetAt = state.now + 20 * 60_000;
    state.refuse = { match: /statuses$/, response: spent(resetAt) };
    expect(await view()).toEqual(["Ship sha1"]);
    state.refuse = null;
    state.now = resetAt - 1;
    await view();
    expect(state.requests).toEqual([]);
    state.now = resetAt;
    expect(await view()).toEqual(["Ship sha2", "Ship sha1"]);
  });

  it("lists entries whose commit read was refused, and waits for the reset", async () => {
    const { state, changelog } = fakeGithub();
    state.deployments.production = Array.from({ length: 20 }, (_, index) =>
      deployment(index + 1)
    );
    const resetAt = state.now + 20 * 60_000;
    state.refuse = { match: /^\/commits/, response: spent(resetAt) };
    const view = changelog({});
    expect(await view()).toEqual(Array(20).fill("Deploy production"));
    // One batch was already in flight; none follows the refusal.
    expect(
      state.requests.filter((path) => path.startsWith("/commits"))
    ).toHaveLength(8);

    state.refuse = null;
    for (state.now += TTL_MS; state.now < resetAt; state.now += TTL_MS) {
      expect(await view()).toHaveLength(20);
      expect(state.requests).toEqual([]);
    }
    state.now = resetAt;
    expect(await view()).toContain("Ship sha20");
  });

  it.each([
    ["retry-after", { "retry-after": "120" }, 429, 120_000],
    ["no reset time", {}, 429, 60_000],
    ["an ordinary refusal", {}, 403, RETRY_MS]
  ])(
    "waits the right time for %s",
    async (_name, headers: Record<string, string>, status, waitMs) => {
      const { state, changelog } = fakeGithub();
      state.deployments.production = [deployment(1)];
      state.refuse = {
        match: /./,
        response: () => new Response("{}", { status, headers })
      };
      const view = changelog({});
      expect(await view()).toBe("unavailable");

      state.refuse = null;
      state.now += waitMs - 1;
      expect(await view()).toBe("unavailable");
      expect(state.requests).toEqual([]);
      state.now += 1;
      expect(await view()).toEqual(["Ship sha1"]);
    }
  );
});
