import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn
} from "drizzle-orm/pg-core";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull()
};

/** Shared with the operator-login canonicalizer; canonical logins are ASCII. */
export const operatorCanonicalLoginMaxLength = 64;

export const discoveryRunStatus = pgEnum("discovery_run_status", [
  "queued",
  "running",
  "retrying",
  "complete",
  "failed"
]);

export const callerClass = pgEnum("caller_class", ["anonymous", "bot"]);

export const snapshotState = pgEnum("snapshot_state", ["complete", "partial"]);

export const discoverySource = pgEnum("discovery_source", [
  "input",
  "claimed",
  "declared_main",
  "profile_guess",
  "fingerprint"
]);

export const characterEvidenceRunStatus = pgEnum(
  "character_evidence_run_status",
  ["queued", "running", "retrying", "complete", "partial", "failed"]
);

export const characterMythicKillParseState = pgEnum(
  "character_mythic_kill_parse_state",
  ["available", "not_applicable", "unavailable"]
);

/**
 * The parts of a character's Warcraft Logs evidence that settle independently.
 * Each carries its own collection version, so a parse fix re-collects parses
 * without also re-collecting kills and tier bests.
 */
export const evidenceCollectionDomain = pgEnum("evidence_collection_domain", [
  "kills",
  "parses",
  "tier_bests"
]);

export const characters = pgTable(
  "characters",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    displayName: text("display_name").notNull(),
    className: text("class_name").notNull(),
    level: integer("level").notNull(),
    raiderIoUrl: text("raider_io_url").notNull(),
    ...timestamps
  },
  (table) => [
    uniqueIndex("characters_canonical_key_idx").on(
      table.region,
      table.realmSlug,
      table.normalizedName
    )
  ]
);

export const discoveryRuns = pgTable(
  "discovery_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    rootRegion: text("root_region").notNull(),
    rootRealmSlug: text("root_realm_slug").notNull(),
    rootNormalizedName: text("root_normalized_name").notNull(),
    rootCharacterId: uuid("root_character_id").references(() => characters.id),
    queueJobId: text("queue_job_id"),
    status: discoveryRunStatus("status").default("queued").notNull(),
    callerClass: callerClass("caller_class").notNull(),
    attempt: integer("attempt").default(0).notNull(),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    snapshotId: uuid("snapshot_id").references((): AnyPgColumn => snapshots.id),
    // Guild reads the latest discovery lost to an upstream failure after its
    // one retry. Operational only; logs rotate, so the row keeps it.
    guildReadsDropped: integer("guild_reads_dropped").default(0).notNull(),
    // The web request that reserved this run (#866): its `x-request-id`, a
    // random id with no identity in it. Null outside a request.
    correlationId: uuid("correlation_id"),
    // When the run's sweep chain sealed (#884). `completed_at` is when cycle 1
    // published. Null until it seals, and on a run that sealed before this.
    sweepSealedAt: timestamp("sweep_sealed_at", { withTimezone: true }),
    // When a page following the run was first told it had finished (#886). Null
    // means no page was recorded as seeing it, never that nobody did.
    completionSeenAt: timestamp("completion_seen_at", { withTimezone: true }),
    // What started the run: a `DiscoveryStart`, never rewritten. Null when it
    // was not recorded: on older rows, and on the bot's and the applicant
    // watcher's from before 0092.
    startedFrom: text("started_from"),
    // The first visitor's page to follow a run no visitor's page had started
    // (#881), as `search` or `page`, and when it asked. Null when none did.
    joinedFrom: text("joined_from"),
    joinedAt: timestamp("joined_at", { withTimezone: true })
  },
  (table) => [
    check(
      "discovery_runs_started_from_check",
      sql`${table.startedFrom} IN ('search', 'page', 'connection', 'sweep', 'applicant_sheet', 'bot')`
    ),
    check(
      "discovery_runs_joined_check",
      sql`(${table.joinedFrom} IS NULL AND ${table.joinedAt} IS NULL) OR (${table.joinedFrom} IS NOT NULL AND ${table.joinedFrom} IN ('search', 'page') AND ${table.joinedAt} IS NOT NULL)`
    ),
    uniqueIndex("discovery_runs_one_active_root_idx")
      .on(table.rootRegion, table.rootRealmSlug, table.rootNormalizedName)
      .where(sql`${table.status} in ('queued', 'running', 'retrying')`)
  ]
);

export const snapshots = pgTable(
  "snapshots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    rootCharacterId: uuid("root_character_id")
      .notNull()
      .references(() => characters.id),
    discoveryRunId: uuid("discovery_run_id")
      .notNull()
      .references(() => discoveryRuns.id),
    state: snapshotState("state").notNull(),
    limitationCode: text("limitation_code"),
    refreshedAt: timestamp("refreshed_at", { withTimezone: true }).notNull(),
    characterCount: integer("character_count").notNull()
  },
  (table) => [
    uniqueIndex("snapshots_discovery_run_idx").on(table.discoveryRunId),
    index("snapshots_root_refreshed_idx").on(
      table.rootCharacterId,
      table.refreshedAt
    ),
    check(
      "snapshots_state_limitation_check",
      sql`(${table.state} = 'complete' AND ${table.limitationCode} IS NULL) OR (${table.state} = 'partial' AND ${table.limitationCode} IS NOT NULL)`
    )
  ]
);

export const snapshotCharacters = pgTable(
  "snapshot_characters",
  {
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => snapshots.id, { onDelete: "cascade" }),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id),
    displayOrder: integer("display_order").notNull(),
    discoverySource: discoverySource("discovery_source").notNull(),
    displayName: text("display_name").notNull(),
    className: text("class_name").notNull(),
    level: integer("level").notNull(),
    // The guild as at this snapshot. Nullable because a character can be
    // guildless, and because snapshots written before this column existed
    // carry no guild at all.
    guildName: text("guild_name"),
    guildRegion: text("guild_region"),
    guildRealmSlug: text("guild_realm_slug"),
    raiderIoUrl: text("raider_io_url").notNull()
  },
  (table) => [
    uniqueIndex("snapshot_characters_membership_idx").on(
      table.snapshotId,
      table.characterId
    ),
    index("snapshot_characters_character_idx").on(table.characterId),
    uniqueIndex("snapshot_characters_display_order_idx").on(
      table.snapshotId,
      table.displayOrder
    )
  ]
);

/** Discovery's observed links and reviewers' rejections (#738). See 0069. */
export const characterConnections = pgTable(
  "character_connections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    characterLowId: uuid("character_low_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    characterHighId: uuid("character_high_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    source: text("source"),
    observedFromCharacterId: uuid("observed_from_character_id"),
    discoveryRunId: uuid("discovery_run_id"),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    rejectionId: uuid("rejection_id"),
    rejectedFromCharacterId: uuid("rejected_from_character_id"),
    /** For `rejected`, the character the reviewer cut (#903). See 0077. */
    rejectedCharacterId: uuid("rejected_character_id")
  },
  (table) => [
    check(
      "character_connections_order_check",
      sql`${table.characterLowId} < ${table.characterHighId}`
    ),
    check(
      "character_connections_kind_check",
      sql`(${table.kind} = 'observed' AND ${table.source} IN ('claimed', 'declared_main', 'profile_guess', 'fingerprint') AND ${table.observedFromCharacterId} IN (${table.characterLowId}, ${table.characterHighId}) AND ${table.discoveryRunId} IS NOT NULL AND ${table.rejectionId} IS NULL AND ${table.rejectedFromCharacterId} IS NULL AND ${table.rejectedCharacterId} IS NULL) OR (${table.kind} = 'rejected' AND ${table.source} IS NULL AND ${table.observedFromCharacterId} IS NULL AND ${table.discoveryRunId} IS NULL AND ${table.rejectionId} IS NOT NULL AND ${table.rejectedFromCharacterId} IS NOT NULL AND ${table.rejectedCharacterId} IS NOT NULL AND ${table.rejectedCharacterId} IN (${table.characterLowId}, ${table.characterHighId}))`
    ),
    uniqueIndex("character_connections_observation_idx")
      .on(
        table.characterLowId,
        table.characterHighId,
        table.source,
        table.observedFromCharacterId
      )
      .where(sql`${table.kind} = 'observed'`),
    uniqueIndex("character_connections_rejection_idx")
      .on(table.characterLowId, table.characterHighId, table.rejectionId)
      .where(sql`${table.kind} = 'rejected'`),
    index("character_connections_high_idx").on(table.characterHighId),
    index("character_connections_observer_idx")
      .on(table.observedFromCharacterId, table.source)
      .where(sql`${table.kind} = 'observed'`),
    index("character_connections_rejected_from_idx")
      .on(table.rejectedFromCharacterId, table.rejectedCharacterId)
      .where(sql`${table.kind} = 'rejected'`)
  ]
);

