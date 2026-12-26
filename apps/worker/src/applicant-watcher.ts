import type { Pool, PoolClient } from "pg";
import {
  characterColumns,
  sameCharacterSpelling,
  type DiscoveryQueue,
  type Repositories
} from "@slashwho/database";
import { startApplicantCollection } from "@slashwho/application";
import type { CharacterKey, RaiderIoGateway } from "@slashwho/domain";
import type { WarcraftLogsGateway } from "@slashwho/warcraftlogs";
import {
  applicationLinkCap,
  chooseApplicationRow,
  type IntakeRow
} from "./applicant-applications";
import {
  applicantParserRecovery,
  applicantParserVersion,
  parseApplicantCandidates,
  type ApplicantParserRecovery
} from "./applicant-candidates";
import {
  DRAIN_DEFERRAL_REASONS,
  noDeferrals,
  type DrainDeferralReason
} from "./applicant-deferrals";
import {
  characterIdentity,
  decodeApplicantIdentity
} from "./applicant-identity";
import type { ApplicantSheetRow } from "./applicant-sheet";
import type { WorkerConfig } from "./config";

const source = "applicant_sheet";

/**
 * A poll is due a little early: cron ticks start with jitter, and a tick that
 * starts even slightly before a full cadence has passed would otherwise skip a
 * whole period.
 */
export const applicantPollToleranceMs = 15_000;

/** Whether this tick should read the Sheet. `lastPolledAt` is a poll's start. */
export function isApplicantPollDue(input: {
  now: number;
  lastPolledAt: Date | string | null | undefined;
  nextAttemptAt: number;
  cadenceMs: number;
}): boolean {
  if (input.now < input.nextAttemptAt - applicantPollToleranceMs) return false;
  if (!input.lastPolledAt) return true;
  return (
    input.now - new Date(input.lastPolledAt).getTime() >=
    input.cadenceMs - applicantPollToleranceMs
  );
}

export type NewApplicant = {
  battletag?: string | undefined;
  discordId?: string | undefined;
  characterName?: string | undefined;
  characterUrl: string;
  dossierPath?: string;
  /** Other characters on the same response; set only for a multi-link response. */
  otherCharacters?: number;
  linking?: "pending" | "over_cap" | "disabled";
};

function displayField(value: unknown): string | undefined {
  return typeof value === "string"
    ? value.trim().slice(0, 200) || undefined
    : undefined;
}

