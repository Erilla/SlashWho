import { logFailure, type StructuredLogger } from "@slashwho/application";

import { webLogger } from "./logger";

type ChangeLogEnvironment = Readonly<{
  id: number;
  createdAt: Date;
  environment: string;
  commit: string;
  summary: string;
  links: readonly {
    number: number;
    href: string;
    label: string;
  }[];
  commitUrl: string;
}>;

type ChangeLogUnavailable = Readonly<{
  kind: "unavailable";
  generatedAt: Date;
  reason: string;
  /** Set after a rate-limit refusal: when GitHub will answer again. */
  retryAt?: Date;
}>;

export type ChangelogResult = Readonly<
  | {
      kind: "available";
      source: "github_deployments";
      repository: string;
      generatedAt: Date;
      entries: readonly ChangeLogEnvironment[];
    }
  | ChangeLogUnavailable
>;

/**
 * What one process has already learnt from GitHub (#1065). The anonymous
 * allowance is 60 requests an hour and a load from nothing spends about 41, so
 * a refresh must not read again what cannot have changed. Lost on restart.
 */
type ChangelogMemory = {
  /** The success of each deployment known to have succeeded, by its id. */
  readonly successes: Map<number, GithubDeploymentStatus>;
  /** Each commit's message, or null when it has none, by SHA. */
  readonly messages: Map<string, string | null>;
  /** Each environment's last complete load. */
  readonly environments: Map<
    string,
    Readonly<{ key: string; entries: readonly ChangeLogEnvironment[] }>
  >;
  /** No request is sent before this time, set by a rate-limit refusal. */
  heldUntil: number;
};

function createChangelogMemory(): ChangelogMemory {
  return {
    successes: new Map(),
    messages: new Map(),
    environments: new Map(),
    heldUntil: 0
  };
}

type ChangelogLoadOptions = Readonly<{
  environment?: Readonly<Record<string, string | undefined>>;
  repository?: string;
  environments?: readonly string[];
  maxEntries?: number;
  fetch?: typeof globalThis.fetch;
  githubToken?: string | undefined;
  maxDeploymentsPerEnvironment?: number;
  /** Where a failed GitHub read is logged (#861). */
  logger?: Pick<StructuredLogger, "warn"> | undefined;
  /** Carried from one load to the next; a load without it starts afresh. */
  memory?: ChangelogMemory;
  now?: () => number;
}>;

type GithubDeployment = Readonly<{
  id: number;
  environment: string | null;
  sha: string;
  created_at: string;
  /** Moves with every new status, so it tells a settled page from a changed one. */
  updated_at: string;
  statuses_url: string;
  description?: string | null;
}>;

type GithubDeploymentStatus = Readonly<{
  state: string;
  created_at: string | null;
}>;

type GithubCommit = Readonly<{
  sha: string;
  commit: {
    message: string;
  };
}>;

const githubApiBase = "https://api.github.com";
const defaultMaxEntries = 20;
const defaultDeploymentsPerEnvironment = 40;
// Parallel GitHub reads per batch: enough to collapse ~40 serial round trips
// into a handful, without bursting a whole page of requests at once.
const githubReadConcurrency = 8;

function parseList(value: string | undefined): readonly string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
}

function parseInteger(
  value: number | undefined,
  fallback: number,
  min: number
): number {
  if (value === undefined || Number.isNaN(value) || !Number.isInteger(value)) {
    return fallback;
  }
  return Math.max(min, value);
}

function parseDate(input: string | null, fallback: number): Date {
  const date = new Date(input ?? "");
  return Number.isNaN(date.valueOf()) ? new Date(fallback) : date;
}