/** The groups counting links form (#738). See 0069. */
export const characterGroups = pgTable("character_groups", {
  id: uuid("id").defaultRandom().primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  recomputedAt: timestamp("recomputed_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  /** When its oldest counting observed link expires (#903). See 0077. */
  linksValidUntil: timestamp("links_valid_until", { withTimezone: true })
});

/** A group's members (#738). See 0069. */
export const characterGroupMembers = pgTable(
  "character_group_members",
  {
    characterId: uuid("character_id")
      .primaryKey()
      .references(() => characters.id, { onDelete: "cascade" }),
    groupId: uuid("group_id")
      .notNull()
      .references(() => characterGroups.id, { onDelete: "cascade" })
  },
  (table) => [index("character_group_members_group_idx").on(table.groupId)]
);

/** The newest write per observer and family; only moves forward (#738). */
export const characterConnectionWrites = pgTable(
  "character_connection_writes",
  {
    observerCharacterId: uuid("observer_character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    family: text("family").notNull(),
    runId: uuid("run_id").notNull(),
    runStartedAt: timestamp("run_started_at", { withTimezone: true }).notNull()
  },
  (table) => [
    primaryKey({
      name: "character_connection_writes_pk",
      columns: [table.observerCharacterId, table.family]
    }),
    check(
      "character_connection_writes_family_check",
      sql`${table.family} in ('raiderio', 'fingerprint')`
    )
  ]
);

/** One append-only row per publication per family (#738). See 0069. */
export const characterConnectionWriteLog = pgTable(
  "character_connection_write_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runId: uuid("run_id").notNull(),
    sweepReservationId: uuid("sweep_reservation_id"),
    observerCharacterId: uuid("observer_character_id").notNull(),
    family: text("family").notNull(),
    decision: text("decision").notNull(),
    reason: text("reason").notNull(),
    runStartedAt: timestamp("run_started_at", { withTimezone: true }).notNull(),
    writtenAt: timestamp("written_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    index("character_connection_write_log_observer_idx").on(
      table.observerCharacterId,
      table.family,
      table.runStartedAt,
      table.writtenAt
    ),
    index("character_connection_write_log_run_idx").on(table.runId),
    index("character_connection_write_log_reservation_idx").on(
      table.sweepReservationId
    ),
    check(
      "character_connection_write_log_family_check",
      sql`${table.family} IN ('raiderio', 'fingerprint')`
    ),
    check(
      "character_connection_write_log_decision_check",
      sql`${table.decision} IN ('added_only', 'replaced', 'blocked')`
    ),
    check(
      "character_connection_write_log_reason_check",
      sql`${table.reason} IN ('raiderio_complete', 'raiderio_limited', 'privacy_hidden', 'capped', 'matched', 'unread', 'skipped_guild', 'live_sweep_completion', 'blocked_by_newer', 'backfill', 'rebuild')`
    )
  ]
);

/** The maintenance recompute's cursor and cycle times; one row (#738). */
export const characterGroupsMaintenance = pgTable(
  "character_groups_maintenance",
  {
    id: smallint("id").primaryKey(),
    cursorGroupId: uuid("cursor_group_id"),
    cycleStartedAt: timestamp("cycle_started_at", { withTimezone: true }),
    lastCycleStartedAt: timestamp("last_cycle_started_at", {
      withTimezone: true
    }),
    lastCycleCompletedAt: timestamp("last_cycle_completed_at", {
      withTimezone: true
    })
  },
  (table) => [
    check("character_groups_maintenance_singleton_check", sql`${table.id} = 1`),
    // A cursor only means something inside a cycle.
    check(
      "character_groups_maintenance_cursor_check",
      sql`${table.cursorGroupId} IS NULL OR ${table.cycleStartedAt} IS NOT NULL`
    )
  ]
);

/**
 * The connected side is stored as a character key rather than a row reference,
 * so a reviewer can link a character before it has been discovered. Reading a
 * connection left-joins `characters` on that key: the row appears as soon as
 * discovery creates it, and no placeholder character has to be invented.
 *
 * Self-connection is guarded in the dossier service; a CHECK constraint cannot
 * compare the root's id against the connected key across tables.
 */
export const manualDossierConnections = pgTable(
  "manual_dossier_connections",
  {
    rootCharacterId: uuid("root_character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    connectedRegion: text("connected_region").notNull(),
    connectedRealmSlug: text("connected_realm_slug").notNull(),
    connectedNormalizedName: text("connected_normalized_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    /**
     * When a reviewer hid this character from the dossier evidence. A timestamp
     * rather than a flag, so the moment the exclusion was made is recoverable.
     */
    excludedAt: timestamp("excluded_at", { withTimezone: true }),
    /** `dossier` for reviewer links, `applicant_sheet` for application links, `bot` for the bot API. */
    origin: text("origin").notNull().default("dossier"),
    /** The application that created the link; null once that row is deleted. */
    applicantApplicationId: uuid("applicant_application_id")
  },
  (table) => [
    primaryKey({
      name: "manual_dossier_connections_pkey",
      columns: [
        table.rootCharacterId,
        table.connectedRegion,
        table.connectedRealmSlug,
        table.connectedNormalizedName
      ]
    })
  ]
);

/*
 * The applicant watcher tables (applicant_source_state, _intents) are managed
 * by raw SQL migrations and are not modelled here, so the two tables below
 * declare their foreign keys in the migration only.
 */

/** One multi-character application, keyed by its root intent. */
export const applicantSourceApplications = pgTable(
  "applicant_source_applications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    source: text("source").notNull(),
    rootIntentSequence: bigint("root_intent_sequence", {
      mode: "bigint"
    }).notNull(),
    rootIdentity: text("root_identity").notNull(),
    submittedSerial: doublePrecision("submitted_serial").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    overCap: boolean("over_cap").notNull().default(false),
    linkedCount: integer("linked_count").notNull().default(0),
    suppressedCount: integer("suppressed_count").notNull().default(0),
    sameCharacterCount: integer("same_character_count").notNull().default(0),
    skippedRegionCount: integer("skipped_region_count").notNull().default(0),
    skippedExcludedCount: integer("skipped_excluded_count")
      .notNull()
      .default(0),
    skippedCrossGroupCount: integer("skipped_cross_group_count")
      .notNull()
      .default(0),
    skippedRejectedCount: integer("skipped_rejected_count")
      .notNull()
      .default(0),
    expiredCount: integer("expired_count").notNull().default(0)
  },
  (table) => [
    uniqueIndex("applicant_source_applications_root_intent_sequence_key").on(
      table.rootIntentSequence
    ),
    index("applicant_source_applications_root_idx").on(
      table.rootIdentity,
      table.submittedSerial
    ),
    index("applicant_source_applications_open_idx")
      .on(table.lastCheckedAt.asc().nullsFirst(), table.createdAt)
      .where(sql`${table.closedAt} IS NULL`)
  ]
);

/** The characters named by an application, in sheet order. */
export const applicantSourceApplicationMembers = pgTable(
  "applicant_source_application_members",
  {
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applicantSourceApplications.id, {
        onDelete: "cascade"
      }),
    ordinal: integer("ordinal").notNull(),
    identity: text("identity").notNull(),
    memberIntentSequence: bigint("member_intent_sequence", { mode: "bigint" }),
    outcome: text("outcome")
  },
  (table) => [
    primaryKey({
      name: "applicant_source_application_members_pkey",
      columns: [table.applicationId, table.ordinal]
    }),
    check(
      "applicant_source_application_members_ordinal_check",
      sql`${table.ordinal} >= 1`
    ),
    index("applicant_source_application_members_waiting_idx")
      .on(table.identity)
      .where(sql`${table.memberIntentSequence} IS NULL`)
  ]
);

/** Explicit former names owned by a connected character, never dossier rows. */
export const characterHistoricAliases = pgTable(
  "character_historic_aliases",
  {
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    primaryKey({
      name: "character_historic_aliases_pkey",
      columns: [
        table.characterId,
        table.region,
        table.realmSlug,
        table.normalizedName
      ]
    })
  ]
);

/** Dossier-local evidence exclusions for characters found in a snapshot. */
export const dossierCharacterExclusions = pgTable(
  "dossier_character_exclusions",
  {
    rootCharacterId: uuid("root_character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    primaryKey({
      name: "dossier_character_exclusions_pkey",
      columns: [
        table.rootCharacterId,
        table.region,
        table.realmSlug,
        table.normalizedName
      ]
    })
  ]
);

/** Alias edits awaiting a fresh run, including those made during an active run. */
export const characterAliasRecollections = pgTable(
  "character_alias_recollections",
  {
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    primaryKey({
      name: "character_alias_recollections_pkey",
      columns: [table.region, table.realmSlug, table.normalizedName]
    })
  ]
);

export const suppressedCharacters = pgTable(
  "suppressed_characters",
  {
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    suppressedAt: timestamp("suppressed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    reason: text("reason").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true })
  },
  (table) => [
    primaryKey({
      name: "suppressed_characters_pkey",
      columns: [table.region, table.realmSlug, table.normalizedName]
    }),
    index("suppressed_characters_expiry_idx").on(table.expiresAt)
  ]
);

/**
 * One row per searched character, holding only when it was last searched. It
 * never records the searcher, so the landing page can list it publicly.
 */
export const dossierSearches = pgTable(
  "dossier_searches",
  {
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    searchedAt: timestamp("searched_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    primaryKey({
      name: "dossier_searches_pkey",
      columns: [table.region, table.realmSlug, table.normalizedName]
    }),
    index("dossier_searches_searched_at_idx").on(table.searchedAt)
  ]
);

export const rateLimitEvents = pgTable(
  "rate_limit_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    callerBucketHash: text("caller_bucket_hash").notNull(),
    discoveryRunId: uuid("discovery_run_id").references(
      () => discoveryRuns.id,
      { onDelete: "cascade" }
    ),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
  },
  (table) => [
    index("rate_limit_events_bucket_expiry_idx").on(
      table.callerBucketHash,
      table.expiresAt
    ),
    index("rate_limit_events_expiry_idx").on(table.expiresAt),
    uniqueIndex("rate_limit_events_discovery_run_idx")
      .on(table.discoveryRunId)
      .where(sql`${table.discoveryRunId} IS NOT NULL`)
  ]
);

/**
 * An accountable human operator. Credential material is salted and derived
 * before it reaches this table; no reusable password is ever persisted.
 */
export const operators = pgTable(
  "operators",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    canonicalLogin: text("canonical_login").notNull(),
    displayLogin: text("display_login").notNull(),
    passwordHash: text("password_hash").notNull(),
    passwordSalt: text("password_salt").notNull(),
    scryptVersion: integer("scrypt_version").notNull(),
    scryptCost: integer("scrypt_cost").notNull(),
    active: boolean("active").default(true).notNull(),
    credentialVersion: integer("credential_version").default(1).notNull(),
    ...timestamps
  },
  (table) => [
    uniqueIndex("operators_canonical_login_idx").on(table.canonicalLogin),
    check(
      "operators_canonical_login_check",
      sql`char_length(${table.canonicalLogin}) BETWEEN 1 AND ${operatorCanonicalLoginMaxLength} AND ${table.canonicalLogin} ~ '^[a-z0-9_-]+$'`
    )
  ]
);

/**
 * A revocable browser-session handle. The browser secret is HMACed before
 * storage, so this table contains an opaque identifier and digest only.
 */
export const operatorSessions = pgTable(
  "operator_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    secretDigest: text("secret_digest").notNull(),
    operatorId: uuid("operator_id")
      .notNull()
      .references(() => operators.id),
    credentialVersion: integer("credential_version").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull(),
    idleExpiresAt: timestamp("idle_expires_at", {
      withTimezone: true
    }).notNull(),
    absoluteExpiresAt: timestamp("absolute_expires_at", {
      withTimezone: true
    }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true })
  },
  (table) => [
    index("operator_sessions_live_operator_idx")
      .on(table.operatorId)
      .where(sql`${table.revokedAt} IS NULL`),
    index("operator_sessions_absolute_expiry_idx").on(table.absoluteExpiresAt)
  ]
);

