import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  PROCESS_STATS_FIELDS,
  RANKINGS_FAILURE_FIELDS,
  PARSER_USAGE_FIELDS,
  WORK_USAGE_FIELDS,
  failureFields,
  noBestEffortFailures
} from "@slashwho/application";
import pino from "pino";
import { describe, expect, it } from "vitest";

import {
  DRAIN_DEFERRAL_REASONS,
  POLL_DEFERRAL_REASONS,
  noDeferrals
} from "./applicant-deferrals";
import type {
  ApplicantLinkCounts,
  closeStaleApplicantApplications
} from "./applicant-links";
import type { drainApplicantIntents } from "./applicant-watcher";
import { createWorkerLogger, flushLoggerSync, redactSensitive } from "./logger";

describe("worker logger", () => {
  it("flushes a buffered record synchronously, as an exit listener needs (#874)", () => {
    // Break caught: pino's default stdout stream buffers and flushes from an
    // exit listener registered before worker_exit's, so on process.exit the
    // exit record stayed in the buffer and was lost.
    const directory = mkdtempSync(join(tmpdir(), "worker-exit-"));
    const file = join(directory, "log.ndjson");
    const fd = openSync(file, "w");
    try {
      const logger = createWorkerLogger(
        pino.destination({ dest: fd, sync: false, minLength: 4096 })
      );
      logger.error({ event: "worker_exit", exitCode: 1, uptimeMs: 5 });
      expect(readFileSync(file, "utf8")).toBe("");

      flushLoggerSync(logger);

      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        event: "worker_exit",
        exitCode: 1,
        uptimeMs: 5
      });
    } finally {
      closeSync(fd);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the default stdout destination asynchronous (#874)", () => {
    // Break caught: making stdout synchronous to save the exit record would
    // block the worker on every log line; only worker_exit is flushed.
    const logger = createWorkerLogger();
    const stream = (logger as unknown as Record<symbol, unknown>)[
      pino.symbols.streamSym
    ] as { sync?: boolean };

    expect(stream.sync).toBe(false);
  });

  it("never throws from a flush it cannot make (#874)", () => {
    // Break caught: an exit listener that throws replaces the exit record
    // with a crash; a test logger or a future pino has no flushSync.
    const streamless = createWorkerLogger(new PassThrough());
    const failing = createWorkerLogger(
      Object.assign(new PassThrough(), {
        flushSync() {
          throw new Error("flush failed");
        }
      })
    );

    expect(() => flushLoggerSync(streamless)).not.toThrow();
    expect(() => flushLoggerSync(failing)).not.toThrow();
    expect(() =>
      flushLoggerSync({ info() {}, warn() {}, error() {} })
    ).not.toThrow();
    expect(() => flushLoggerSync(null)).not.toThrow();
  });

  it.each([
    ["info", 30],
    ["warn", 40],
    ["error", 50]
  ] as const)(
    "applies the allowlist and redaction at %s, the level it writes (#869)",
    async (level, number) => {
      // Break caught: the allowlist and redaction must not depend on the
      // level; a failure record at warn or error passes the same formatter.
      const marker = "UNIQUE_LEVEL_MARKER_4e1c07";
      const output = new PassThrough();
      let captured = "";
      output.on("data", (chunk) => {
        captured += chunk.toString();
      });
      const logger = createWorkerLogger(output);

      logger[level]({
        event: "queue_depth_failed",
        errorName: "TypeError",
        errorCode: null,
        battletag: `Fakename#1234 ${marker}`,
        rawUrl: `https://raider.io/?access_key=${marker}`,
        queues: { webhookUrl: marker, depth: 1 }
      });
      await new Promise((resolve) => setImmediate(resolve));

      const record = JSON.parse(captured) as Record<string, unknown>;
      expect(record).toMatchObject({
        level: number,
        event: "queue_depth_failed",
        errorName: "TypeError",
        errorCode: null,
        queues: { webhookUrl: "[Redacted]", depth: 1 },
        droppedFields: ["battletag", "rawUrl"]
      });
      expect(captured).not.toContain(marker);
      expect(captured).not.toContain("Fakename");
    }
  );

  it("redacts credentials, bodies, and private lookup values", async () => {
    // Break caught: sensitive lookup or request values could enter structured logs.
    const marker = "UNIQUE_PRIVATE_MARKER_9f103d";
    const output = new PassThrough();
    let captured = "";
    output.on("data", (chunk) => {
      captured += chunk.toString();
    });
    const logger = createWorkerLogger(output);

    logger.info(
      {
        authorization: marker,
        cookie: marker,
        ownerId: marker,
        profileGuess: marker,
        validationName: marker,
        req: {
          headers: { authorization: marker, cookie: marker },
          body: { rawUpstreamPayload: marker }
        },
        context: {
          upstream: {
            owner_id: marker,
            validation_name: marker
          }
        }
      },
      "safe_event"
    );
    await new Promise((resolve) => setImmediate(resolve));

    expect(captured).toContain("safe_event");
    expect(captured).not.toContain(marker);
  });

  it("handles cycles and redacts generic private lookup keys", () => {
    // Break caught: cyclic diagnostic data could crash logging or expose lookup
    // secrets. The allowlist drops an unlisted object outright, so this pins
    // the backstop that runs over a kept one.
    const marker = "UNIQUE_CYCLIC_MARKER_b6221e";
    const value: Record<string, unknown> = {
      region: "eu",
      realm: "silvermoon",
      name: "normalized-root",
      rawUrl: marker,
      owner: marker,
      profile: marker,
      validationGuess: marker
    };
    value.self = value;

    let redacted: unknown;
    expect(() => (redacted = redactSensitive({ value }))).not.toThrow();
    const serialized = JSON.stringify(redacted);

    expect(serialized).toContain("normalized-root");
    expect(serialized).toContain("[Circular]");
    expect(serialized).not.toContain(marker);
  });

  it("keeps every queue_depth count, nested under queues, whole (#876)", () => {
    // Break caught: the allowlist filters top-level names only, so the split
    // counts survive because `queues` is kept whole; a change that started
    // filtering nested names would drop them without a droppedFields entry.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });
    const evidence = {
      depth: 3,
      oldestWaitMs: 90500,
      ready: 1,
      deferred: 2,
      active: 1,
      oldestReadyWaitMs: 12001
    };

    logger.info({
      event: "queue_depth",
      queues: { "collect-character-evidence": evidence }
    });

    expect(JSON.parse(lines[0]!)).toEqual({
      level: 30,
      time: expect.any(Number),
      event: "queue_depth",
      queues: { "collect-character-evidence": evidence }
    });
  });

  it("censors a credential nested inside a field the allowlist keeps", () => {
    // Break caught: `queues` is kept whole, so a secret that reached it would
    // print unless the backstop still ran over kept fields.
    const marker = "UNIQUE_NESTED_KEPT_MARKER_31d0aa";
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });

    logger.info({
      event: "queue_depth",
      queues: { "discover-character": { depth: 1, clientSecret: marker } }
    });

    const record = JSON.parse(lines[0]!) as {
      queues: Record<string, Record<string, unknown>>;
    };
    expect(record.queues["discover-character"]).toEqual({
      depth: 1,
      clientSecret: "[Redacted]"
    });
  });

  it("redacts every ephemeral fingerprint and credential marker", async () => {
    // Break caught: diagnostic objects could serialize achievement material,
    // access tokens, or comparison scores outside the handler allowlist.
    const marker = "UNIQUE_FINGERPRINT_MARKER_414f8b";
    const output = new PassThrough();
    let captured = "";
    output.on("data", (chunk) => {
      captured += chunk.toString();
    });
    const logger = createWorkerLogger(output);

    logger.info(
      {
        achievementId: marker,
        achievementIds: marker,
        achievementTimestamp: marker,
        completionTimestamp: marker,
        accessToken: marker,
        refreshToken: marker,
        fingerprint: marker,
        fingerprintScore: marker,
        matchScore: marker,
        identicalPercent: marker,
        nested: {
          achievements: marker,
          timestamps: marker,
          token: marker,
          score: marker
        }
      },
      "fingerprint_event"
    );
    await new Promise((resolve) => setImmediate(resolve));

    expect(captured).toContain("fingerprint_event");
    expect(captured).not.toContain(marker);
  });

  it("keeps the evidence_job performance fields", () => {
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });

    logger.info({
      event: "evidence_job",
      runId: "run-1",
      correlationId: "c1",
      durationMs: 50,
      queueWaitMs: 2_000,
      warcraftLogsMs: 40,
      warcraftLogsCalls: 1,
      warcraftLogsMaxCallMs: 40,
      dbMs: 10,
      dbCalls: 2,
      dbMaxCallMs: 6,
      dbMaxCallName: "applicantRuns.claimNext",
      dbRosterMs: 5,
      dbRosterCalls: 1,
      dbRosterMaxCallMs: 5,
      dbRosterMaxCallName: "evidence.raiderIoRoster",
      origin: "dossier_initial",
      outcome: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      requestCapUsed: 80,
      killCount: 4
    });

    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    // What queued the run is the point of #708; dropping it would leave the
    // queue as unexplained as before.
    expect(record.origin).toBe("dossier_initial");
    // The worker allowlist admits the dedicated roster family by pattern, in
    // the same way as the other measurement prefixes.
    expect(record).toMatchObject({
      dbRosterMs: 5,
      dbRosterCalls: 1,
      dbRosterMaxCallMs: 5,
      dbRosterMaxCallName: "evidence.raiderIoRoster"
    });
    for (const [key, value] of Object.entries(record)) {
      expect(value, `${key} was redacted`).not.toBe("[Redacted]");
    }
  });

  it("censors a visitor's upstream credential under every key that could carry one", () => {
    // Break caught: this logger is a denylist, so a credential field added to
    // a worker record later would be printed verbatim. The evidence job now
    // handles visitor-supplied Warcraft Logs keys, which makes this the
    // highest-stakes name set in the file.
    const marker = "visitor-supplied-secret-value";
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });

    logger.info({
      event: "evidence_job",
      clientId: marker,
      clientSecret: marker,
      accessKey: marker,
      apiKey: marker,
      secret: marker,
      credentials: marker,
      run: {
        wclClientId: marker,
        wclClientSecret: marker,
        wclClientIdEncrypted: marker,
        wclClientSecretEncrypted: marker,
        credential: marker
      }
    });

    expect(lines[0]).toContain("evidence_job");
    expect(lines[0]).not.toContain(marker);
  });

  it("redacts provider-prefixed and other credential names not literally listed", () => {
    // Break caught: a security review found these seven credential-bearing
    // names reachable in worker payloads but not caught by the denylist,
    // because exact matching can't survive a provider prefix. This proves
    // the substring backstop closes the gap, including when nested.
    const marker = "UNIQUE_PROVIDER_CREDENTIAL_MARKER_7c2ab1";
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });

    logger.info({
      event: "evidence_job",
      config: {
        blizzardClientId: marker,
        blizzardClientSecret: marker,
        warcraftLogsClientId: marker,
        warcraftLogsClientSecret: marker,
        evidenceJobCredentialEncryptionKey: marker,
        databaseUrl: marker
      },
      options: {
        decryptionKey: marker
      }
    });

    expect(lines[0]).toContain("evidence_job");
    expect(lines[0]).not.toContain(marker);
  });

  it("redacts a webhook url, whose path is itself the credential", () => {
    // Break caught: a webhook URL carries its secret in the path, so logging
    // one in full hands over the ability to post as us.
    const marker = "UNIQUE_WEBHOOK_MARKER_4f91ce";
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });

    logger.info({
      event: "worker_config",
      config: {
        discoveryWebhookUrl: `https://discord.com/api/webhooks/1/${marker}`,
        maintainerAlertWebhookUrl: `https://hooks.example.test/${marker}`
      }
    });

    expect(lines[0]).toContain("worker_config");
    expect(lines[0]).not.toContain(marker);
  });

  it("does not redact ordinary telemetry fields that this branch exists to produce", () => {
    // Break caught: widening the matcher to a substring rule could quietly
    // swallow unrelated fields that merely share letters with a credential
    // name (e.g. providerName, characterCount), silencing the telemetry.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });

    logger.info({
      event: "evidence_job",
      provider: "warcraftlogs",
      durationMs: 50,
      characterCount: 3,
      correlationId: "c1",
      outcome: "complete"
    });

    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record.provider).toBe("warcraftlogs");
    expect(record.durationMs).toBe(50);
    expect(record.characterCount).toBe(3);
    expect(record.correlationId).toBe("c1");
    expect(record.outcome).toBe("complete");
  });

  it("drops a field it does not know, and names it instead", () => {
    // Break caught: the allowlist silently swallowing a new field would lose
    // telemetry nobody noticed was gone; naming it makes the omission show.
    const marker = "UNIQUE_UNLISTED_FIELD_MARKER_c83e10";
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });

    logger.info({
      event: "evidence_job",
      characterName: marker,
      raiderIoCharacterName: marker,
      durationMs: 5
    });

    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(lines[0]).not.toContain(marker);
    expect(record.durationMs).toBe(5);
    expect(record.droppedFields).toEqual([
      "characterName",
      "raiderIoCharacterName"
    ]);
  });

  it("keeps every field of the records the worker writes", () => {
    // Break caught: moving from a denylist to an allowlist drops anything the
    // list forgot. These are the worker's records, field for field.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });
    const records: Record<string, unknown>[] = [
      {
        event: "evidence_job",
        runId: "run-1",
        correlationId: "c1",
        queueWaitMs: 1,
        slotWaitMs: 1,
        publishMs: 1,
        publishCalls: 1,
        publishMaxCallMs: 1,
        attempt: 1,
        outcome: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        killCount: 0,
        raiderIoHistoricOutcome: null,
        verifiedKillsSearched: null,
        verifiedKillsSkippedEmpty: null,
        attendanceRecoveredKills: null,
        tierSearchRaidId: null,
        tierSearchOutcome: null,
        tierSearchRecoveredKills: null,
        tierSearchRecoveredWipes: null,
        terminalTierCount: 0,
        requestCapUsed: 80,
        parseRequestCapUsed: 20,
        pointsLimitPerHour: null,
        pointsRemainingBefore: null,
        pointsResetInSecondsBefore: null,
        pointsSpentByRun: null,
        pointsRemainingAfter: null,
        errorName: null,
        errorCode: null,
        retryDecision: null,
        retryReason: null,
        stopDisposition: null,
        limitationQuery: null,
        raiderIoLimitationCode: null,
        durationMs: 0,
        // Measurement totals, by every suffix the scope writes.
        warcraftLogsMs: 1,
        warcraftLogsCalls: 1,
        warcraftLogsMaxCallMs: 1,
        warcraftLogsMaxCallName: "getFirstKillReports",
        warcraftLogsHistoryScanRequests: 1,
        warcraftLogsHistoryScanMs: 1,
        warcraftLogsGuildAttendanceLimited: 1,
        warcraftLogsMaxRequestMs: 1,
        warcraftLogsMaxRequestName: "history_scan",
        warcraftLogsHistoricAliasMs: 1,
        raiderIoRankingsRequests: 1,
        raiderIoRankingPhysicalCalls: 1,
        raiderIoRankingLogicalKeys: 1,
        blizzardAchievementsRequests: 1,
        blizzardLimiterWaitMs: 1,
        blizzardMinCallMs: 1,
        blizzardFastCalls: 1,
        blizzardFastCallThresholdMs: 1,
        // Requests their own deadline ended (#893), kept by the measurement
        // pattern rather than by name.
        blizzardTimeoutCalls: 1,
        warcraftLogsTimeoutCalls: 1,
        dbCallMs: 1,
        limiterWaitMs: 1,
        retryAfterMaxMs: 1,
        rateLimitHits: 1,
        runJoined: true,
        warcraftLogsThrottles: 1,
        warcraftLogsRetryAfterMaxMs: 1
      },
      {
        event: "discovery_run",
        runId: "run-2",
        region: "eu",
        realm: "silvermoon",
        name: "ryii",
        startedFrom: "sweep",
        attempt: 1,
        outcome: "complete",
        state: "complete",
        limitationCode: null,
        characterCount: 3,
        guildReadsDropped: 1,
        durationMs: 1,
        correlationId: null,
        queueWaitMs: null,
        fingerprintQueueWaitMs: null,
        fingerprintReservedRequests: 0,
        fingerprintUsedRequests: 0,
        fingerprintChargedRequests: 3,
        fingerprintSetupMs: 0,
        fingerprintSetupRequests: 0,
        fingerprintDurationMs: 0,
        fingerprintReservationId: "reservation-1",
        fingerprintContinuation: true,
        fingerprintCycleIndex: 2,
        fingerprintHistoricalGuilds: 0,
        fingerprintEligibleCandidates: 5,
        fingerprintRemainingCandidates: 2,
        fingerprintSweepMs: 1,
        blizzardFingerprintRequests: 1,
        blizzardFingerprintResponseMs: 1,
        blizzardFingerprintBodyMs: 1,
        blizzardFingerprintParses: 1,
        blizzardFingerprintParseMs: 1,
        blizzardFingerprintMaxPendingParses: 1,
        raiderIoMs: 1,
        raiderIoCallMs: 1,
        raiderIoCalls: 1,
        raiderIoMaxCallMs: 1,
        raiderIoMaxCallName: "getCharacter"
      },
      {
        event: "upstream_throttle",
        provider: "blizzard",
        retryAfterMs: 1,
        runId: "run-3"
      },
      {
        event: "fingerprint_parser_thread_died",
        reason: "thread_exit",
        exitCode: 1,
        pendingParses: 1,
        poolThreads: 3,
        poolPendingParses: 2,
        suppressed: 0,
        errorName: null,
        errorCode: null
      },
      {
        event: "fingerprint_parser_fallback",
        reason: "spawn_failed",
        poolThreads: 0,
        poolPendingParses: 0,
        suppressed: 4,
        errorName: "RangeError",
        errorCode: null
      },
      {
        event: "evidence_resume_sweep",
        resumed: 1,
        released: 0,
        republished: 0,
        durationMs: 1,
        errorName: "Error"
      },
      {
        event: "applicant_sheet_poll",
        baseline: false,
        rebaselined: false,
        created: 0,
        backlog: 0,
        invalid: 0,
        truncated: 0,
        failures: 0,
        durationMs: 1
      },
      {
        event: "applicant_sheet_drain",
        admitted: 0,
        suppressed: 0,
        deferred: 0,
        durationMs: 1
      },
      {
        event: "evidence_cache_cleanup",
        settledRunKeysCleared: 7,
        activeRunKeysCleared: 0,
        removedCollectionStages: 0,
        removedRunCosts: 0,
        removedDiscoveryCycleCosts: 0,
        removedWebRequestTimings: 0,
        // cleanupExpired's counts and the searches recovered (#873).
        removedRateLimits: 1,
        removedNegativeCache: 2,
        removedSuppressions: 3,
        removedFingerprintRequests: 4,
        recoveredSearches: 5,
        durationMs: 1
      },
      // The superseded evidence prune, by table (#898).
      {
        event: "evidence_prune",
        prunedRuns: 1,
        prunedKills: 2,
        prunedWipes: 3,
        prunedTierBests: 4,
        prunedFirstKills: 6,
        walBytes: 5,
        stopReason: "complete",
        durationMs: 1
      },
      // How many stranded chains were recovered, not only that some were (#873).
      { event: "fingerprint_continuations_recovered", recovered: 2 },
      // Startup phases and its retries (#874).
      {
        event: "database_connect_retry",
        attempt: 1,
        delayMs: 1_000,
        errorName: "Error",
        errorCode: "57P03"
      },
      {
        event: "worker_startup",
        connectAttempts: 2,
        connectMs: 1,
        migrationMs: 2,
        queueStartMs: 3,
        backlogDrainMs: 4,
        recoveredSearches: 5
      },
      {
        event: "health_check_failed",
        phase: "ready",
        suppressed: 3,
        errorName: "Error",
        errorCode: null
      },
      { event: "worker_exit", exitCode: 1, uptimeMs: 12_345 },
      {
        event: "maintainer_alert_delivery_failed",
        alertEvent: "applicant_new_intents",
        failure: "http_status",
        status: 500
      },
      {
        event: "fingerprint_reservation_pressure",
        committedRequests: 1,
        hourlyBudget: 1,
        blockedForMs: 1
      },
      { event: "evidence_run_announcement_failed", phase: "started" },
      {
        event: "light_collection_skipped",
        reason: "all_domains_fresh_terminal"
      },
      { event: "worker_stopping", signal: "SIGTERM" },
      { event: "worker_ready", port: 8080 }
    ];

    for (const written of records) logger.info(written);

    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual(
      records.map((written) => ({
        level: 30,
        time: expect.any(Number),
        ...written
      }))
    );
  });

  it("keeps every count of the applicant link, drain and cleanup records", () => {
    // Break caught: #914 and #931 added link outcome counts without allowing
    // them, so every applicant_links record dropped all but `suppressed`. The
    // records are typed by their results, so a count added there without an
    // entry here fails the build, and one without an allowlist entry fails
    // below.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });
    const linked = {
      linked: 1,
      waiting: 2,
      suppressed: 3,
      same_character: 4,
      skipped_region: 5,
      skipped_excluded: 6,
      skipped_cross_group: 7,
      skipped_rejected: 8,
      needed_link_pairs: 9,
      expired: 10,
      failed: 11
    } satisfies Record<keyof ApplicantLinkCounts, number>;
    const drained = {
      admitted: 1,
      suppressed: 2,
      deferred: 3,
      deferredReasons: {
        identity_unavailable: 1,
        reservation_refused: 0,
        raiderio_failed: 2,
        queue_failed: 0,
        error: 0
      },
      pointsBlocked: true,
      stopReason: "points"
    } satisfies Record<
      keyof Awaited<ReturnType<typeof drainApplicantIntents>>,
      unknown
    >;
    const cleaned = { expired: 1, deleted: 2 } satisfies Record<
      keyof Awaited<ReturnType<typeof closeStaleApplicantApplications>>,
      number
    >;
    const records: Record<string, unknown>[] = [
      { event: "applicant_links", ...linked, durationMs: 1 },
      { event: "applicant_sheet_drain", ...drained, durationMs: 1 },
      { event: "applicant_applications_cleanup", ...cleaned }
    ];

    for (const written of records) logger.info(written);

    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual(
      records.map((written) => ({
        level: 30,
        time: expect.any(Number),
        ...written
      }))
    );
  });

  it("keeps the character groups maintenance and write fields", () => {
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => lines.push(line)
    });

    logger.info({
      event: "character_groups_recompute",
      groupsRecomputed: 3,
      ungroupedAssigned: 1,
      cycleCompleted: true,
      cyclesCompleted: 2,
      durationMs: 12
    });
    logger.info({ event: "character_groups_write", unknownCharacters: 1 });
    logger.info({
      event: "character_groups_write_failed",
      stage: "recompute",
      errorName: "Error"
    });
    logger.info({
      event: "character_groups_merged",
      stage: "maintenance",
      mergedGroups: 2
    });

    const parsed = lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>
    );
    // Only a lost write restarts the replay's three days, so the stage must
    // survive the allowlist.
    expect(parsed[2]).toMatchObject({
      event: "character_groups_write_failed",
      stage: "recompute",
      errorName: "Error"
    });
    expect(parsed[2]).not.toHaveProperty("droppedFields");
    expect(parsed[0]).toMatchObject({
      event: "character_groups_recompute",
      groupsRecomputed: 3,
      ungroupedAssigned: 1,
      cycleCompleted: true,
      cyclesCompleted: 2,
      durationMs: 12
    });
    expect(parsed[0]).not.toHaveProperty("droppedFields");
    expect(parsed[1]).toMatchObject({ unknownCharacters: 1 });
    expect(parsed[3]).toMatchObject({
      event: "character_groups_merged",
      stage: "maintenance",
      mergedGroups: 2
    });
    expect(parsed[3]).not.toHaveProperty("droppedFields");
  });

  it("keeps the database error records' fields (#868)", () => {
    // Break caught: applicationName or warningType missing from the
    // allowlist leaves db_pool_error unable to say which pool lost its
    // connection.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => void lines.push(line)
    });
    logger.warn({
      event: "db_pool_error",
      applicationName: "slashwho-worker",
      errorName: "Error",
      errorCode: "57P01"
    });
    logger.warn({
      event: "queue_warning",
      applicationName: "slashwho-worker-queue",
      warningType: "slow_query"
    });
    const records = lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>
    );
    expect(records[0]).toMatchObject({
      event: "db_pool_error",
      applicationName: "slashwho-worker",
      errorName: "Error",
      errorCode: "57P01"
    });
    expect(records[1]).toMatchObject({
      event: "queue_warning",
      applicationName: "slashwho-worker-queue",
      warningType: "slow_query"
    });
    for (const record of records)
      expect(record).not.toHaveProperty("droppedFields");
  });

  it("keeps every worker_process field (#877)", () => {
    // Break caught: the record spreads the sampler's fields, and the
    // measurement pattern admits none of them, so a name missing here would
    // be dropped from every record.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => void lines.push(line)
    });
    const record: Record<string, unknown> = {
      event: "worker_process",
      runId: "00000000-0000-4000-8000-000000000001",
      pendingParses: 3
    };
    PROCESS_STATS_FIELDS.forEach((field, index) => {
      record[field] = 1_000 + index;
    });

    logger.info(record);

    expect(JSON.parse(lines[0]!)).toEqual({
      level: 30,
      time: expect.any(Number),
      ...record
    });
  });

  it("keeps every upstream_failure field and failure count (#895)", () => {
    // Break caught: a field missing from the allowlist is dropped from every
    // record; `keySource` is named to stay clear of the credential denylist.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => void lines.push(line)
    });
    const failure = {
      event: "upstream_failure",
      provider: "warcraftlogs",
      keySource: "own",
      callKind: "recent_reports",
      failureKind: "graphql_error",
      status: 200,
      graphqlCode: "complexity",
      suppressed: 3,
      runId: "run-1"
    };
    const counted: Record<string, unknown> = { event: "evidence_job" };
    failureFields.forEach((field, index) => {
      counted[field] = index + 1;
    });

    logger.warn(failure);
    logger.warn(counted);

    // Whole records, so no `droppedFields` either.
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual(
      [failure, counted].map((record) => ({
        level: 40,
        time: expect.any(Number),
        ...record
      }))
    );
  });

  it("keeps every discovery_run failure-cause field (#882)", () => {
    // Break caught: a failed cycle's cause is only useful if every field of it
    // survives the allowlist; continuationDelayMs is the one new name, and the
    // measurement pattern does not admit it.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => void lines.push(line)
    });
    const record = {
      event: "discovery_run",
      runId: "00000000-0000-4000-8000-000000000001",
      outcome: "continuation_retrying",
      limitationCode: "upstream_unavailable",
      failure: "non_upstream",
      status: "none",
      errorName: "Error",
      errorCode: "57P01",
      continuationDelayMs: 120_000
    };

    logger.warn(record);

    expect(JSON.parse(lines[0]!)).toEqual({
      level: 40,
      time: expect.any(Number),
      ...record
    });
  });

  it("keeps every Raider.IO rankings failure count on evidence_job (#892)", () => {
    // The scope's totals are spread onto the record, and the measurement
    // pattern admits none of these names, so one missing from the allowlist
    // would vanish from every evidence_job without a test failing.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => void lines.push(line)
    });
    const record: Record<string, unknown> = {
      event: "evidence_job",
      runId: "00000000-0000-4000-8000-000000000001"
    };
    // Pinned by name: built from RANKINGS_FAILURE_FIELDS alone, this could
    // not fail when that list and the allowlist moved together.
    const expected = [
      "raiderIoRankingsFailures",
      "raiderIoRankingsFailureNotFound",
      "raiderIoRankingsFailureHttp4xx",
      "raiderIoRankingsFailureHttp5xx",
      "raiderIoRankingsFailureTimeout",
      "raiderIoRankingsFailureNetwork",
      "raiderIoRankingsFailureSchema",
      "raiderIoRankingsFailureThrottled",
      "raiderIoRankingsFailurePrivate",
      "raiderIoRankingsFailureThrown"
    ];
    expect([...RANKINGS_FAILURE_FIELDS].sort()).toEqual([...expected].sort());
    expected.forEach((field, index) => {
      record[field] = index;
    });

    logger.info(record);

    expect(JSON.parse(lines[0]!)).toEqual({
      level: 30,
      time: expect.any(Number),
      ...record
    });
  });

  it("keeps every discovery_run usage field (#878, #959)", () => {
    // Break caught: the record spreads the job tracker's fields, and the
    // measurement pattern admits none of them, so a name missing here would
    // be dropped from every discovery_run without a test failing.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => void lines.push(line)
    });
    const record: Record<string, unknown> = {
      event: "discovery_run",
      runId: "00000000-0000-4000-8000-000000000001",
      overlappingJobs: 2
    };
    [...WORK_USAGE_FIELDS, ...PARSER_USAGE_FIELDS].forEach((field, index) => {
      record[field] = 1_000 + index;
    });

    logger.info(record);

    expect(JSON.parse(lines[0]!)).toEqual({
      level: 30,
      time: expect.any(Number),
      ...record
    });
  });

  it("keeps the best-effort failure and deferral counts, and only those (#872)", () => {
    // The allowlist checks top-level names only, so whatever these objects
    // hold is written. Their keys are therefore pinned here as literals, and
    // the records are built by the code that builds the real ones: a key
    // added there fails this until it has been reviewed into this list.
    const lines: string[] = [];
    const logger = createWorkerLogger({
      write: (line: string) => void lines.push(line)
    });

    logger.info({ event: "evidence_job", ...noBestEffortFailures() });
    logger.info({
      event: "applicant_sheet_drain",
      deferredReasons: noDeferrals(DRAIN_DEFERRAL_REASONS)
    });
    logger.info({
      event: "applicant_sheet_poll",
      deferredReasons: noDeferrals(POLL_DEFERRAL_REASONS)
    });
    logger.info({
      event: "evidence_resume_sweep",
      republishFailed: 1,
      cancelledRunCosts: 2
    });

    const line = (record: Record<string, unknown>) => ({
      level: 30,
      time: expect.any(Number),
      ...record
    });
    expect(lines.map((entry) => JSON.parse(entry) as unknown)).toEqual([
      line({
        event: "evidence_job",
        bestEffortFailures: {
          list_phases: 0,
          phase_ledger: 0,
          wcl_identity: 0,
          wcl_character_id: 0,
          tier_reads: 0,
          empty_searches_read: 0,
          empty_searches_write: 0,
          first_kills_read: 0,
          first_kills: 0,
          blizzard_achievements: 0,
          tier_marks: 0,
          closing_allowance: 0
        },
        bestEffortFailureTotal: 0
      }),
      line({
        event: "applicant_sheet_drain",
        deferredReasons: {
          identity_unavailable: 0,
          reservation_refused: 0,
          raiderio_failed: 0,
          queue_failed: 0,
          error: 0
        }
      }),
      line({
        event: "applicant_sheet_poll",
        deferredReasons: {
          check_limit: 0,
          resolver_missing: 0,
          points_blocked: 0,
          points_low: 0,
          identity_unavailable: 0,
          error: 0
        }
      }),
      line({
        event: "evidence_resume_sweep",
        republishFailed: 1,
        cancelledRunCosts: 2
      })
    ]);
  });
});