function normalizeReferences(text: string): string[] {
  const matchSet = new Set<string>();
  for (const match of text.matchAll(/#(\d+)/g)) {
    // The pattern's one capture group always participates in a match.
    matchSet.add(match[1]!);
  }
  return [...matchSet];
}

function buildSummary(message: string): string {
  const [firstLine = ""] = message.split("\n");
  const trimmed = firstLine.trim();
  if (trimmed.length > 0) return trimmed;
  return "Deployment";
}

function safeLink(repository: string, issueNumber: string): string {
  return `https://github.com/${repository}/issues/${issueNumber}`;
}

function parseChangelogOptions(input: ChangelogLoadOptions): {
  repository: string;
  environments: readonly string[];
  maxEntries: number;
  maxDeploymentsPerEnvironment: number;
  fetch: typeof globalThis.fetch;
  githubToken?: string | undefined;
} {
  const source = input.environment ?? process.env;
  const repository = (
    input.repository ??
    source.SLASHWHO_CHANGELOG_REPOSITORY ??
    source.GITHUB_REPOSITORY ??
    ""
  ).trim();
  if (!repository) {
    throw new Error("changelog_repository_missing");
  }

  const environments = (
    input.environments?.length
      ? input.environments
      : parseList(source.SLASHWHO_CHANGELOG_ENVIRONMENTS)
  ).map((environment) => environment.toLowerCase());
  const normalized = environments.length > 0 ? environments : ["production"];

  const maxEntries = parseInteger(
    input.maxEntries ?? Number(source.SLASHWHO_CHANGELOG_MAX_ENTRIES),
    defaultMaxEntries,
    1
  );
  const maxDeploymentsPerEnvironment = parseInteger(
    input.maxDeploymentsPerEnvironment ??
      Number(source.SLASHWHO_CHANGELOG_MAX_DEPLOYMENTS_PER_ENVIRONMENT),
    defaultDeploymentsPerEnvironment,
    1
  );

  return {
    repository,
    environments: normalized,
    maxEntries,
    maxDeploymentsPerEnvironment,
    fetch: input.fetch ?? globalThis.fetch,
    githubToken:
      input.githubToken ?? source.SLASHWHO_GITHUB_TOKEN ?? source.GITHUB_TOKEN
  };
}

function createHeaders(token: string | undefined): HeadersInit {
  const headers = new Headers({
    accept: "application/vnd.github+json",
    "user-agent": "SlashWho deployment changelog"
  });
  if (token) headers.set("authorization", `Bearer ${token}`);
  return headers;
}

/** GitHub refused a request for the rate limit, or one is not worth sending. */
class GithubRateLimitError extends Error {
  override readonly name = "GithubRateLimitError";
  constructor(readonly retryAt: number) {
    super("github_rate_limited");
  }
}

/** When a rate-limit refusal ends, or null for any other response. */
function rateLimitEnd(response: Response, now: number): number | null {
  if (response.status !== 403 && response.status !== 429) return null;
  const retryAfter = Number(response.headers.get("retry-after"));
  if (retryAfter > 0) return now + retryAfter * 1000;
  const spent = response.headers.get("x-ratelimit-remaining") === "0";
  const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
  if (spent && reset > now) return reset;
  // GitHub asks for at least a minute when it gives no usable time.
  return spent || response.status === 429 ? now + 60_000 : null;
}

/** Sends nothing between a rate-limit refusal and the time it ends. */
function holdWhileRateLimited(
  fetchInstance: typeof globalThis.fetch,
  memory: ChangelogMemory,
  now: () => number
): typeof globalThis.fetch {
  return async (input, init) => {
    if (now() < memory.heldUntil) {
      throw new GithubRateLimitError(memory.heldUntil);
    }
    const response = await fetchInstance(input, init);
    const end = rateLimitEnd(response, now());
    if (end !== null) {
      memory.heldUntil = Math.max(memory.heldUntil, end);
      throw new GithubRateLimitError(memory.heldUntil);
    }
    return response;
  };
}

async function fetchJson<T>(
  fetchInstance: typeof globalThis.fetch,
  input: string,
  headers: HeadersInit
): Promise<T> {
  const response = await fetchInstance(input, { headers });
  if (!response.ok) {
    throw new Error(`fetch_failed:${response.status}`);
  }
  return (await response.json()) as T;
}

async function readDeploymentStatus(
  fetchInstance: typeof globalThis.fetch,
  statusUrl: string,
  headers: HeadersInit
): Promise<GithubDeploymentStatus | null> {
  const statuses = await fetchJson<GithubDeploymentStatus[]>(
    fetchInstance,
    `${statusUrl}?per_page=100`,
    headers
  );
  if (!Array.isArray(statuses)) return null;
  return statuses.find((status) => status?.state === "success") ?? null;
}

async function readDeploymentCommitMessage(
  fetchInstance: typeof globalThis.fetch,
  repository: string,
  sha: string,
  headers: HeadersInit
): Promise<string | null> {
  const commit = await fetchJson<GithubCommit>(
    fetchInstance,
    `${githubApiBase}/repos/${repository}/commits/${sha}`,
    headers
  );
  return commit.commit?.message ?? null;
}

/** The deployment's success, null when it has none, undefined when unread. */
async function readSuccess(
  fetchInstance: typeof globalThis.fetch,
  deployment: GithubDeployment,
  headers: HeadersInit,
  memory: ChangelogMemory
): Promise<GithubDeploymentStatus | null | undefined> {
  const known = memory.successes.get(deployment.id);
  if (known) return known;
  try {
    const status = await readDeploymentStatus(
      fetchInstance,
      deployment.statuses_url,
      headers
    );
    if (status) memory.successes.set(deployment.id, status);
    return status;
  } catch (error) {
    // Every later read would be refused too, so the load as a whole failed.
    if (error instanceof GithubRateLimitError) throw error;
    return undefined;
  }
}

/** The commit's message, null when it has none, undefined when unread. */
async function readCommitMessage(
  fetchInstance: typeof globalThis.fetch,
  repository: string,
  sha: string,
  headers: HeadersInit,
  memory: ChangelogMemory
): Promise<string | null | undefined> {
  const known = memory.messages.get(sha);
  if (known !== undefined) return known;
  try {
    const message = await readDeploymentCommitMessage(
      fetchInstance,
      repository,
      sha,
      headers
    );
    memory.messages.set(sha, message);
    return message;
  } catch {
    // Commit enrichment is optional; retain the deployment with a fallback summary.
    return undefined;
  }
}

type SelectedDeployment = Readonly<{
  deployment: GithubDeployment;
  status: GithubDeploymentStatus;
}>;

async function loadForEnvironment(
  repository: string,
  environment: string,
  maxEntries: number,
  maxDeploymentsPerEnvironment: number,
  fetchInstance: typeof globalThis.fetch,
  headers: HeadersInit,
  memory: ChangelogMemory
): Promise<readonly ChangeLogEnvironment[]> {
  let key = "";
  let complete = true;
  const selected = new Map<string, SelectedDeployment>();
  const pageSize = Math.min(100, maxDeploymentsPerEnvironment);
  for (let page = 1; ; page += 1) {
    const deployments = await fetchJson<GithubDeployment[]>(
      fetchInstance,
      `${githubApiBase}/repos/${repository}/deployments?environment=${encodeURIComponent(environment)}&per_page=${pageSize}&page=${page}`,
      headers
    );
    // Not an empty history: read as one, it would replace a good list.
    if (!Array.isArray(deployments)) {
      throw new Error("changelog_deployments_invalid");
    }
    if (page === 1) {
      // Same newest page, none of it with a new status: same entries.
      key = JSON.stringify([
        maxEntries,
        deployments.map((deployment) => [
          deployment?.id,
          deployment?.updated_at
        ])
      ]);
      const last = memory.environments.get(environment);
      if (last?.key === key) return last.entries;
    }

    const candidates = [...deployments]
      .sort(compareDeployments)
      .filter((deployment) => deployment?.sha && deployment.statuses_url);
    // Statuses are read a batch at a time, newest first, so selection stays in
    // order and stops within one batch of the cap instead of reading the page.
    for (
      let offset = 0;
      offset < candidates.length && selected.size < maxEntries;
      offset += githubReadConcurrency
    ) {
      const batch = candidates.slice(offset, offset + githubReadConcurrency);
      const statuses = await Promise.all(
        batch.map((deployment) =>
          readSuccess(fetchInstance, deployment, headers, memory)
        )
      );
      if (statuses.includes(undefined)) complete = false;
      batch.forEach((deployment, index) => {
        const status = statuses[index];
        if (!status || selected.size >= maxEntries) return;
        if (selected.has(deployment.sha)) return;
        selected.set(deployment.sha, { deployment, status });
      });
    }

    if (selected.size >= maxEntries || deployments.length < pageSize) break;
  }

  const chosen = [...selected.values()];
  const messages: (string | null | undefined)[] = [];
  for (
    let offset = 0;
    offset < chosen.length;
    offset += githubReadConcurrency
  ) {
    const batch = chosen.slice(offset, offset + githubReadConcurrency);
    messages.push(
      ...(await Promise.all(
        batch.map(({ deployment }) =>
          readCommitMessage(
            fetchInstance,
            repository,
            deployment.sha,
            headers,
            memory
          )
        )
      ))
    );
  }

  if (messages.includes(undefined)) complete = false;

  const entries = chosen
    .map(({ deployment, status }, index) =>
      toEntry(
        repository,
        environment,
        deployment,
        status,
        messages[index] ?? null
      )
    )
    .sort(compareEntries);
  // A load with an unread part is not kept, so the next one reads that part.
  if (complete) memory.environments.set(environment, { key, entries });
  return entries;
}

function toEntry(
  repository: string,
  environment: string,
  deployment: GithubDeployment,
  status: GithubDeploymentStatus,
  commitMessage: string | null
): ChangeLogEnvironment {
  const commitSha = deployment.sha;
  const summary = commitMessage
    ? buildSummary(commitMessage)
    : `Deploy ${environment}`;
  const links = commitMessage
    ? normalizeReferences(commitMessage)
        .slice(0, 4)
        .map((number) => ({
          number: Number(number),
          href: safeLink(repository, number),
          label: `#${number}`
        }))
    : [];
  const deployedAt = parseDate(
    status.created_at,
    parseDate(deployment.created_at, 0).valueOf()
  );
  return {
    id: deployment.id,
    createdAt: deployedAt,
    environment,
    commit: commitSha,
    summary,
    links,
    commitUrl: `https://github.com/${repository}/commit/${commitSha}`
  };
}

function compareDeployments(
  left: GithubDeployment,
  right: GithubDeployment
): number {
  const byCreated =
    new Date(right.created_at).valueOf() - new Date(left.created_at).valueOf();
  return byCreated || right.id - left.id;
}

function compareEntries(
  left: ChangeLogEnvironment,
  right: ChangeLogEnvironment
): number {
  const byCreated = right.createdAt.valueOf() - left.createdAt.valueOf();
  return byCreated || right.id - left.id;
}

export async function loadDeploymentChangelog(
  options: ChangelogLoadOptions = {}
): Promise<ChangelogResult> {
  const { memory = createChangelogMemory(), now = Date.now } = options;
  const startedAt = now();
  try {
    const {
      repository,
      environments,
      maxEntries,
      maxDeploymentsPerEnvironment,
      fetch: unheldFetch,
      githubToken
    } = parseChangelogOptions(options);

    const fetchInstance = holdWhileRateLimited(unheldFetch, memory, now);
    const headers = createHeaders(githubToken);
    const entries = new Map<string, ChangeLogEnvironment>();

    for (const environmentName of environments) {
      const byEnvironment = await loadForEnvironment(
        repository,
        environmentName,
        Math.max(1, maxEntries - entries.size),
        maxDeploymentsPerEnvironment,
        fetchInstance,
        headers,
        memory
      );
      for (const entry of byEnvironment) {
        if (entries.has(entry.commit)) continue;
        entries.set(entry.commit, entry);
        if (entries.size >= maxEntries) break;
      }
      if (entries.size >= maxEntries) break;
    }

    const ordered = [...entries.values()].sort(compareEntries);

    return {
      kind: "available",
      source: "github_deployments",
      repository,
      generatedAt: new Date(startedAt),
      entries: ordered
    };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "changelog_repository_missing"
    ) {
      return {
        kind: "unavailable",
        generatedAt: new Date(startedAt),
        reason:
          "Set SLASHWHO_CHANGELOG_REPOSITORY or GITHUB_REPOSITORY to enable changelog entries."
      };
    }
    // The page still says only "unavailable"; the log says why, by the
    // error's class and the response's status class. Never the message: a
    // fetch error's can carry the request URL.
    logFailure(
      options.logger,
      { event: "deployment_changelog_failed", ...githubStatusClass(error) },
      error
    );
    return {
      kind: "unavailable",
      generatedAt: new Date(startedAt),
      reason: "Deployment changelog metadata is unavailable right now.",
      ...(error instanceof GithubRateLimitError
        ? { retryAt: new Date(error.retryAt) }
        : {})
    };
  }
}