/**
 * A throttling admission record keyed only by an HMAC subject hash. It holds
 * neither a login nor an address, and expires once its window is over.
 */
export const operatorLoginAttempts = pgTable(
  "operator_login_attempts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    subjectHash: text("subject_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
  },
  (table) => [
    index("operator_login_attempts_subject_expiry_idx").on(
      table.subjectHash,
      table.expiresAt
    ),
    index("operator_login_attempts_expiry_idx").on(table.expiresAt)
  ]
);

/**
 * Append-only lifecycle evidence. Its nullable actor link deliberately keeps
 * unknown-login failures auditable without storing a guessed identity.
 */
export const operatorAuthEvents = pgTable(
  "operator_auth_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    operatorId: uuid("operator_id").references(() => operators.id),
    action: text("action").notNull(),
    outcome: text("outcome").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    index("operator_auth_events_operator_occurred_idx").on(
      table.operatorId,
      table.occurredAt
    ),
    check(
      "operator_auth_events_action_check",
      sql`${table.action} IN ('provision', 'rotate', 'disable', 'sign_in', 'sign_out', 'session_revoke')`
    ),
    check(
      "operator_auth_events_outcome_check",
      sql`${table.outcome} IN ('success', 'failure')`
    )
  ]
);

/** Account sign-in names are canonical ASCII lowercase mailbox addresses. */
export const accountCanonicalEmailMaxLength = 254;

export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    canonicalEmail: text("canonical_email").notNull(),
    email: text("email").notNull(),
    role: text("role").default("user").notNull(),
    active: boolean("active").default(true).notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    passwordChangeRequired: boolean("password_change_required")
      .default(false)
      .notNull(),
    passwordHash: text("password_hash").notNull(),
    passwordSalt: text("password_salt").notNull(),
    scryptVersion: integer("scrypt_version").notNull(),
    scryptCost: integer("scrypt_cost").notNull(),
    credentialVersion: integer("credential_version").default(1).notNull(),
    ...timestamps
  },
  (table) => [
    uniqueIndex("accounts_canonical_email_idx").on(table.canonicalEmail),
    index("accounts_unverified_created_idx")
      .on(table.createdAt)
      .where(sql`${table.verifiedAt} IS NULL`),
    check("accounts_role_check", sql`${table.role} IN ('user', 'admin')`),
    check(
      "accounts_canonical_email_check",
      sql`char_length(${table.canonicalEmail}) BETWEEN 3 AND ${accountCanonicalEmailMaxLength} AND ${table.canonicalEmail} ~ '^[a-z0-9!#$%&''*+/=?^_\x60{|}~-]+(?:\\.[a-z0-9!#$%&''*+/=?^_\x60{|}~-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$'`
    )
  ]
);

export const accountSessions = pgTable(
  "account_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    secretDigest: text("secret_digest").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    credentialVersion: integer("credential_version").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull(),
    idleExpiresAt: timestamp("idle_expires_at", {
      withTimezone: true
    }).notNull(),
    // NULL: no absolute lifetime; the sliding idle deadline alone applies.
    absoluteExpiresAt: timestamp("absolute_expires_at", {
      withTimezone: true
    }),
    revokedAt: timestamp("revoked_at", { withTimezone: true })
  },
  (table) => [
    index("account_sessions_live_account_idx")
      .on(table.accountId)
      .where(sql`${table.revokedAt} IS NULL`),
    index("account_sessions_absolute_expiry_idx").on(table.absoluteExpiresAt)
  ]
);

export const accountRequestAttempts = pgTable(
  "account_request_attempts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    purpose: text("purpose").notNull(),
    subjectHash: text("subject_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
  },
  (table) => [
    index("account_request_attempts_subject_expiry_idx").on(
      table.purpose,
      table.subjectHash,
      table.expiresAt
    ),
    index("account_request_attempts_expiry_idx").on(table.expiresAt)
  ]
);

export const accountMailTokens = pgTable(
  "account_mail_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    tokenDigest: text("token_digest").notNull(),
    purpose: text("purpose").notNull(),
    flowId: uuid("flow_id"),
    proposedCanonicalEmail: text("proposed_canonical_email"),
    proposedEmail: text("proposed_email"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    uniqueIndex("account_mail_tokens_digest_idx").on(table.tokenDigest),
    index("account_mail_tokens_account_purpose_idx").on(
      table.accountId,
      table.purpose,
      table.expiresAt
    ),
    index("account_mail_tokens_flow_idx").on(table.flowId),
    index("account_mail_tokens_expiry_idx").on(table.expiresAt),
    check(
      "account_mail_tokens_purpose_check",
      sql`${table.purpose} IN ('verify', 'reset', 'email_change_current', 'email_change_new')`
    )
  ]
);

export const accountMailOutbox = pgTable(
  "account_mail_outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tokenId: uuid("token_id").references(() => accountMailTokens.id, {
      onDelete: "cascade"
    }),
    encryptedMessage: text("encrypted_message").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    attempt: integer("attempt").default(0).notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    uniqueIndex("account_mail_outbox_idempotency_idx").on(table.idempotencyKey),
    index("account_mail_outbox_due_idx")
      .on(table.nextAttemptAt, table.expiresAt)
      .where(sql`${table.sentAt} IS NULL`),
    index("account_mail_outbox_expiry_idx").on(table.expiresAt)
  ]
);

export const accountApiCredentials = pgTable(
  "account_api_credentials",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    // Removal clears ciphertext but retains the row's version, so a later
    // replacement cannot match a previously queued job's key reference.
    encryptedPayload: text("encrypted_payload"),
    version: integer("version").default(1).notNull(),
    ...timestamps
  },
  (table) => [
    primaryKey({
      name: "account_api_credentials_pkey",
      columns: [table.accountId, table.provider]
    }),
    check(
      "account_api_credentials_provider_check",
      sql`${table.provider} IN ('blizzard', 'raiderio', 'warcraftlogs')`
    )
  ]
);

export const accountAuthEvents = pgTable(
  "account_auth_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    accountId: uuid("account_id").references(() => accounts.id, {
      onDelete: "set null"
    }),
    action: text("action").notNull(),
    outcome: text("outcome").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    index("account_auth_events_account_occurred_idx").on(
      table.accountId,
      table.occurredAt
    ),
    check(
      "account_auth_events_outcome_check",
      sql`${table.outcome} IN ('success', 'failure')`
    )
  ]
);

export const negativeCharacterCache = pgTable(
  "negative_character_cache",
  {
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    primaryKey({
      name: "negative_character_cache_pkey",
      columns: [table.region, table.realmSlug, table.normalizedName]
    }),
    index("negative_character_cache_expiry_idx").on(table.expiresAt)
  ]
);

export const fingerprintSweepStates = pgTable(
  "fingerprint_sweep_states",
  {
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    lastPublishedAt: timestamp("last_published_at", {
      withTimezone: true
    }),
    resumeAfter: text("resume_after"),
    resumeLimitationCode: text("resume_limitation_code"),
    resumeHistoricalGuilds: jsonb("resume_historical_guilds"),
    resumeExcludedTournamentCharacters: jsonb(
      "resume_excluded_tournament_characters"
    ),
    resumeSnapshotId: uuid("resume_snapshot_id").references(
      () => snapshots.id,
      {
        onDelete: "set null"
      }
    ),
    /**
     * Consecutive continuation cycles that re-enqueued without advancing the
     * cursor. Reset to zero whenever the cursor advances, so a chain making
     * progress is never bounded; only a stuck one is.
     */
    continuationFailures: integer("continuation_failures").notNull().default(0)
  },
  (table) => [
    primaryKey({
      name: "fingerprint_sweep_states_pkey",
      columns: [table.region, table.realmSlug, table.normalizedName]
    })
  ]
);

export const fingerprintSweepAdmissions = pgTable(
  "fingerprint_sweep_admissions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    queueOrder: bigserial("queue_order", { mode: "number" }).notNull(),
    discoveryRunId: uuid("discovery_run_id")
      .notNull()
      .references(() => discoveryRuns.id, { onDelete: "cascade" }),
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    requestCap: integer("request_cap").notNull(),
    hourlyBudget: integer("hourly_budget").notNull(),
    cadenceCutoff: timestamp("cadence_cutoff", {
      withTimezone: true
    }).notNull(),
    status: text("status").default("waiting").notNull(),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    attemptBase: integer("attempt_base"),
    dispatchKind: text("dispatch_kind"),
    executionJobId: uuid("execution_job_id"),
    executionAttempt: integer("execution_attempt").default(0).notNull(),
    executionMaxAttempts: integer("execution_max_attempts"),
    executionToken: uuid("execution_token"),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    index("fingerprint_sweep_admissions_waiting_idx").on(
      table.status,
      table.requestedAt,
      table.queueOrder
    ),
    index("fingerprint_sweep_admissions_root_idx").on(
      table.region,
      table.realmSlug,
      table.normalizedName
    ),
    index("fingerprint_sweep_admissions_dispatch_idx").on(
      table.status,
      table.dispatchedAt,
      table.requestedAt,
      table.queueOrder
    ),
    check(
      "fingerprint_sweep_admissions_attempt_base_check",
      sql`${table.attemptBase} >= 0`
    ),
    check(
      "fingerprint_sweep_admissions_dispatch_kind_check",
      sql`${table.dispatchKind} IN ('ordinary', 'continuation')`
    ),
    check(
      "fingerprint_sweep_admissions_execution_attempt_check",
      sql`${table.executionAttempt} >= 0`
    ),
    check(
      "fingerprint_sweep_admissions_execution_max_attempts_check",
      sql`${table.executionMaxAttempts} > 0`
    ),
    check(
      "fingerprint_sweep_admissions_request_cap_check",
      sql`${table.requestCap} > 0`
    ),
    check(
      "fingerprint_sweep_admissions_hourly_budget_check",
      sql`${table.hourlyBudget} > 0`
    )
  ]
);

