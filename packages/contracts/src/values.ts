/**
 * The words and forms both sides of the API know, kept free of zod: the schemas
 * are built from them and so are the browser's own checks in `client.ts`, so a
 * word added here reaches both (#830).
 */

export const regions = ["us", "eu", "kr", "tw"] as const;

export const activeRunStatuses = ["queued", "running", "retrying"] as const;

export const discoveryRunStatuses = [
  "queued",
  "running",
  "retrying",
  "complete",
  "failed"
] as const;

export const publicErrorCodes = [
  "invalid_character_url",
  "character_not_found",
  "connection_not_found",
  "connection_rejected",
  "connection_rejection_unavailable",
  "historic_alias_duplicate",
  "historic_alias_self",
  "historic_alias_not_found",
  "tier_not_found",
  "discovery_not_ready",
  "dossier_version_stale",
  "boss_evidence_not_found",
  "rate_limited",
  "upstream_unavailable",
  "search_failed",
  "suppressed_character",
  "unauthorized",
  "trusted_client_ip_unavailable"
] as const;

export const dossierSourceLabels = [
  "submitted",
  "raiderio_declared",
  "fingerprint_derived",
  "manually_added"
] as const;

export const dossierEvidenceStates = [
  "waiting",
  "scanning",
  "complete",
  "partial"
] as const;

export const reportSources = ["guild_log", "personal_log"] as const;

export const dossierLimitationCodes = [
  "not_found",
  "private",
  "rate_limited",
  "points_budget_low",
  "collection_failed",
  "request_cap",
  "history_limit",
  "unavailable",
  "schema_changed",
  "invalid_fight_timestamp",
  "parse_private",
  "parse_rate_limited",
  "parse_request_cap",
  "parse_unavailable",
  "parse_schema_drift",
  "parse_identity_unmatched",
  "current_content_window_unknown",
  "current_content_evidence_withheld",
  "unmatched_encounter"
] as const;

export const collectionPhaseIds = [
  "warcraft_logs_identity_resolution",
  "warcraft_logs_history",
  "warcraft_logs_tier_bests",
  "warcraft_logs_fight_parses",
  "warcraft_logs_ranking_identities",
  "raiderio_rankings",
  "raiderio_logged_encounters",
  "blizzard_achievements",
  "publication"
] as const;

export const collectionPhaseStates = [
  "pending",
  "active",
  "completed",
  "skipped",
  "limited",
  "failed",
  "cancelled"
] as const;

export const characterResearchStates = ["complete", "gathering"] as const;

export const raidRoles = ["tank", "healer", "dps"] as const;

export const rosterUnavailableReasons = [
  "private",
  "no_logged_encounter",
  "not_read"
] as const;

export const tierSearchCharacterStates = [
  "queued",
  "running",
  "waiting",
  "completed",
  "partial",
  "failed",
  "not_searched",
  "no_evidence"
] as const;

export const tierSearchStates = [
  "queued",
  "running",
  "searched",
  "partly_searched"
] as const;

export const dossierLimitationAreas = [
  "kill_history",
  "parses",
  "world_ranks",
  "cutting_edge",
  "hidden_kills"
] as const;

export const dossierLimitationSources = [
  "raiderio",
  "warcraft_logs",
  "blizzard"
] as const;

export const limitationRecoveries = ["automatic", "none"] as const;

export const dossierResearchStates = [
  "initial",
  "provisional",
  "gathering",
  "complete",
  "partial"
] as const;

export const recentSearchStates = ["in_progress", "complete"] as const;

export const raiderIoLogStates = ["read", "not_read", "none"] as const;

export const evidenceRunProgressStates = [
  "queued",
  "running",
  "settled"
] as const;

export const dossierRefreshModes = ["full", "light"] as const;

export const tierSearchOutcomes = [
  "queued",
  "already_queued",
  "running",
  "searched",
  "busy",
  "no_evidence",
  "over_limit",
  "failed",
  "settled"
] as const;

export const tierSearchResponseStates = [
  "queued",
  "running",
  "searched",
  "busy",
  "failed",
  "no_evidence"
] as const;

/** A realm's slug, as Raider.IO writes it in a URL. */
export const realmSlugPattern = /^[a-z0-9-]+$/;

export const publishedVersionPattern = /^[A-Za-z0-9._-]{1,64}$/;

/** The most runs one progress read accepts: a dossier's worth, with room. */
export const evidenceRunProgressMaxIds = 64;