/** `http_4xx` or `http_5xx` from `fetchJson`'s own message, else nothing. */
function githubStatusClass(error: unknown): { reason?: string } {
  const match =
    error instanceof Error
      ? /^fetch_failed:([45])\d\d$/.exec(error.message)
      : null;
  return match ? { reason: `http_${match[1]}xx` } : {};
}

type ChangelogCacheOptions = Readonly<{
  ttlMs: number;
  unavailableTtlMs: number;
  now?: () => number;
}>;

/**
 * Wraps a changelog loader so repeated page views reuse one result for the TTL
 * and concurrent views share a single in-flight load. A failed refresh serves
 * the last available result, and is retried soon, so a GitHub outage recovers
 * quickly without every view retrying it. A rate-limit refusal is not retried
 * before the time it gives.
 */
export function createChangelogCache(
  load: () => Promise<ChangelogResult>,
  { ttlMs, unavailableTtlMs, now = Date.now }: ChangelogCacheOptions
): () => Promise<ChangelogResult> {
  let pending: Promise<ChangelogResult> | null = null;
  let lastAvailable: ChangelogResult | null = null;
  let expiresAt = 0;
  return () => {
    if (pending && now() < expiresAt) return pending;
    // A load in flight never expires, so no other can start or settle first.
    expiresAt = Number.POSITIVE_INFINITY;
    pending = load().then(
      (result) => {
        if (result.kind === "available") {
          lastAvailable = result;
          expiresAt = now() + ttlMs;
          return result;
        }
        expiresAt = Math.max(
          now() + unavailableTtlMs,
          result.retryAt?.valueOf() ?? 0
        );
        return lastAvailable ?? result;
      },
      (error: unknown) => {
        if (!lastAvailable) {
          pending = null;
          throw error;
        }
        expiresAt = now() + unavailableTtlMs;
        return lastAvailable;
      }
    );
    return pending;
  };
}

/** A changelog whose refreshes read from GitHub only what may have changed. */
export function createCachedDeploymentChangelog(
  options: Omit<ChangelogLoadOptions, "memory" | "now">,
  cache: ChangelogCacheOptions
): () => Promise<ChangelogResult> {
  const memory = createChangelogMemory();
  return createChangelogCache(
    () =>
      loadDeploymentChangelog({
        ...options,
        memory,
        ...(cache.now ? { now: cache.now } : {})
      }),
    cache
  );
}

export const loadCachedDeploymentChangelog = createCachedDeploymentChangelog(
  { logger: webLogger },
  { ttlMs: 5 * 60_000, unavailableTtlMs: 30_000 }
);