export const fingerprintSweepReservations = pgTable(
  "fingerprint_sweep_reservations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    admissionId: uuid("admission_id")
      .notNull()
      .references(() => fingerprintSweepAdmissions.id, { onDelete: "cascade" }),
    requestCap: integer("request_cap").notNull(),
    usedCount: integer("used_count").default(0).notNull(),
    admittedAt: timestamp("admitted_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    published: boolean("published"),
    limitationCode: text("limitation_code"),
    releaseReason: text("release_reason")
  },
  (table) => [
    uniqueIndex("fingerprint_sweep_reservations_admission_idx").on(
      table.admissionId
    ),
    index("fingerprint_sweep_reservations_expiry_idx").on(table.expiresAt),
    check(
      "fingerprint_sweep_reservations_request_cap_check",
      sql`${table.requestCap} > 0`
    ),
    check(
      "fingerprint_sweep_reservations_used_count_check",
      sql`${table.usedCount} >= 0 AND ${table.usedCount} <= ${table.requestCap}`
    ),
    check(
      "fingerprint_sweep_reservations_expiry_check",
      sql`${table.expiresAt} > ${table.admittedAt}`
    ),
    check(
      "fingerprint_sweep_reservations_release_reason_check",
      sql`${table.releaseReason} IS NULL OR ${table.releaseReason} IN ('sweep_failed', 'lifetime_exceeded', 'superseded', 'no_progress', 'error', 'cancelled', 'cycle_ended', 'delivery_consumed', 'delivery_abandoned')`
    )
  ]
);

export const fingerprintSweepRequestEvents = pgTable(
  "fingerprint_sweep_request_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    reservationId: uuid("reservation_id")
      .notNull()
      .references(() => fingerprintSweepReservations.id, {
        onDelete: "cascade"
      }),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull()
  },
  (table) => [
    index("fingerprint_sweep_request_events_window_idx").on(table.requestedAt)
  ]
);

/** What each execution of a discovery run cost (#883). Null is not measured. */
export const discoveryCycleCosts = pgTable(
  "discovery_cycle_costs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    discoveryRunId: uuid("discovery_run_id")
      .notNull()
      .references(() => discoveryRuns.id, { onDelete: "cascade" }),
    // Null for an execution that ended without holding a reservation.
    reservationId: uuid("reservation_id").references(
      () => fingerprintSweepReservations.id,
      { onDelete: "cascade" }
    ),
    attempt: integer("attempt").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    continuation: boolean("continuation").notNull(),
    cycleIndex: integer("cycle_index"),
    // A `DiscoveryCycleOutcome`. The migration's CHECKs hold this and the two
    // failure columns to their closed sets.
    outcome: text("outcome").notNull(),
    failure: text("failure"),
    failureStatus: text("failure_status"),
    requestsUsed: integer("requests_used").notNull(),
    historicalGuilds: integer("historical_guilds"),
    eligibleCandidates: integer("eligible_candidates"),
    remainingCandidates: integer("remaining_candidates"),
    durationMs: integer("duration_ms").notNull(),
    queueWaitMs: integer("queue_wait_ms"),
    setupMs: integer("setup_ms"),
    sweepMs: integer("sweep_ms"),
    blizzardCalls: integer("blizzard_calls"),
    blizzardCallMs: integer("blizzard_call_ms"),
    blizzardMaxCallMs: integer("blizzard_max_call_ms"),
    blizzardLimiterWaitMs: integer("blizzard_limiter_wait_ms"),
    dbCalls: integer("db_calls"),
    dbMs: integer("db_ms"),
    // The fingerprint reads' share of the calls above, by part (#718).
    blizzardFingerprintRequests: integer("blizzard_fingerprint_requests"),
    blizzardFingerprintResponseMs: integer("blizzard_fingerprint_response_ms"),
    blizzardFingerprintBodyMs: integer("blizzard_fingerprint_body_ms"),
    blizzardFingerprintParses: integer("blizzard_fingerprint_parses"),
    blizzardFingerprintParseMs: integer("blizzard_fingerprint_parse_ms"),
    blizzardFingerprintMaxPendingParses: integer(
      "blizzard_fingerprint_max_pending_parses"
    )
  },
  (table) => [
    unique("discovery_cycle_costs_reservation_attempt_key").on(
      table.reservationId,
      table.attempt
    ),
    index("discovery_cycle_costs_run_idx").on(table.discoveryRunId),
    index("discovery_cycle_costs_recorded_idx").on(table.recordedAt)
  ]
);

export const characterEvidenceRuns = pgTable(
  "character_evidence_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    queueJobId: text("queue_job_id"),
    status: characterEvidenceRunStatus("status").default("queued").notNull(),
    evidenceVersion: integer("evidence_version").default(1).notNull(),
    attempt: integer("attempt").default(0).notNull(),
    limitationCode: text("limitation_code"),
    parseLimitationCode: text("parse_limitation_code"),
    // Every parse limitation the run raised, not only the one it is judged
    // by. A run can hit several, `parse_limitation_code` holds one, and the
    // rest used to be discarded -- which is how an unmatched ranking identity
    // hid behind `parse_request_cap` for weeks (#349). Empty, never null, for
    // a run that raised none; a pre-#349 row is null and means "not recorded",
    // which is not the same thing.
    parseLimitationCodesSeen: text("parse_limitation_codes_seen").array(),
    // A manual refresh inside the cooldown reads one page of history and
    // leaves the bookmark where it was (#526). The queue payload carries this
    // for the worker; the run carries it so a reader can tell the run will
    // not re-read what the last full run fell short on.
    lightRefresh: boolean("light_refresh").default(false).notNull(),
    omittedInvalidTimestamp: boolean("omitted_invalid_timestamp")
      .default(false)
      .notNull(),
    // Whether this run deliberately skipped the history scan and collected
    // parses only. It is a third way to be partial, alongside the two
    // limitation codes, and the completion check below reads it as one.
    killScanSkipped: boolean("kill_scan_skipped").default(false).notNull(),
    // A fourth way to be partial (#732): the run's Raider.IO logged-encounter
    // reads fell short. Null for a run whose reads did not.
    raiderIoLimitationCode: text("raiderio_limitation_code"),
    // When this run's history scan last finished cleanly. Null on a run that
    // skipped the scan or raised a scan limitation, so the newest non-null
    // value is the only thing that may license skipping the next scan.
    killScanCompletedAt: timestamp("kill_scan_completed_at", {
      withTimezone: true
    }),
    // The next page below a capped, cleanly decoded history prefix. It is
    // scoped to the published run so an abandoned attempt cannot advance it.
    killScanResumePage: integer("kill_scan_resume_page"),
    killScanResumeBoundaryReportCode: text(
      "kill_scan_resume_boundary_report_code"
    ),
    historicAliasProgress: jsonb("historic_alias_progress"),
    rankedBackfillCursor: jsonb("ranked_backfill_cursor"),
    rankedBackfillAttempted: boolean("ranked_backfill_attempted")
      .default(false)
      .notNull(),
    wclClientIdEncrypted: text("wcl_client_id_encrypted"),
    wclClientSecretEncrypted: text("wcl_client_secret_encrypted"),
    accountCredentialOwnerId: uuid("account_credential_owner_id").references(
      () => accounts.id,
      { onDelete: "set null" }
    ),
    accountCredentialVersion: integer("account_credential_version"),
    // Whether the run was reserved with a visitor's or an account's key
    // (#856). A class, never an identity, and it outlives the key: a claim
    // that finds none is costed as a fallback. Null is a run from before it.
    reservedWithVisitorKey: boolean("reserved_with_visitor_key"),
    // What the run was reserved to do. `tier_search` is a targeted collection
    // of one tier's guild attendance and ranked kills, asked for from the
    // dossier (#435, #450). It lives on the run rather than only in the queue
    // payload so a re-claimed attempt is still a tier search, and so nothing
    // that re-enqueues without a payload can turn one into a default.
    mode: text("mode").default("full").notNull(),
    // Why the run was queued: the path that reserved it (#708). Set once, at
    // reservation, and kept on the run for the same reason as `mode`. A
    // class, never an identity. `unknown` is a run from before this column.
    origin: text("origin").default("unknown").notNull(),
    // The dossier root whose discovery this run serves: the character that
    // was searched, not necessarily the one being collected. Set once, at
    // reservation, like `origin`. Null where the reserving path has no root
    // (a refresh, a rebuild, the resume sweep) and on runs from before it.
    rootRegion: text("root_region"),
    rootRealmSlug: text("root_realm_slug"),
    rootNormalizedName: text("root_normalized_name"),
    // The web request that reserved this run (#866), recorded like `origin`
    // on the run a call creates. A worker-scheduled run has none.
    correlationId: uuid("correlation_id"),
    /** The Journal raid id a `tier_search` run searches; null otherwise. */
    tierSearchRaidId: text("tier_search_raid_id"),
    // What the published snapshot vouches for. `full` is an ordinary
    // collection, whose completion, limitations, retry deadline and cutting
    // edges speak for the character. `tier` is a targeted search that added
    // to the previous snapshot without re-reading anything else (#450), so a
    // reader takes those facts from the newest `full` run instead.
    publicationScope: text("publication_scope").default("full").notNull(),
    retryAfterAt: timestamp("retry_after_at", { withTimezone: true }),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    // When the maintenance cleanup removed this superseded run's replaced
    // evidence copies (#898). Null until then. A run is looked at once: a row
    // kept because nothing newer replaced it yet stays for good.
    supersededEvidencePrunedAt: timestamp("superseded_evidence_pruned_at", {
      withTimezone: true
    })
  },
  (table) => [
    uniqueIndex("character_evidence_runs_one_active_key_idx")
      .on(table.region, table.realmSlug, table.normalizedName)
      .where(sql`${table.status} in ('queued', 'running', 'retrying')`),
    index("character_evidence_runs_completed_key_idx").on(
      table.region,
      table.realmSlug,
      table.normalizedName,
      table.completedAt
    ),
    // How recently a character's tier was searched, which is what rate
    // limits the search per tier and per character.
    index("character_evidence_runs_tier_search_idx")
      .on(
        table.region,
        table.realmSlug,
        table.normalizedName,
        table.tierSearchRaidId,
        table.createdAt
      )
      .where(sql`${table.mode} = 'tier_search'`),
    check(
      "character_evidence_runs_mode_check",
      sql`(${table.mode} = 'full' AND ${table.tierSearchRaidId} IS NULL) OR (${table.mode} = 'tier_search' AND ${table.tierSearchRaidId} IS NOT NULL)`
    ),
    check(
      "character_evidence_runs_origin_check",
      sql`${table.origin} IN ('dossier_initial', 'dossier_read', 'refresh', 'rebuild', 'historic_alias', 'tier_search', 'resume_sweep', 'applicant_sheet', 'discovery', 'fingerprint_admission', 'unknown')`
    ),
    check(
      "character_evidence_runs_root_check",
      sql`(${table.rootRegion} IS NULL AND ${table.rootRealmSlug} IS NULL AND ${table.rootNormalizedName} IS NULL) OR (${table.rootRegion} IS NOT NULL AND ${table.rootRealmSlug} IS NOT NULL AND ${table.rootNormalizedName} IS NOT NULL)`
    ),
    check(
      "character_evidence_runs_publication_scope_check",
      sql`${table.publicationScope} = 'full' OR (${table.publicationScope} = 'tier' AND ${table.mode} = 'tier_search')`
    ),
    // A partial run must name a shortfall, in one of four channels: the
    // history scan's, the parse budget's, a scan the run deliberately did
    // not perform, or its Raider.IO logged-encounter reads (#732). Requiring `limitation_code` alone was the pre-#280 shape,
    // when a parse cap could not stand on its own; requiring either code was
    // the pre-#367 shape, which rejected a parse-only resume whose work fitted
    // inside its budget.
    check(
      "character_evidence_runs_completion_limitations_check",
      sql`(${table.status} = 'complete' AND ${table.limitationCode} IS NULL) OR (${table.status} = 'partial' AND (${table.limitationCode} IS NOT NULL OR ${table.parseLimitationCode} IS NOT NULL OR ${table.killScanSkipped} OR ${table.raiderIoLimitationCode} IS NOT NULL)) OR ${table.status} NOT IN ('complete', 'partial')`
    )
  ]
);