/** Expired suppressions may have been deleted before a deferred ID resolves. */
export async function wasSuppressedAt(
  pool: Pool,
  key: CharacterKey,
  at: Date
): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM applicant_suppression_history history
     WHERE ${sameCharacterSpelling(characterColumns("history"), {
       region: "$1::text",
       realm: "$2::text",
       name: "$3::text"
     })}
       AND suppressed_at <= $4 AND (expires_at IS NULL OR expires_at > $4)
       AND (ended_at IS NULL OR ended_at > $4)
     LIMIT 1`,
    [key.region, key.realm, key.name, at]
  );
  return result.rowCount === 1;
}
type CountRow = {
  identity: string;
  occurrence_count: number;
  deferred_observed_ats: (
    string | { at: string; index: number; mark?: number | null }
  )[];
};
/**
 * `mark` is the submitted-serial mark when the occurrence was first seen:
 * `"unmarked"` for an entry written before marks existed, `null` for one first
 * seen while the mark was NULL. Only a numeric mark can record an application.
 */
type DeferredObservation = {
  at: Date;
  index: number;
  mark: number | null | "unmarked";
  /** Read for the first time under an additive parser change, and recovered. */
  recovered?: true;
};

/**
 * What only an additive parser change reads, from responses inside its
 * recovery window: per identity, the indexes of those occurrences, and the
 * responses the previous version read nothing from.
 */
export type ApplicantRecoveryInput = {
  fromVersion: number;
  afterSerial: number;
  occurrences: ReadonlyMap<string, readonly number[]>;
  rows: readonly IntakeRow[];
};
type IntentRow = {
  sequence: string;
  identity: string;
  observed_at: Date;
  attempts: number;
};

/**
 * Reconciliation commits all count changes and their intents together. Under a
 * new parser version it re-baselines: a count may rise only because the parser
 * now reads a response that was already there, so rises become the new counts,
 * and only submissions already deferred before the change are still admitted.
 *
 * The exception is an additive change from `recovery.fromVersion`: occurrences
 * only the added hosts made readable, in responses inside the recovery window,
 * are admitted as new instead of absorbed. Everything else still re-baselines.
 */
export async function reconcileApplicantCounts(
  pool: Pool,
  counts: ReadonlyMap<string, number>,
  backlogLimit: number,
  at = new Date(),
  isSuppressed?: (
    identity: string,
    observedAt: Date
  ) => Promise<boolean | "defer">,
  parserVersion = applicantParserVersion,
  intake?: { rows: readonly IntakeRow[] },
  recovery?: ApplicantRecoveryInput
): Promise<{
  baseline: boolean;
  rebaselined: boolean;
  created: number;
  backlog: number;
  newOccurrences: { identity: string; index: number }[];
  startMark: number | null;
  /** Identities whose occurrence count rose in this poll (recorded or deferred). */
  risen: ReadonlySet<string>;
  /** New occurrences from deferred entries written before marks existed, or while the mark was NULL. */
  unmarkedOccurrences: { identity: string; index: number }[];
  applications: { recorded: number; ambiguous: number; overCap: number };
  /** Occurrences an additive parser change recovered, recorded or deferred. */
  recovered: number;
  recoveredIdentities: ReadonlySet<string>;
}> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [source]
    );
    const state = await client.query<{
      parser_version: number;
      parser_recovered_version: number | null;
      submitted_serial_mark: number | null;
    }>(
      "SELECT parser_version, parser_recovered_version, submitted_serial_mark FROM applicant_source_state WHERE source = $1",
      [source]
    );
    const startMark = state.rows[0]?.submitted_serial_mark ?? null;
    const maxSerial = Math.max(
      Number.NEGATIVE_INFINITY,
      ...(intake?.rows ?? []).flatMap((row) =>
        row.submittedSerial === undefined ? [] : [row.submittedSerial]
      )
    );
    if (state.rowCount === 0) {
      await client.query(
        // A first baseline has nothing a recovery under this version could
        // add, so it is recorded as done.
        "INSERT INTO applicant_source_state (source, initialized_at, last_polled_at, parser_version, parser_recovered_version, submitted_serial_mark) VALUES ($1, $2, $2, $3, $3, $4)",
        [
          source,
          at,
          parserVersion,
          Number.isFinite(maxSerial) ? maxSerial : null
        ]
      );
      for (const [identity, count] of counts)
        await client.query(
          "INSERT INTO applicant_source_counts (source, identity, occurrence_count) VALUES ($1, $2, $3)",
          [source, identity, count]
        );
      await client.query("COMMIT");
      return {
        baseline: true,
        rebaselined: false,
        created: 0,
        backlog: 0,
        newOccurrences: [],
        startMark: null,
        risen: new Set(),
        unmarkedOccurrences: [],
        applications: { recorded: 0, ambiguous: 0, overCap: 0 },
        recovered: 0,
        recoveredIdentities: new Set()
      };
    }
    const storedVersion = state.rows[0]?.parser_version;
    const rebaselined = storedVersion !== parserVersion;
    // Recovery runs once per version. A rollback rewrites parser_version but
    // not parser_recovered_version, so a redeploy after it does not recover
    // the same responses, with their alerts, a second time.
    const recovering =
      rebaselined &&
      recovery !== undefined &&
      storedVersion === recovery.fromVersion &&
      (state.rows[0]?.parser_recovered_version ?? Number.NEGATIVE_INFINITY) <
        parserVersion;
    const existing = await client.query<CountRow>(
      "SELECT identity, occurrence_count, deferred_observed_ats FROM applicant_source_counts WHERE source = $1",
      [source]
    );
    const previous = new Map(
      existing.rows.map((row) => [row.identity, row.occurrence_count])
    );
    const deferredAt = new Map(
      existing.rows.map((row) => [row.identity, row.deferred_observed_ats])
    );
    const pending = await client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM applicant_source_intents WHERE source = $1 AND state IN ('pending', 'claimed')",
      [source]
    );
    let backlog = Number(pending.rows[0]?.count ?? 0);
    let created = 0;
    const newOccurrences: { identity: string; index: number }[] = [];
    const unmarkedOccurrences: { identity: string; index: number }[] = [];
    const applicationCounts = { recorded: 0, ambiguous: 0, overCap: 0 };
    const risen = new Set<string>();
    const recoveredIdentities = new Set<string>();
    let recovered = 0;
    const known: { identity: string; recorded: number; stored: string }[] = [];
    for (const identity of new Set([...previous.keys(), ...counts.keys()])) {
      const current = counts.get(identity) ?? 0;
      const deferred = deferredAt.get(identity) ?? [];
      const counted = previous.get(identity) ?? 0;
      if (!rebaselined && current > counted + deferred.length)
        risen.add(identity);
      // Occurrences the new parser reads for the first time, taken to sit
      // ahead of the deferred ones, whose stored indexes shift past them.
      const shift = rebaselined
        ? Math.max(0, current - counted - deferred.length)
        : 0;
      // Of those, the ones only the added hosts made readable inside the
      // recovery window are new responses. The rest are absorbed as before.
      const recoverable =
        recovering && recovery
          ? (recovery.occurrences.get(identity) ?? [])
          : [];
      const recoveredIndexes = recoverable.slice(
        Math.max(0, recoverable.length - shift)
      );
      // Recovered occurrences keep their own indexes; only the absorbed ones
      // are taken to sit ahead of the deferred ones.
      const absorbed = shift - recoveredIndexes.length;
      const indexBase = counted + absorbed;
      const before = indexBase;
      const pendingTimes =
        current < before
          ? []
          : deferred
              .slice(0, current - before)
              .map((value, index): DeferredObservation =>
                typeof value === "string"
                  ? {
                      at: new Date(value),
                      index: indexBase + index,
                      mark: "unmarked" as const
                    }
                  : {
                      at: new Date(value.at),
                      index: value.index + absorbed,
                      mark:
                        value.mark === undefined
                          ? ("unmarked" as const)
                          : value.mark
                    }
              );
      if (current >= before)
        for (const index of recoveredIndexes)
          pendingTimes.push({
            at,
            index,
            mark: recovery!.afterSerial,
            recovered: true
          });
      if (recoveredIndexes.length > 0) {
        recoveredIdentities.add(identity);
        recovered += recoveredIndexes.length;
      }
      while (pendingTimes.length < current - before)
        pendingTimes.push({
          at,
          index: before + pendingTimes.length,
          mark: startMark
        });
      const remaining: DeferredObservation[] = [];
      let admitted = 0;
      let suppressedCount = 0;
      for (const occurrence of pendingTimes) {
        const decision = await isSuppressed?.(identity, occurrence.at);
        if (
          decision === "defer" ||
          (decision === true && suppressedCount >= 1_000) ||
          (decision !== true && backlog >= backlogLimit)
        ) {
          remaining.push(occurrence);
          continue;
        }
        const suppressed = decision === true;
        const inserted = await client.query<{ sequence: string }>(
          "INSERT INTO applicant_source_intents (source, identity, observed_at, state) VALUES ($1, $2, $3, $4) RETURNING sequence",
          [
            source,
            identity,
            occurrence.at,
            suppressed ? "suppressed" : "pending"
          ]
        );
        const sequence = inserted.rows[0]!.sequence;
        // A member waiting for this identity's intent is tied to this one.
        await client.query(
          `UPDATE applicant_source_application_members member
              SET member_intent_sequence = $2
             FROM applicant_source_applications application
            WHERE member.application_id = application.id
              AND application.closed_at IS NULL
              AND member.identity = $1
              AND member.member_intent_sequence IS NULL`,
          [identity, sequence]
        );
        // A mark of null was deferred on the first poll after deploy: like a
        // pre-mark entry, it belongs to no new response and keeps its own
        // per-occurrence alert. Neither records an application.
        if (occurrence.mark === "unmarked" || occurrence.mark === null)
          unmarkedOccurrences.push({ identity, index: occurrence.index });
        // A recovered occurrence's application can only be a response the
        // previous version read nothing from.
        if (
          intake &&
          (!rebaselined || occurrence.recovered) &&
          occurrence.mark !== "unmarked" &&
          occurrence.mark !== null
        )
          await recordApplication(client, {
            rows: occurrence.recovered ? recovery!.rows : intake.rows,
            rootIdentity: identity,
            rootSequence: sequence,
            rootSuppressed: suppressed,
            rootObservedAt: occurrence.at,
            carriedMark: occurrence.mark,
            counts: applicationCounts
          });
        // A recovered response alerts once, per response, from the poll.
        if (!occurrence.recovered)
          newOccurrences.push({ identity, index: occurrence.index });
        if (suppressed) suppressedCount++;
        else backlog++;
        admitted++;
      }
      const recorded = current < before ? current : before + admitted;
      // An entry from before marks existed keeps its stored shape.
      // A deferred recovered occurrence carries the window's floor as its mark,
      // so a later poll records its application like any other deferral.
      const stored = remaining.map(({ at, index, mark }) =>
        mark === "unmarked" ? { at, index } : { at, index, mark }
      );
      if (previous.has(identity))
        known.push({ identity, recorded, stored: JSON.stringify(stored) });
      else
        await client.query(
          "INSERT INTO applicant_source_counts (source, identity, occurrence_count, deferred_observed_ats) VALUES ($1, $2, $3, $4::jsonb)",
          [source, identity, recorded, JSON.stringify(stored)]
        );
      created += admitted;
    }
    // Only the rows this poll changed (#1029): nearly every poll changes none,
    // and rewriting them all held this transaction open for a round trip each.
    await client.query(
      `UPDATE applicant_source_counts AS counted
          SET occurrence_count = polled.occurrence_count,
              deferred_observed_ats = polled.deferred_observed_ats::jsonb
         FROM unnest($2::text[], $3::integer[], $4::text[])
              AS polled(identity, occurrence_count, deferred_observed_ats)
        WHERE counted.source = $1
          AND counted.identity = polled.identity
          AND (counted.occurrence_count, counted.deferred_observed_ats)
              IS DISTINCT FROM
              (polled.occurrence_count, polled.deferred_observed_ats::jsonb)`,
      [
        source,
        known.map((row) => row.identity),
        known.map((row) => row.recorded),
        known.map((row) => row.stored)
      ]
    );
    await client.query(
      "UPDATE applicant_source_state SET last_polled_at = $2, parser_version = $3, submitted_serial_mark = GREATEST(submitted_serial_mark, $4::double precision), parser_recovered_version = CASE WHEN $5::boolean THEN $3 ELSE parser_recovered_version END WHERE source = $1",
      [
        source,
        at,
        parserVersion,
        Number.isFinite(maxSerial) ? maxSerial : null,
        recovering
      ]
    );
    await client.query("COMMIT");
    return {
      baseline: false,
      rebaselined,
      created,
      backlog,
      newOccurrences,
      startMark,
      risen,
      unmarkedOccurrences,
      applications: applicationCounts,
      recovered,
      recoveredIdentities
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function recordApplication(
  client: PoolClient,
  input: {
    rows: readonly IntakeRow[];
    rootIdentity: string;
    rootSequence: string;
    rootSuppressed: boolean;
    rootObservedAt: Date;
    carriedMark: number;
    counts: { recorded: number; ambiguous: number; overCap: number };
  }
): Promise<void> {
  const last = await client.query<{ serial: number | null }>(
    "SELECT max(submitted_serial) AS serial FROM applicant_source_applications WHERE root_identity = $1 AND source = $2",
    [input.rootIdentity, source]
  );
  const { row, ambiguous } = chooseApplicationRow({
    rows: input.rows,
    rootIdentity: input.rootIdentity,
    carriedMark: input.carriedMark,
    lastApplicationSerial: last.rows[0]?.serial ?? undefined
  });
  input.counts.ambiguous += ambiguous;
  if (!row || row.identities.length < 2) return;
  const overCap = row.identities.length > applicationLinkCap;
  const created = await client.query<{ id: string }>(
    `INSERT INTO applicant_source_applications
       (source, root_intent_sequence, root_identity, submitted_serial, over_cap,
        settled_at, closed_at)
     VALUES ($1, $2, $3, $4, $5,
             CASE WHEN $6::boolean THEN now() END,
             CASE WHEN $5::boolean THEN now() END)
     RETURNING id`,
    [
      source,
      input.rootSequence,
      input.rootIdentity,
      row.submittedSerial,
      overCap,
      input.rootSuppressed
    ]
  );
  if (overCap) {
    input.counts.overCap++;
    return;
  }
  input.counts.recorded++;
  for (const [offset, identity] of row.identities.slice(1).entries()) {
    // The member's own intent is the one inserted when this response was
    // first seen: the earliest observed at or after the root's first sighting,
    // since an identity's occurrences are inserted oldest first and a later
    // one belongs to a later response. That holds within this poll too: an
    // intent the member took this poll for another response is later than the
    // one a deferred root's response gave it, so it never wins here. For a
    // fresh root the first sighting is this poll, so only this poll's intents
    // qualify. None yet means the member is still deferred; its insert fills
    // this in.
    const existing = await client.query<{ sequence: string | null }>(
      "SELECT min(sequence)::text AS sequence FROM applicant_source_intents WHERE source = $1 AND identity = $2 AND observed_at >= $3",
      [source, identity, input.rootObservedAt]
    );
    await client.query(
      `INSERT INTO applicant_source_application_members
         (application_id, ordinal, identity, member_intent_sequence)
       VALUES ($1, $2, $3, $4)`,
      [
        created.rows[0]!.id,
        offset + 1,
        identity,
        existing.rows[0]?.sequence ?? null
      ]
    );
  }
}

export async function pollApplicantSheet(input: {
  pool: Pool;
  readColumn?(): Promise<unknown[]>;
  readRows?(): Promise<ApplicantSheetRow[]>;
  resolveDossierPath?: (identity: string) => string | undefined;
  backlogLimit: number;
  now?: () => Date;
  isSuppressed?: (
    identity: string,
    observedAt: Date
  ) => Promise<boolean | "defer">;
  parserVersion?: number;
  /** Defaults to the shipped parser's own; tests pair it with `parserVersion`. */
  parserRecovery?: ApplicantParserRecovery;
  linkingEnabled?: boolean;
}): Promise<{
  baseline: boolean;
  rebaselined: boolean;
  created: number;
  backlog: number;
  invalid: number;
  truncated: number;
  /** New responses with a non-empty link cell but no recognised link. */
  unrecognised: number;
  /** Occurrences an additive parser change recovered instead of absorbing. */
  recovered: number;
  newApplicants: NewApplicant[];
  applications: { recorded: number; ambiguous: number; overCap: number };
}> {
  // A failed read never enters the transaction or advances durable state.
  const rows = input.readRows
    ? await input.readRows()
    : (await input.readColumn!()).map((linkCell, index) => ({
        row: index + 2,
        linkCell
      }));
  if (rows.length > 5_000) throw new Error("applicant_sheet_bounds_exceeded");
  const counts = new Map<string, number>();
  const occurrences = new Map<string, NewApplicant[]>();
  // Keyed by sheet row; in memory only, never stored.
  const rowDetails = new Map<number, NewApplicant>();
  let invalid = 0;
  let truncated = 0;
  const intakeRows: IntakeRow[] = [];
  // Serials of responses with a non-empty link cell and nothing recognised.
  const unrecognisedSerials: number[] = [];
  const recovery = input.parserRecovery ?? applicantParserRecovery;
  const recoveryOccurrences = new Map<string, number[]>();
  const recoveryRows: IntakeRow[] = [];
  for (const row of rows) {
    const parsed = parseApplicantCandidates(row.linkCell);
    const submittedSerial =
      "submittedSerial" in row && typeof row.submittedSerial === "number"
        ? row.submittedSerial
        : undefined;
    const intakeRow: IntakeRow = {
      row: row.row,
      submittedSerial,
      identities: parsed.candidates.map((candidate) => candidate.identity)
    };
    intakeRows.push(intakeRow);
    invalid += parsed.invalid;
    truncated += Number(parsed.truncated);
    if (
      submittedSerial !== undefined &&
      parsed.candidates.length === 0 &&
      typeof row.linkCell === "string" &&
      row.linkCell.trim() !== ""
    )
      unrecognisedSerials.push(submittedSerial);
    // What the previous parser read from a response inside the recovery
    // window; only the rest can be recovered.
    const previouslyRead =
      submittedSerial !== undefined &&
      submittedSerial > recovery.afterSerial &&
      parsed.candidates.length > 0
        ? new Set(
            parseApplicantCandidates(
              row.linkCell,
              recovery.addedHosts
            ).candidates.map((candidate) => candidate.identity)
          )
        : undefined;
    if (previouslyRead?.size === 0) recoveryRows.push(intakeRow);
    for (const candidate of parsed.candidates) {
      counts.set(candidate.identity, (counts.get(candidate.identity) ?? 0) + 1);
      if (previouslyRead && !previouslyRead.has(candidate.identity)) {
        const indexes = recoveryOccurrences.get(candidate.identity) ?? [];
        indexes.push(counts.get(candidate.identity)! - 1);
        recoveryOccurrences.set(candidate.identity, indexes);
      }
      const applicant: NewApplicant = {
        battletag: displayField("battletag" in row ? row.battletag : undefined),
        discordId: displayField("discordId" in row ? row.discordId : undefined),
        characterName: displayField(
          "characterName" in row ? row.characterName : undefined
        ),
        characterUrl: candidate.url,
        ...(candidate.kind === "character"
          ? {
              dossierPath: `/dossiers/${candidate.key.region}/${candidate.key.realm}/${encodeURIComponent(candidate.key.name)}`
            }
          : {})
      };
      const list = occurrences.get(candidate.identity) ?? [];
      list.push(applicant);
      occurrences.set(candidate.identity, list);
      if (!rowDetails.has(row.row)) rowDetails.set(row.row, applicant);
    }
  }
  const reconciliation = await reconcileApplicantCounts(
    input.pool,
    counts,
    input.backlogLimit,
    input.now?.(),
    input.isSuppressed,
    input.parserVersion,
    { rows: intakeRows },
    {
      fromVersion: recovery.fromVersion,
      afterSerial: recovery.afterSerial,
      occurrences: recoveryOccurrences,
      rows: recoveryRows
    }
  );
  const {
    newOccurrences,
    startMark,
    risen,
    unmarkedOccurrences,
    applications,
    recoveredIdentities,
    ...state
  } = reconciliation;
  const perOccurrence = (list: { identity: string; index: number }[]) =>
    list.flatMap(({ identity, index }) => {
      const applicant = occurrences.get(identity)?.[index];
      if (!applicant) return [];
      const resolvedPath = input.resolveDossierPath?.(identity);
      return [
        {
          ...applicant,
          ...(resolvedPath ? { dossierPath: resolvedPath } : {})
        }
      ];
    });
  // One alert per response, whether its links were recorded or deferred; a
  // deferred link later inserted never alerts again.
  const perResponse = (list: readonly IntakeRow[]) =>
    list.flatMap((row) => {
      const applicant = rowDetails.get(row.row);
      if (!applicant) return [];
      const others = row.identities.length - 1;
      const resolvedPath = input.resolveDossierPath?.(row.identities[0]!);
      return [
        {
          ...applicant,
          ...(resolvedPath ? { dossierPath: resolvedPath } : {}),
          ...(others > 0
            ? {
                otherCharacters: others,
                linking: !input.linkingEnabled
                  ? ("disabled" as const)
                  : row.identities.length > applicationLinkCap
                    ? ("over_cap" as const)
                    : ("pending" as const)
              }
            : {})
        }
      ];
    });
  // A recovered response is new: the previous parser read nothing from it.
  const recoveredResponses = perResponse(
    recoveryRows.filter((row) =>
      row.identities.some((identity) => recoveredIdentities.has(identity))
    )
  );
  let newApplicants: NewApplicant[];
  if (state.baseline) newApplicants = [];
  // A re-baseline records applications only for recovered responses; other
  // submissions deferred before the change keep their per-occurrence alert.
  else if (state.rebaselined || startMark === null)
    newApplicants = recoveredResponses.concat(perOccurrence(newOccurrences));
  else
    newApplicants = perResponse(
      intakeRows.filter(
        (row) =>
          row.submittedSerial !== undefined &&
          row.submittedSerial > startMark &&
          row.identities.some((identity) => risen.has(identity))
      )
    ).concat(perOccurrence(unmarkedOccurrences));
  // Counted once, in the poll whose start mark the response is above; the
  // first poll after deploy has no mark to compare with.
  const unrecognised =
    state.baseline || startMark === null
      ? 0
      : unrecognisedSerials.filter((serial) => serial > startMark).length;
  return {
    ...state,
    invalid,
    truncated,
    unrecognised,
    newApplicants,
    applications
  };
}

export async function claimNext(pool: Pool): Promise<IntentRow | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [source + ":drain"]
    );
    const result = await client.query<IntentRow>(
      "SELECT sequence, identity, observed_at, attempts FROM applicant_source_intents WHERE source = $1 AND (state = 'pending' OR (state = 'claimed' AND claimed_until < now())) AND (retry_after IS NULL OR retry_after <= now()) ORDER BY sequence LIMIT 1 FOR UPDATE SKIP LOCKED",
      [source]
    );
    const intent = result.rows[0];
    if (intent)
      await client.query(
        "UPDATE applicant_source_intents SET state = 'claimed', claimed_until = now() + interval '10 minutes', claimed_at = now(), attempts = attempts + 1 WHERE sequence = $1",
        [intent.sequence]
      );
    await client.query("COMMIT");
    return intent ?? null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Charges the daily budget once per canonical dispatch, after ID resolution. */
export async function admitCanonicalIntent(
  pool: Pool,
  intent: IntentRow,
  canonicalIdentity: string,
  perDay: number
): Promise<"admitted" | "duplicate" | "wait" | "daily_limit"> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [source + ":drain"]
    );
    const earlier = await client.query<{ state: string }>(
      "SELECT state FROM applicant_source_intents WHERE source = $1 AND observed_at = $2 AND canonical_identity = $3 AND sequence < $4 AND state IN ('pending', 'claimed', 'done') ORDER BY sequence LIMIT 1",
      [source, intent.observed_at, canonicalIdentity, intent.sequence]
    );
    if (earlier.rows[0]) {
      if (earlier.rows[0].state === "done") {
        await client.query(
          "UPDATE applicant_source_intents SET canonical_identity = $2, state = 'done', claimed_until = NULL, claimed_at = NULL WHERE sequence = $1 AND state = 'claimed'",
          [intent.sequence, canonicalIdentity]
        );
        await client.query("COMMIT");
        return "duplicate";
      }
      await client.query(
        "UPDATE applicant_source_intents SET canonical_identity = $2, state = 'pending', claimed_until = NULL, claimed_at = NULL, retry_after = now() + interval '1 minute' WHERE sequence = $1 AND state = 'claimed'",
        [intent.sequence, canonicalIdentity]
      );
      await client.query("COMMIT");
      return "wait";
    }
    const current = await client.query<{ charged_at: Date | null }>(
      "SELECT charged_at FROM applicant_source_intents WHERE sequence = $1 FOR UPDATE",
      [intent.sequence]
    );
    if (!current.rows[0]?.charged_at) {
      const spent = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM applicant_source_intents WHERE source = $1 AND charged_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')",
        [source]
      );
      if (Number(spent.rows[0]?.count ?? 0) >= perDay) {
        await client.query(
          "UPDATE applicant_source_intents SET canonical_identity = $2, state = 'pending', claimed_until = NULL, claimed_at = NULL, retry_after = (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') + interval '1 day' WHERE sequence = $1 AND state = 'claimed'",
          [intent.sequence, canonicalIdentity]
        );
        await client.query("COMMIT");
        return "daily_limit";
      }
    }
    await client.query(
      "UPDATE applicant_source_intents SET canonical_identity = $2, charged_at = COALESCE(charged_at, now()) WHERE sequence = $1 AND state = 'claimed'",
      [intent.sequence, canonicalIdentity]
    );
    await client.query("COMMIT");
    return "admitted";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The gate that ended a drain, as a closed code (#873): `empty` when nothing
 * was waiting or left to claim, `queue_depth` when the discovery and evidence
 * queues were full, `points` when the Warcraft Logs allowance could not cover
 * another run, `daily_limit` when the daily admission cap was reached, and
 * `per_tick` when the tick admitted as many as it may.
 */
export type ApplicantDrainStopReason =
  "empty" | "queue_depth" | "points" | "daily_limit" | "per_tick";

export async function drainApplicantIntents(input: {
  pool: Pool;
  config: WorkerConfig;
  repositories: Repositories;
  queue: DiscoveryQueue;
  raiderio: Pick<RaiderIoGateway, "getCharacter">;
  warcraftlogs: Pick<
    WarcraftLogsGateway,
    "resolveCharacterById" | "getRateLimit"
  >;
  /** Told of each deferral an error caused, for logging; a throw is ignored. */
  onDeferralError?: (reason: DrainDeferralReason, error: unknown) => void;
}): Promise<{
  admitted: number;
  suppressed: number;
  deferred: number;
  /** Partitions `deferred`. */
  deferredReasons: Record<DrainDeferralReason, number>;
  pointsBlocked: boolean;
  stopReason: ApplicantDrainStopReason;
}> {
  const policy = input.config.applicantWatcher;
  let admitted = 0,
    suppressed = 0,
    deferred = 0;
  const deferredReasons = noDeferrals(DRAIN_DEFERRAL_REASONS);
  let pointsBlocked = false;
  let stopReason: ApplicantDrainStopReason = "per_tick";
  for (let i = 0; i < policy.perTick; i++) {
    const waiting = await input.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM applicant_source_intents WHERE source = $1 AND (state = 'pending' OR (state = 'claimed' AND claimed_until < now())) AND (retry_after IS NULL OR retry_after <= now())",
      [source]
    );
    if (Number(waiting.rows[0]?.count ?? 0) === 0) {
      stopReason = "empty";
      break;
    }
    const queueDepth = await input.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pgboss.job WHERE name = ANY($1::text[]) AND state < 'active'",
      [["discover-character", "collect-character-evidence"]]
    );
    if (Number(queueDepth.rows[0]?.count ?? 0) >= policy.queueDepth) {
      stopReason = "queue_depth";
      break;
    }
    const recentCost = await input.pool.query<{ reserve: number | null }>(
      "SELECT MAX(points_spent) * 1.2 AS reserve FROM character_evidence_run_costs WHERE credentials IN ('own', 'service_fallback') AND points_spent > 0 AND recorded_at >= now() - interval '28 days'"
    );
    const neededPoints = Math.max(
      policy.minimumPoints,
      Number(recentCost.rows[0]?.reserve ?? 0)
    );
    // Only runs on the service's own key hold its allowance back. A run with
    // a visitor's encrypted key or an account's saved key spends that
    // caller's allowance instead (#855).
    const reserved = await input.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM character_evidence_runs WHERE status IN ('queued', 'running', 'retrying') AND wcl_client_id_encrypted IS NULL AND account_credential_owner_id IS NULL"
    );
    const reservedPoints = Number(reserved.rows[0]?.count ?? 0) * neededPoints;
    const allowance = await input.warcraftlogs.getRateLimit();
    if (
      allowance.kind !== "rate_limit" ||
      allowance.limitPerHour - allowance.pointsSpentThisHour - reservedPoints <
        neededPoints
    ) {
      pointsBlocked = true;
      stopReason = "points";
      break;
    }
    const intent = await claimNext(input.pool);
    if (!intent) {
      stopReason = "empty";
      break;
    }
    // What the catch below reports: an ordinary deferral names itself first,
    // so anything else that throws is an error.
    let reason: DrainDeferralReason = "error";
    let cause: { error: unknown } | undefined;
    try {
      const identity = decodeApplicantIdentity(intent.identity);
      let key: CharacterKey;
      if (identity.kind === "warcraftlogs_id") {
        const resolved = await input.warcraftlogs.resolveCharacterById(
          identity.id
        );
        if (resolved.kind !== "identity") {
          reason = "identity_unavailable";
          throw new Error("applicant_identity_unavailable");
        }
        key = resolved.key;
      } else key = identity.key;
      const canonicalIdentity = characterIdentity(key);
      const admission = await admitCanonicalIntent(
        input.pool,
        intent,
        canonicalIdentity,
        policy.perDay
      );
      if (admission === "duplicate" || admission === "wait") continue;
      if (admission === "daily_limit") {
        stopReason = "daily_limit";
        break;
      }
      const outcome = await startApplicantCollection({
        key,
        observedAt: intent.observed_at,
        discoveryFreshnessHours: 24,
        evidenceFreshnessHours: input.config.evidenceFreshnessHours,
        repositories: input.repositories,
        queue: input.queue,
        raiderio: input.raiderio,
        onUnavailable: (why, error) => {
          reason = why;
          if (why !== "reservation_refused") cause = { error };
        }
      });
      if (outcome === "unavailable")
        throw new Error("applicant_collection_unavailable");
      const state = outcome === "suppressed" ? "suppressed" : "done";
      await input.pool.query(
        "UPDATE applicant_source_intents SET state = $2, claimed_until = NULL WHERE sequence = $1 AND state = 'claimed'",
        [intent.sequence, state]
      );
      if (state === "suppressed") suppressed++;
      else admitted++;
    } catch (error) {
      deferred++;
      deferredReasons[reason]++;
      if (reason === "error") cause = { error };
      try {
        if (cause) input.onDeferralError?.(reason, cause.error);
      } catch {
        // Reporting a deferral must not stop the intent being put back.
      }
      await input.pool.query(
        "UPDATE applicant_source_intents SET state = 'pending', claimed_until = NULL, retry_after = now() + make_interval(secs => $2::integer) WHERE sequence = $1 AND state = 'claimed'",
        [
          intent.sequence,
          Math.min(3600, 60 * 2 ** Math.min(intent.attempts, 6))
        ]
      );
    }
  }
  return {
    admitted,
    suppressed,
    deferred,
    deferredReasons,
    pointsBlocked,
    stopReason
  };
}