export const characterEvidenceRunPhases = pgTable(
  "character_evidence_run_phases",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => characterEvidenceRuns.id, { onDelete: "cascade" }),
    phaseId: text("phase_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    state: text("state").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    limitationCode: text("limitation_code")
  },
  (table) => [
    primaryKey({
      name: "character_evidence_run_phases_pk",
      columns: [table.runId, table.phaseId]
    }),
    check(
      "character_evidence_run_phases_state_check",
      sql`${table.state} in ('pending', 'active', 'completed', 'skipped', 'limited', 'failed', 'cancelled')`
    ),
    uniqueIndex("character_evidence_run_phases_order_idx").on(
      table.runId,
      table.ordinal
    )
  ]
);

/** Normalized Blizzard achievements collected as part of one evidence run. */
export const characterEvidenceCuttingEdges = pgTable(
  "character_evidence_cutting_edges",
  {
    evidenceRunId: uuid("evidence_run_id")
      .notNull()
      .references(() => characterEvidenceRuns.id, { onDelete: "cascade" }),
    achievementId: text("achievement_id").notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }).notNull()
  },
  (table) => [
    primaryKey({
      name: "character_evidence_cutting_edges_pk",
      columns: [table.evidenceRunId, table.achievementId]
    })
  ]
);

/**
 * One run's collected evidence, staged between a finished Warcraft Logs scan
 * and a successful publication.
 *
 * A retry that already holds a stage republishes it instead of re-collecting,
 * which is what stops a transient publication failure from costing a second
 * full collection (#292). It is deleted in the same transaction as the
 * publication it feeds, so a row here always means work that has been paid for
 * upstream and not yet stored.
 */
export const characterEvidenceCollections = pgTable(
  "character_evidence_collections",
  {
    runId: uuid("run_id")
      .primaryKey()
      .references(() => characterEvidenceRuns.id, { onDelete: "cascade" }),
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  }
);

/**
 * What one attempt of an evidence run spent, and the configuration it spent it
 * under.
 *
 * This exists because the only record of a run's cost was a line in the
 * worker's deployment logs, which `railway logs` serves for the current
 * deployment alone (#342). `EVIDENCE_POINTS_RESERVE`, `EVIDENCE_REQUEST_CAP`
 * and `EVIDENCE_PARSE_REQUEST_CAP` all carve up the same hourly allowance and
 * all depend on measured run cost, so a measurement nobody can query is a
 * measurement nobody redoes.
 *
 * One row per *attempt*, not per run: a retry pays for its own collection, and
 * collapsing the two would hide exactly the spend the retry ceiling is set
 * from.
 *
 * Reachable from the run only by id -- no region, realm or name -- so it adds
 * no identifying surface the run record does not already hold.
 */
export const characterEvidenceRunCosts = pgTable(
  "character_evidence_run_costs",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => characterEvidenceRuns.id, { onDelete: "cascade" }),
    attempt: integer("attempt").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    /**
     * How the attempt ended, as the `evidence_job` record names it. `running`
     * is an attempt that has not recorded its end; the five-minute sweep makes
     * it `cancelled` once nothing can be working on it (#890).
     */
    outcome: text("outcome").notNull(),
    /**
     * Whose allowance was spent, as a class rather than an identity: the scan
     * share `evidenceRunBudget` grants branches on exactly this, and anything
     * narrower would put a visitor identifier in this table.
     * `service_fallback` spent the service's allowance on a run reserved with
     * a visitor's key that was gone or unusable at claim (#856).
     */
    credentials: text("credentials").notNull(),
    /**
     * Why the run fell short, in either channel. `outcome` says a run was
     * limited; these say which limitation, which is what separates the cost of
     * a run that hit drift from the cost of a clean one without correlating
     * against the logs by hand.
     */
    limitationCode: text("limitation_code"),
    parseLimitationCode: text("parse_limitation_code"),
    /**
     * Why the Raider.IO logged-encounter phase fell short, which alone can
     * make a run partial, and the Warcraft Logs query behind a schema drift
     * (#891). Null on a row recorded before the columns, where it means not
     * recorded, never that nothing fell short.
     */
    raiderIoLimitationCode: text("raiderio_limitation_code"),
    limitationQuery: text("limitation_query"),
    /**
     * The three spend readings. Null is `unavailable` -- the allowance could
     * not be read -- and never zero, which is a legitimate reading of a run
     * that spent nothing.
     *
     * Storing all three looks redundant, and is not: `points_spent` is a
     * delta between two readings of the same counter, so two independent
     * checks fall out of keeping the endpoints. See
     * `docs/operations/evidence-run-cost.md` before dropping a column.
     */
    pointsSpent: doublePrecision("points_spent"),
    pointsLimitPerHour: integer("points_limit_per_hour"),
    pointsRemainingBefore: doublePrecision("points_remaining_before"),
    pointsRemainingAfter: doublePrecision("points_remaining_after"),
    /**
     * The opening reading's `pointsResetIn`: seconds until the hourly window
     * reset. `points_spent` is null on an attempt whose elapsed time reached
     * it, because a delta across the reset is negative or understated and the
     * two readings cannot tell which (#888). Null when the allowance could not
     * be read, and on every row recorded before #888.
     */
    pointsResetInSecondsBefore: integer("points_reset_in_seconds_before"),
    /**
     * The caps the run was actually given, not the ones configured: #320 made
     * the effective scan cap a function of the reported allowance, and a
     * record naming the configured value describes a budget the run may never
     * have been allowed to reach.
     */
    requestCapUsed: integer("request_cap_used").notNull(),
    parseRequestCapUsed: integer("parse_request_cap_used").notNull(),
    /**
     * The per-class upstream request counts already on the log line. Null only
     * on a `running` or `cancelled` row, whose counts are unknown, not zero.
     */
    historyScanRequests: integer("history_scan_requests").default(0),
    /**
     * `ReportActors`, at most one per history page, loading the actors of the
     * page's reports that hold a Mythic encounter fight (#712). Part of the
     * page read, so it spends none of the scan cap and is not counted in
     * `history_scan_requests`. Rows from before #712 read zero: their pages
     * carried actors themselves.
     */
    historyActorRequests: integer("history_actor_requests").default(0),
    zoneRankingsRequests: integer("zone_rankings_requests").default(0),
    fightParsesRequests: integer("fight_parses_requests").default(0),
    rankingIdentitiesRequests: integer("ranking_identities_requests").default(
      0
    ),
    /**
     * Attendance recovery, counted apart from `history_scan_requests`, which
     * before this column counted it too: the three share one scan cap, and a
     * row from before the split reads zero here with its recovery inside the
     * history count.
     */
    guildAttendanceRequests: integer("guild_attendance_requests").default(0),
    /**
     * `GuildReports`, one per page of a guild's reports from the night of a
     * kill attendance recovery searches for (#712). Recovery walked attendance
     * before this column, so its older rows count recovery in
     * `guild_attendance_requests` and read zero here. Tier searches still walk
     * attendance.
     */
    guildReportRequests: integer("guild_report_requests").default(0),
    reportHydrationRequests: integer("report_hydration_requests").default(0),
    /**
     * What recovery was asked to do and what it yielded. Null means the step
     * did not run -- Raider.IO not asked, or no attendance searched -- and is
     * never a zero, which is a step that ran and found nothing.
     */
    raiderIoHistoricOutcome: text("raiderio_historic_outcome"),
    raiderIoHistoricMs: integer("raiderio_historic_ms"),
    verifiedKillsSearched: integer("verified_kills_searched"),
    /**
     * Kills Raider.IO verified that were not searched for because an earlier
     * run searched their night to the end and found nothing (#434). Null when
     * Raider.IO was not asked.
     */
    verifiedKillsSkippedEmpty: integer("verified_kills_skipped_empty"),
    attendanceRecoveredKills: integer("attendance_recovered_kills"),
    /** The run's mode, so a tier search's cost can be read apart (#435). */
    mode: text("mode").default("full").notNull(),
    /** The run's origin, so spend can be read by what asked for it (#708). */
    origin: text("origin").default("unknown").notNull(),
    /**
     * Physical requests to the other two upstreams: Raider.IO `raid-progress`
     * (one per tier), Raider.IO boss rankings (two per guild query) and the
     * Blizzard achievements profile. Counted so what retaining them would save
     * can be measured before it is built (#298).
     *
     * Null on a row recorded before they were counted, which is not a zero:
     * those runs did ask both providers, and nothing counted what it cost.
     *
     * `raiderio_historic_requests` also counts the one character profile read
     * the logged-encounter phase may make to learn the character's Raider.IO
     * id (#732).
     */
    raiderIoHistoricRequests: integer("raiderio_historic_requests"),
    raiderIoRankingsRequests: integer("raiderio_rankings_requests"),
    /**
     * Why the attempt's Raider.IO rankings lookups failed (#892): the total
     * and one count per closed class, which partition it. Null on a row
     * recorded before #892, never a zero: those failures were not counted.
     */
    raiderIoRankingsFailures: integer("raiderio_rankings_failures"),
    raiderIoRankingsFailureNotFound: integer(
      "raiderio_rankings_failure_not_found"
    ),
    raiderIoRankingsFailureHttp4xx: integer(
      "raiderio_rankings_failure_http_4xx"
    ),
    raiderIoRankingsFailureHttp5xx: integer(
      "raiderio_rankings_failure_http_5xx"
    ),
    raiderIoRankingsFailureTimeout: integer(
      "raiderio_rankings_failure_timeout"
    ),
    raiderIoRankingsFailureNetwork: integer(
      "raiderio_rankings_failure_network"
    ),
    raiderIoRankingsFailureSchema: integer("raiderio_rankings_failure_schema"),
    raiderIoRankingsFailureThrottled: integer(
      "raiderio_rankings_failure_throttled"
    ),
    raiderIoRankingsFailurePrivate: integer(
      "raiderio_rankings_failure_private"
    ),
    raiderIoRankingsFailureThrown: integer("raiderio_rankings_failure_thrown"),
    /** Raider.IO logged-encounter reads (#732). Zero on a run that read none. */
    raiderIoLoggedEncounterRequests: integer(
      "raiderio_logged_encounter_requests"
    ).default(0),
    blizzardAchievementsRequests: integer("blizzard_achievements_requests"),
    /** `CharacterGuilds`, which only a tier search reads. */
    characterGuildsRequests: integer("character_guilds_requests").default(0),
    /**
     * What a tier search was asked for and what it yielded. Null on a run that
     * searched no tier, and never a zero for one: a search not made is not a
     * search that found nothing. Its requests are also counted in the
     * per-class columns above.
     */
    tierSearchRaidId: text("tier_search_raid_id"),
    tierSearchOutcome: text("tier_search_outcome"),
    tierSearchRequests: integer("tier_search_requests"),
    tierSearchGuilds: integer("tier_search_guilds"),
    tierSearchReportsHydrated: integer("tier_search_reports_hydrated"),
    tierSearchRecoveredKills: integer("tier_search_recovered_kills"),
    tierSearchRecoveredWipes: integer("tier_search_recovered_wipes"),
    /**
     * Where the attempt's time went, as the `evidence_job` line reports it
     * (#502). Each is null when it was not measured, which is not a zero:
     * `queue_wait_ms` on a job enqueued without a timestamp, a Warcraft Logs
     * bucket on an attempt that never called it, every column on a row
     * recorded before these existed.
     */
    durationMs: integer("duration_ms"),
    /**
     * Total since the job was first queued. A retry's includes every earlier
     * attempt and the delays between them, so it is not contention.
     */
    queueWaitMs: integer("queue_wait_ms"),
    /**
     * How long this attempt was ready to run before a worker claimed it, with
     * no planned delay in it (#889). Null when not measured, as on every row
     * recorded before the column.
     */
    slotWaitMs: integer("slot_wait_ms"),
    warcraftLogsMs: integer("warcraft_logs_ms"),
    warcraftLogsHistoricAliasMs: integer("warcraft_logs_historic_alias_ms"),
    dbMs: integer("db_ms"),
    /** The repository call that took longest, a static label from source. */
    dbMaxCallName: text("db_max_call_name"),
    /**
     * The rest of the line's timings (#887), null on every earlier row. The
     * per-kind times add concurrent requests together, so they can exceed
     * `warcraft_logs_ms`, and `publish_ms` is inside `db_ms`.
     */
    warcraftLogsHistoryScanMs: integer("warcraft_logs_history_scan_ms"),
    warcraftLogsHistoryActorsMs: integer("warcraft_logs_history_actors_ms"),
    warcraftLogsCharacterGuildsMs: integer("warcraft_logs_character_guilds_ms"),
    warcraftLogsGuildAttendanceMs: integer("warcraft_logs_guild_attendance_ms"),
    warcraftLogsGuildReportsMs: integer("warcraft_logs_guild_reports_ms"),
    warcraftLogsReportHydrationMs: integer("warcraft_logs_report_hydration_ms"),
    warcraftLogsZoneRankingsMs: integer("warcraft_logs_zone_rankings_ms"),
    warcraftLogsFightParsesMs: integer("warcraft_logs_fight_parses_ms"),
    warcraftLogsRankingIdentitiesMs: integer(
      "warcraft_logs_ranking_identities_ms"
    ),
    warcraftLogsAllowanceMs: integer("warcraft_logs_allowance_ms"),
    raiderIoRankingsMs: integer("raiderio_rankings_ms"),
    raiderIoLoggedEncountersMs: integer("raiderio_logged_encounters_ms"),
    blizzardMs: integer("blizzard_ms"),
    publishMs: integer("publish_ms"),
    dbMaxCallMs: integer("db_max_call_ms")
  },
  (table) => [
    primaryKey({
      name: "character_evidence_run_costs_pk",
      columns: [table.runId, table.attempt]
    }),
    // Both the retention sweep's cutoff and the window every question of this
    // table opens with.
    index("character_evidence_run_costs_recorded_idx").on(table.recordedAt),
    check(
      "character_evidence_run_costs_credentials_check",
      sql`${table.credentials} in ('own', 'visitor', 'service_fallback')`
    ),
    check(
      "character_evidence_run_costs_raiderio_limitation_check",
      sql`${table.raiderIoLimitationCode} IN ('not_found', 'private', 'rate_limited', 'request_cap', 'unavailable', 'schema_drift')`
    ),
    check(
      "character_evidence_run_costs_limitation_query_check",
      sql`${table.limitationQuery} IN ('history_scan', 'history_actors', 'character_guilds', 'guild_attendance', 'guild_reports', 'report_hydration', 'zone_rankings', 'fight_parses', 'ranking_identities')`
    ),
    check(
      "character_evidence_run_costs_requests_check",
      sql`${table.outcome} IN ('running', 'cancelled') OR num_nulls(${table.historyScanRequests}, ${table.historyActorRequests}, ${table.zoneRankingsRequests}, ${table.fightParsesRequests}, ${table.rankingIdentitiesRequests}, ${table.guildAttendanceRequests}, ${table.guildReportRequests}, ${table.reportHydrationRequests}, ${table.raiderIoLoggedEncounterRequests}, ${table.characterGuildsRequests}) = 0`
    )
  ]
);

export const characterMythicKills = pgTable(
  "character_mythic_kills",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    evidenceRunId: uuid("evidence_run_id")
      .notNull()
      .references(() => characterEvidenceRuns.id, { onDelete: "cascade" }),
    sourceFightKey: text("source_fight_key").notNull(),
    raidId: text("raid_id").notNull(),
    raidName: text("raid_name").notNull(),
    bossId: text("boss_id").notNull(),
    bossName: text("boss_name").notNull(),
    journalBossId: text("journal_boss_id"),
    bossOrder: integer("boss_order").notNull(),
    killedAt: timestamp("killed_at", { withTimezone: true }).notNull(),
    reportUrl: text("report_url").notNull(),
    fightUrl: text("fight_url").notNull(),
    guildName: text("guild_name"),
    guildRegion: text("guild_region"),
    guildRealm: text("guild_realm"),
    uploader: text("uploader"),
    historicWorldRank: integer("historic_world_rank"),
    historicRankCheckedAt: timestamp("historic_rank_checked_at", {
      withTimezone: true
    }),
    specName: text("spec_name"),
    specIconUrl: text("spec_icon_url"),
    damageParseState:
      characterMythicKillParseState("damage_parse_state").notNull(),
    damagePercentile: doublePrecision("damage_percentile"),
    healingParseState: characterMythicKillParseState(
      "healing_parse_state"
    ).notNull(),
    healingPercentile: doublePrecision("healing_percentile"),
    bossDamageParseState: characterMythicKillParseState(
      "boss_damage_parse_state"
    ).notNull(),
    bossDamagePercentile: doublePrecision("boss_damage_percentile"),
    /**
     * When this fight's parses were actually read. A percentile is a value
     * against a ranking pool with no record of when it was observed, so drift
     * is unmeasurable from what we store. This column makes it measurable from
     * our own data at no upstream cost, and is what should eventually replace
     * the guessed `EVIDENCE_KILL_SETTLE_DAYS`. Carried forward unchanged when
     * a later run skips a fight it has already hydrated.
     */
    collectedAt: timestamp("collected_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    /**
     * When this fight's rankings were last asked about and answered, whatever
     * the answer was. NULL means never asked.
     *
     * Deliberately not implied by the parse states. Roughly half of hydrated
     * fights come back with no ranking at all, and stored as three
     * `unavailable` metrics they are indistinguishable from a fight nothing
     * has ever requested -- so collection re-requested them every run, and
     * since #350 raised a retryable limitation each time, never settled
     * (#297). Carried forward unchanged when a later run skips the fight.
     */
    parsesReadAt: timestamp("parses_read_at", { withTimezone: true })
  },
  (table) => [
    uniqueIndex("character_mythic_kills_source_fight_idx").on(
      table.evidenceRunId,
      table.sourceFightKey
    ),
    check(
      "character_mythic_kills_guild_identity_check",
      sql`(${table.guildName} IS NULL AND ${table.guildRealm} IS NULL) OR (${table.guildName} IS NOT NULL AND ${table.guildRealm} IS NOT NULL)`
    ),
    check(
      "character_mythic_kills_historic_world_rank_check",
      sql`${table.historicWorldRank} IS NULL OR ${table.historicWorldRank} > 0`
    ),
    check(
      "character_mythic_kills_damage_parse_check",
      sql`(${table.damageParseState} = 'available' AND ${table.damagePercentile} IS NOT NULL AND ${table.damagePercentile} >= 0 AND ${table.damagePercentile} <= 100) OR (${table.damageParseState} IN ('not_applicable', 'unavailable') AND ${table.damagePercentile} IS NULL)`
    ),
    check(
      "character_mythic_kills_healing_parse_check",
      sql`(${table.healingParseState} = 'available' AND ${table.healingPercentile} IS NOT NULL AND ${table.healingPercentile} >= 0 AND ${table.healingPercentile} <= 100) OR (${table.healingParseState} IN ('not_applicable', 'unavailable') AND ${table.healingPercentile} IS NULL)`
    ),
    check(
      "character_mythic_kills_boss_damage_parse_check",
      sql`(${table.bossDamageParseState} = 'available' AND ${table.bossDamagePercentile} IS NOT NULL AND ${table.bossDamagePercentile} >= 0 AND ${table.bossDamagePercentile} <= 100) OR (${table.bossDamageParseState} IN ('not_applicable', 'unavailable') AND ${table.bossDamagePercentile} IS NULL)`
    )
  ]
);

/**
 * One encounter's best Mythic parse for a character, read from a whole zone in
 * a single upstream request. It is deliberately not tied to a fight: it is the
 * character's best anywhere, which is what the dossier's best-parse row claims,
 * and never a statement about any particular kill.
 */
export const characterTierBestParses = pgTable(
  "character_tier_best_parses",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    evidenceRunId: uuid("evidence_run_id")
      .notNull()
      .references(() => characterEvidenceRuns.id, { onDelete: "cascade" }),
    raidId: text("raid_id").notNull(),
    raidName: text("raid_name").notNull(),
    bossId: text("boss_id").notNull(),
    bossName: text("boss_name").notNull(),
    rankingsUrl: text("rankings_url").notNull(),
    specName: text("spec_name"),
    specIconUrl: text("spec_icon_url"),
    damageParseState:
      characterMythicKillParseState("damage_parse_state").notNull(),
    damagePercentile: doublePrecision("damage_percentile"),
    healingParseState: characterMythicKillParseState(
      "healing_parse_state"
    ).notNull(),
    healingPercentile: doublePrecision("healing_percentile"),
    bossDamageParseState: characterMythicKillParseState(
      "boss_damage_parse_state"
    ).notNull(),
    bossDamagePercentile: doublePrecision("boss_damage_percentile"),
    /**
     * When this zone's rankings were actually read, which `publish` preserves
     * as it carries a row onto a later run. The run's own `completed_at` would
     * say every carried zone was just collected, so a zone a run never reached
     * would look current and never be read again.
     */
    collectedAt: timestamp("collected_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    uniqueIndex("character_tier_best_parses_encounter_idx").on(
      table.evidenceRunId,
      table.raidId,
      table.bossId
    ),
    check(
      "character_tier_best_parses_damage_parse_check",
      sql`(${table.damageParseState} = 'available' AND ${table.damagePercentile} IS NOT NULL AND ${table.damagePercentile} >= 0 AND ${table.damagePercentile} <= 100) OR (${table.damageParseState} IN ('not_applicable', 'unavailable') AND ${table.damagePercentile} IS NULL)`
    ),
    check(
      "character_tier_best_parses_healing_parse_check",
      sql`(${table.healingParseState} = 'available' AND ${table.healingPercentile} IS NOT NULL AND ${table.healingPercentile} >= 0 AND ${table.healingPercentile} <= 100) OR (${table.healingParseState} IN ('not_applicable', 'unavailable') AND ${table.healingPercentile} IS NULL)`
    ),
    check(
      "character_tier_best_parses_boss_damage_parse_check",
      sql`(${table.bossDamageParseState} = 'available' AND ${table.bossDamagePercentile} IS NOT NULL AND ${table.bossDamagePercentile} >= 0 AND ${table.bossDamagePercentile} <= 100) OR (${table.bossDamageParseState} IN ('not_applicable', 'unavailable') AND ${table.bossDamagePercentile} IS NULL)`
    )
  ]
);

export const characterMythicWipes = pgTable(
  "character_mythic_wipes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    evidenceRunId: uuid("evidence_run_id")
      .notNull()
      .references(() => characterEvidenceRuns.id, { onDelete: "cascade" }),
    raidId: text("raid_id").notNull(),
    raidName: text("raid_name").notNull(),
    bossId: text("boss_id").notNull(),
    bossName: text("boss_name").notNull(),
    journalBossId: text("journal_boss_id"),
    bossOrder: integer("boss_order").notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
    reportUrl: text("report_url").notNull(),
    fightUrl: text("fight_url").notNull(),
    guildName: text("guild_name"),
    guildRealm: text("guild_realm"),
    uploader: text("uploader")
  },
  (table) => [
    uniqueIndex("character_mythic_wipes_run_fight_idx").on(
      table.evidenceRunId,
      table.fightUrl
    ),
    check(
      "character_mythic_wipes_guild_identity_check",
      sql`(${table.guildName} IS NULL AND ${table.guildRealm} IS NULL) OR (${table.guildName} IS NOT NULL AND ${table.guildRealm} IS NOT NULL)`
    )
  ]
);

/**
 * Raider.IO's answer about one logged encounter (#732): a read kill, or a
 * permanent refusal with only its code. Shared across characters and runs; a
 * reader reaches it only through a published run's
 * `character_raiderio_first_kills`.
 */
export const raiderIoLoggedEncounters = pgTable(
  "raiderio_logged_encounters",
  {
    loggedEncounterId: bigint("logged_encounter_id", { mode: "number" })
      .primaryKey()
      .notNull(),
    unavailableCode: text("unavailable_code"),
    raidSlug: text("raid_slug"),
    bossSlug: text("boss_slug"),
    pulledAt: timestamp("pulled_at", { withTimezone: true }),
    defeatedAt: timestamp("defeated_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
    guildName: text("guild_name"),
    guildRealm: text("guild_realm"),
    guildRegion: text("guild_region"),
    itemLevelAverage: doublePrecision("item_level_average"),
    itemLevelMin: doublePrecision("item_level_min"),
    itemLevelMax: doublePrecision("item_level_max"),
    deathCount: integer("death_count"),
    vantusCount: integer("vantus_count"),
    rosterState: text("roster_state"),
    shareRaidUntil: timestamp("share_raid_until", { withTimezone: true }),
    readAt: timestamp("read_at", { withTimezone: true }).notNull()
  },
  (table) => [
    check(
      "raiderio_logged_encounters_answer_check",
      sql`(${table.unavailableCode} IS NULL AND ${table.raidSlug} IS NOT NULL AND ${table.bossSlug} IS NOT NULL AND ${table.pulledAt} IS NOT NULL AND ${table.defeatedAt} IS NOT NULL AND ${table.durationMs} IS NOT NULL AND ${table.itemLevelAverage} IS NOT NULL AND ${table.itemLevelMin} IS NOT NULL AND ${table.itemLevelMax} IS NOT NULL AND ${table.deathCount} IS NOT NULL AND ${table.rosterState} IS NOT NULL) OR (${table.unavailableCode} IN ('not_found', 'private', 'schema_drift') AND ${table.raidSlug} IS NULL AND ${table.bossSlug} IS NULL AND ${table.pulledAt} IS NULL AND ${table.defeatedAt} IS NULL AND ${table.durationMs} IS NULL AND ${table.guildName} IS NULL AND ${table.itemLevelAverage} IS NULL AND ${table.itemLevelMin} IS NULL AND ${table.itemLevelMax} IS NULL AND ${table.deathCount} IS NULL AND ${table.vantusCount} IS NULL AND ${table.rosterState} IS NULL AND ${table.shareRaidUntil} IS NULL)`
    ),
    check(
      "raiderio_logged_encounters_roster_state_check",
      sql`${table.rosterState} IS NULL OR ${table.rosterState} IN ('available', 'private')`
    ),
    check(
      "raiderio_logged_encounters_guild_identity_check",
      sql`(${table.guildName} IS NULL AND ${table.guildRealm} IS NULL AND ${table.guildRegion} IS NULL) OR (${table.guildName} IS NOT NULL AND ${table.guildRealm} IS NOT NULL AND ${table.guildRegion} IS NOT NULL)`
    ),
    check(
      "raiderio_logged_encounters_counts_check",
      sql`${table.durationMs} >= 0 AND ${table.deathCount} >= 0 AND ${table.vantusCount} >= 0`
    )
  ]
);

export const raiderIoLoggedEncounterMembers = pgTable(
  "raiderio_logged_encounter_members",
  {
    loggedEncounterId: bigint("logged_encounter_id", { mode: "number" })
      .notNull()
      .references(() => raiderIoLoggedEncounters.loggedEncounterId, {
        onDelete: "cascade"
      }),
    raiderIoCharacterId: bigint("raiderio_character_id", {
      mode: "number"
    }).notNull(),
    name: text("name").notNull(),
    // Keyed as `suppressed_characters` is, so a removed raider is left off.
    normalizedName: text("normalized_name").notNull(),
    realm: text("realm").notNull(),
    region: text("region").notNull(),
    className: text("class_name").notNull(),
    specName: text("spec_name").notNull(),
    role: text("role").notNull(),
    itemLevel: doublePrecision("item_level")
  },
  (table) => [
    primaryKey({
      name: "raiderio_logged_encounter_members_pk",
      columns: [table.loggedEncounterId, table.raiderIoCharacterId]
    }),
    check(
      "raiderio_logged_encounter_members_role_check",
      sql`${table.role} IN ('tank', 'healer', 'dps')`
    )
  ]
);

/** One run's Raider.IO first kills, part of its snapshot (#732). */
export const characterRaiderIoFirstKills = pgTable(
  "character_raiderio_first_kills",
  {
    evidenceRunId: uuid("evidence_run_id")
      .notNull()
      .references(() => characterEvidenceRuns.id, { onDelete: "cascade" }),
    raidSlug: text("raid_slug").notNull(),
    bossSlug: text("boss_slug").notNull(),
    killedAt: timestamp("killed_at", { withTimezone: true }).notNull(),
    guildName: text("guild_name"),
    guildRealm: text("guild_realm"),
    guildRegion: text("guild_region"),
    loggedEncounterId: bigint("logged_encounter_id", { mode: "number" }),
    encounterState: text("encounter_state").notNull(),
    encounterLimitationCode: text("encounter_limitation_code"),
    historicWorldRank: integer("historic_world_rank"),
    historicRankCheckedAt: timestamp("historic_rank_checked_at", {
      withTimezone: true
    }),
    presenceChecked: boolean("presence_checked").default(false).notNull()
  },
  (table) => [
    primaryKey({
      name: "character_raiderio_first_kills_pk",
      columns: [table.evidenceRunId, table.raidSlug, table.bossSlug]
    }),
    check(
      "character_raiderio_first_kills_encounter_state_check",
      sql`(${table.encounterState} = 'read' AND ${table.loggedEncounterId} IS NOT NULL AND ${table.encounterLimitationCode} IS NULL) OR (${table.encounterState} = 'unavailable' AND ((${table.loggedEncounterId} IS NULL AND ${table.encounterLimitationCode} IS NULL) OR (${table.loggedEncounterId} IS NOT NULL AND ${table.encounterLimitationCode} IS NOT NULL)))`
    ),
    check(
      "character_raiderio_first_kills_guild_identity_check",
      sql`(${table.guildName} IS NULL AND ${table.guildRealm} IS NULL AND ${table.guildRegion} IS NULL) OR (${table.guildName} IS NOT NULL AND ${table.guildRealm} IS NOT NULL AND ${table.guildRegion} IS NOT NULL)`
    ),
    check(
      "character_raiderio_first_kills_historic_world_rank_check",
      sql`${table.historicWorldRank} IS NULL OR ${table.historicWorldRank} > 0`
    )
  ]
);

/**
 * The raid tiers one character's evidence is stored for indefinitely: read
 * once, then never re-queried.
 *
 * Keyed by character rather than by evidence run, so a mark never depends on
 * any one run surviving. (Maintenance deleted terminal runs after 30 days
 * until #104; runs are now kept, but the mark still must not lean on them.)
 *
 * `collectionVersion` is the automatic half of the correction path. Bumping one
 * domain's version drops that domain's marks out of every read, so its tiers
 * re-collect once and settle again while the other domains stay terminal.
 * `character_evidence_runs.evidence_version` cannot serve this: it invalidates
 * everything at once, which is affordable while nothing is terminal and ruinous
 * when the point is to stop re-querying.
 */
export const characterTerminalTiers = pgTable(
  "character_terminal_tiers",
  {
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    /** The Warcraft Logs zone id, matching `character_mythic_kills.raid_id`. */
    raidId: text("raid_id").notNull(),
    domain: evidenceCollectionDomain("domain").notNull(),
    collectionVersion: integer("collection_version").notNull(),
    markedAt: timestamp("marked_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    primaryKey({
      name: "character_terminal_tiers_pkey",
      columns: [
        table.region,
        table.realmSlug,
        table.normalizedName,
        table.raidId,
        table.domain
      ]
    })
  ]
);

/**
 * Raider.IO tiers each character has read after they settled. A tier whose
 * raids all closed before the kill-scan floor is asked again only once its
 * mark falls below the current version or expires.
 */
export const characterRaiderIoTierReads = pgTable(
  "character_raiderio_tier_reads",
  {
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    tierOrdinal: integer("tier_ordinal").notNull(),
    collectionVersion: integer("collection_version").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).notNull()
  },
  (table) => [
    primaryKey({
      name: "character_raiderio_tier_reads_pkey",
      columns: [
        table.region,
        table.realmSlug,
        table.normalizedName,
        table.tierOrdinal
      ]
    })
  ]
);

/**
 * Raider.IO-verified kills whose night was searched to the end in the named
 * guild's attendance and held nothing (#434).
 *
 * A kill whose first defeat was never logged can never be held, so without
 * this every full run walked that guild's attendance back to its night again:
 * characters with no stored Warcraft Logs evidence at all never get a scan
 * floor, and a current tier never settles. A row lets the run skip the search
 * until it goes stale, because logs and attendance can still be uploaded late.
 *
 * Keyed by character, like `character_terminal_tiers`, so it outlives run
 * cleanup; `collectionVersion` drops rows out of every read when the kill
 * collection changes, as it does for terminal marks. It holds a guild the
 * character was in and a kill time, both already public on Raider.IO and no
 * more identifying than a stored kill's guild.
 */
export const characterAttendanceSearches = pgTable(
  "character_attendance_searches",
  {
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    guildRegion: text("guild_region").notNull(),
    guildRealm: text("guild_realm").notNull(),
    guildName: text("guild_name").notNull(),
    /** Raider.IO's first-defeated time for the kill that was searched for. */
    verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull(),
    collectionVersion: integer("collection_version").notNull(),
    searchedAt: timestamp("searched_at", { withTimezone: true })
      .defaultNow()
      .notNull()
  },
  (table) => [
    primaryKey({
      name: "character_attendance_searches_pkey",
      columns: [
        table.region,
        table.realmSlug,
        table.normalizedName,
        table.guildRegion,
        table.guildRealm,
        table.guildName,
        table.verifiedAt
      ]
    })
  ]
);

/**
 * Parsed historic profile answers, shared across subjects. Attempt metadata
 * survives partial publication; leases prevent simultaneous profile dispatch.
 * No raw profile, ownership connection or subject-specific presence is stored.
 */
export const raiderIoRosterProfileResolutions = pgTable(
  "raiderio_roster_profile_resolutions",
  {
    region: text("region").notNull(),
    realm: text("realm").notNull(),
    name: text("name").notNull(),
    historicId: bigint("historic_id", { mode: "number" }).notNull(),
    resolverVersion: integer("resolver_version").notNull(),
    resolvedId: bigint("resolved_id", { mode: "number" }),
    limitationCode: text("limitation_code"),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    lastAttemptAt: timestamp("last_attempt_at", {
      withTimezone: true
    }).notNull(),
    retryNotBefore: timestamp("retry_not_before", { withTimezone: true }),
    attemptToken: uuid("attempt_token"),
    leaseUntil: timestamp("lease_until", { withTimezone: true })
  },
  (table) => [
    primaryKey({
      columns: [
        table.region,
        table.realm,
        table.name,
        table.historicId,
        table.resolverVersion
      ]
    }),
    check(
      "roster_profile_historic_id_safe",
      sql`${table.historicId} BETWEEN 1 AND 9007199254740991`
    ),
    check(
      "roster_profile_resolved_id_safe",
      sql`${table.resolvedId} IS NULL OR ${table.resolvedId} BETWEEN 1 AND 9007199254740991`
    ),
    check(
      "roster_profile_answer_shape",
      sql`(${table.resolvedId} IS NULL OR (${table.limitationCode} IS NULL AND ${table.answeredAt} IS NOT NULL)) AND (${table.answeredAt} IS NULL OR ${table.resolvedId} IS NOT NULL OR (${table.limitationCode} IS NOT NULL AND ${table.limitationCode} IN ('not_found', 'private', 'schema_drift')))`
    ),
    check(
      "roster_profile_lease_shape",
      sql`(${table.attemptToken} IS NULL) = (${table.leaseUntil} IS NULL)`
    )
  ]
);

/**
 * The stable Warcraft Logs character ID each name, realm and region last
 * resolved to. The ID survives renames and realm transfers where the key does
 * not, so it is what can tell a character's former name from its current one.
 *
 * Deliberately not unique on `character_id`: a former name and a current name
 * resolving to the same ID is exactly the rename that links them (#424). And a
 * released name can later resolve to somebody else, so a new answer replaces
 * the old one.
 */
export const warcraftLogsCharacterIds = pgTable(
  "warcraft_logs_character_ids",
  {
    region: text("region").notNull(),
    realmSlug: text("realm_slug").notNull(),
    normalizedName: text("normalized_name").notNull(),
    characterId: integer("character_id").notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }).notNull()
  },
  (table) => [
    primaryKey({
      name: "warcraft_logs_character_ids_pkey",
      columns: [table.region, table.realmSlug, table.normalizedName]
    }),
    index("warcraft_logs_character_ids_character_id_idx").on(table.characterId),
    check("warcraft_logs_character_ids_positive", sql`${table.characterId} > 0`)
  ]
);

/**
 * Each web process's hourly request totals per endpoint, status and kind of
 * dossier read (#867). The migration's CHECKs hold the hour, the endpoint's
 * shape, the histogram's length, and that a null sum is one nothing measured.
 */
export const webRequestTimings = pgTable(
  "web_request_timings",
  {
    bucketStart: timestamp("bucket_start", { withTimezone: true }).notNull(),
    endpoint: text("endpoint").notNull(),
    status: smallint("status").notNull(),
    readKind: text("read_kind"),
    writerId: uuid("writer_id").notNull(),
    requestCount: integer("request_count").notNull(),
    durationMsSum: bigint("duration_ms_sum", { mode: "number" }).notNull(),
    durationMsMax: integer("duration_ms_max").notNull(),
    durationCounts: integer("duration_counts").array().notNull(),
    dbMsSum: bigint("db_ms_sum", { mode: "number" }),
    dbMsRequests: integer("db_ms_requests").notNull(),
    assembleMsSum: bigint("assemble_ms_sum", { mode: "number" }),
    assembleMsRequests: integer("assemble_ms_requests").notNull(),
    respondMsSum: bigint("respond_ms_sum", { mode: "number" }),
    respondMsRequests: integer("respond_ms_requests").notNull(),
    raiderIoRankingsMsSum: bigint("raiderio_rankings_ms_sum", {
      mode: "number"
    }),
    raiderIoRankingsMsRequests: integer(
      "raiderio_rankings_ms_requests"
    ).notNull(),
    blizzardMsSum: bigint("blizzard_ms_sum", { mode: "number" }),
    blizzardMsRequests: integer("blizzard_ms_requests").notNull(),
    responseBytesSum: bigint("response_bytes_sum", { mode: "number" }),
    responseBytesRequests: integer("response_bytes_requests").notNull(),
    cacheFailuresSum: bigint("cache_failures_sum", { mode: "number" }),
    cacheFailuresRequests: integer("cache_failures_requests").notNull()
  },
  (table) => [
    unique("web_request_timings_key")
      .on(
        table.bucketStart,
        table.endpoint,
        table.status,
        table.readKind,
        table.writerId
      )
      .nullsNotDistinct()
  ]
);
