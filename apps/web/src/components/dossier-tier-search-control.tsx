"use client";

import type {
  DossierTierSearch,
  DossierTierSearchCharacter,
  DossierTierSearchOutcome,
  DossierTierSearchResponse
} from "@slashwho/contracts";
import { useEffect, useId, useState } from "react";

import {
  tierSearchKey,
  type CollectingCharacters,
  type TierSearchHold,
  type TierSearchLimit
} from "../lib/tier-search-hold";

function formatTime(value: string): string {
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short"
  });
}

/**
 * A time something may next happen, rounded up to the minute so it is never
 * said too early, and with its date only when that is not today.
 */
export function formatNextTime(at: number, now: number): string {
  const next = new Date(Math.ceil(at / 60_000) * 60_000);
  return next.toDateString() === new Date(now).toDateString()
    ? next.toLocaleTimeString(undefined, { timeStyle: "short" })
    : formatTime(next.toISOString());
}

const nextTryUnknown = "the time of the next try is not known";

/** When a waiting search is next tried, or that this is not known. */
function nextTry(at: number | null, now: number): string {
  if (at === null) return nextTryUnknown;
  return at > now
    ? `next try at ${formatNextTime(at, now)}`
    : "it should start again shortly";
}

const timeOf = (value: string | undefined): number | null => {
  const at = value === undefined ? Number.NaN : Date.parse(value);
  return Number.isFinite(at) ? at : null;
};

/** Where one character stands, whichever of the dossier or a press said so. */
type Standing =
  | "running"
  | "queued"
  /** Put off until the hourly Warcraft Logs allowance resets. */
  | "waiting"
  | "searched"
  /** Ended without searching the whole tier. */
  | "incomplete"
  | "failed"
  | "skipped"
  | "not_searched"
  /** Nothing collected for a search to add to, so no press can reach it. */
  | "unreachable";

type CharacterView = Readonly<{ name: string; status: string }>;

export type TierSearchView = Readonly<{
  label: string;
  disabled: boolean;
  summary: string | null;
  characters: readonly CharacterView[];
}>;

function fromDossier(
  character: DossierTierSearchCharacter,
  now: number
): Readonly<{ standing: Standing; status: string }> {
  switch (character.state) {
    case "running":
      return { standing: "running", status: "searching" };
    case "queued":
      return { standing: "queued", status: "queued" };
    case "waiting":
      return {
        standing: "waiting",
        status: `waiting for the hourly Warcraft Logs allowance; ${nextTry(timeOf(character.waitingUntil), now)}`
      };
    case "completed":
      return { standing: "searched", status: "searched" };
    case "partial":
      return {
        standing: "incomplete",
        status: "searched, but incomplete"
      };
    case "failed":
      return { standing: "failed", status: "search failed" };
    case "not_searched":
      return { standing: "not_searched", status: "not searched" };
    case "no_evidence":
      return {
        standing: "unreachable",
        status: "not searchable: nothing collected for it yet"
      };
  }
}

function fromAnswer(
  character: DossierTierSearchOutcome,
  collecting: boolean | undefined
): Readonly<{ standing: Standing; status: string }> {
  switch (character.outcome) {
    case "queued":
    case "already_queued":
      return { standing: "queued", status: "queued" };
    case "running":
      return { standing: "running", status: "searching" };
    case "searched":
      return {
        standing: "searched",
        status: character.searchableAgainAt
          ? `searched recently; again after ${formatTime(character.searchableAgainAt)}`
          : "searched recently"
      };
    // Not "recently": it was searched days ago, and is not searched again
    // because that search went through the tier and found nothing (#851).
    case "settled":
      return {
        standing: "searched",
        status: [
          character.searchedAt
            ? `searched ${formatTime(character.searchedAt)} and nothing was found in this tier`
            : "already searched and nothing was found in this tier",
          ...(character.searchableAgainAt
            ? [`again after ${formatTime(character.searchableAgainAt)}`]
            : [])
        ].join("; ")
      };
    case "busy":
      return {
        standing: "skipped",
        // The page may since have seen that collection finish.
        status:
          collecting === false
            ? "skipped: another collection was running for it"
            : "skipped: another collection is running for it"
      };
    case "no_evidence":
      return {
        standing: "unreachable",
        status: "not searchable: nothing collected for it yet"
      };
    case "over_limit":
      return {
        standing: "skipped",
        status: "not queued: beyond the most one search may queue"
      };
    case "failed":
      return { standing: "failed", status: "failed: could not be queued" };
  }
}

const noun = (count: number) => (count === 1 ? "character" : "characters");

/**
 * What the control shows for a tier searched across the dossier's characters
 * (#449). The dossier speaks for every character it has a search for; a
 * press's answer fills in the rest -- why a character was skipped, or where a
 * search stands before the dossier has caught up with it. The tier reads
 * "Searched" only once every character has been.
 */
export function tierSearchView(
  tierSearch: DossierTierSearch | undefined,
  answer: DossierTierSearchResponse | null,
  collecting: CollectingCharacters = new Map(),
  now: number = Date.now()
): TierSearchView {
  const answered = new Map(
    (answer?.characters ?? []).map((character) => [
      tierSearchKey(character.key),
      character
    ])
  );
  const rows: { name: string; standing: Standing; status: string }[] = (
    tierSearch?.characters ?? []
  ).map((character) => {
    const id = tierSearchKey(character.key);
    const own = fromDossier(character, now);
    const pressed = answered.get(id);
    answered.delete(id);
    return {
      name: character.displayName,
      ...(own.standing === "not_searched" && pressed
        ? fromAnswer(pressed, collecting.get(id))
        : own)
    };
  });
  // Characters the dossier has not shown yet, in the order the press met them.
  for (const character of answered.values()) {
    rows.push({
      name: character.displayName,
      ...fromAnswer(character, collecting.get(tierSearchKey(character.key)))
    });
  }

  const count = (standing: Standing) =>
    rows.filter((row) => row.standing === standing).length;
  const total = rows.length;
  const incomplete = count("incomplete");
  const searched = count("searched") + incomplete;
  // A character no press can reach is not remaining (#494 review): the tier
  // settles once every character that can be searched has been.
  const settled =
    searched + count("failed") > 0 &&
    searched + count("failed") + count("unreachable") === total;
  const label =
    count("running") > 0
      ? "Searching…"
      : count("queued") > 0
        ? "Search queued"
        : count("waiting") > 0
          ? "Search waiting"
          : settled
            ? incomplete > 0
              ? "Searched, incomplete"
              : "Searched"
            : searched + count("failed") > 0
              ? "Search remaining characters"
              : "Search this tier";

  let summary: string | null = null;
  if (total > 0) {
    const parts = (
      [
        ["running", "running"],
        ["queued", "queued"],
        ["waiting", "waiting"],
        ["incomplete", "incomplete"],
        ["failed", "failed"],
        ["skipped", "skipped"],
        ["unreachable", "with nothing collected yet"],
        ["not_searched", "not searched"]
      ] as const
    ).flatMap(([standing, word]) =>
      count(standing) > 0 ? [`${count(standing)} ${word}`] : []
    );
    const again = settled
      ? [
          tierSearch?.searchableAgainAt,
          ...(answer?.characters ?? []).map(
            (character) => character.searchableAgainAt
          )
        ]
          .filter((value): value is string => Boolean(value))
          .sort()[0]
      : undefined;
    const waits = (tierSearch?.characters ?? []).filter(
      (character) => character.state === "waiting"
    );
    const nextTryAt = waits.reduce<number | null>((soonest, character) => {
      const at = timeOf(character.waitingUntil);
      return at !== null && (soonest === null || at < soonest) ? at : soonest;
    }, null);
    summary = [
      searched === total && total > 1 && incomplete === 0
        ? `All ${total} ${noun(total)} searched.`
        : `${searched} of ${total} ${noun(total)} searched.`,
      ...(parts.length > 0 ? [`${parts.join(", ")}.`] : []),
      ...(waits.length > 0
        ? [
            `Waiting for the hourly Warcraft Logs allowance: ${nextTry(nextTryAt, now)}.`
          ]
        : []),
      ...(again ? [`It can be searched again after ${formatTime(again)}.`] : [])
    ].join(" ");
  }

  return {
    label,
    disabled:
      count("running") + count("queued") + count("waiting") > 0 || settled,
    summary,
    characters: rows.map(({ name, status }) => ({ name, status }))
  };
}

/** Why a press now would be refused, or null when one may be made. */
function holdNotice(
  hold: TierSearchHold | null,
  limit: TierSearchLimit | null,
  now: number
): string | null {
  if (limit && !limit.over && limit.retryAt !== null) {
    return `Search limit reached. You can search again at ${formatNextTime(limit.retryAt, now)}.`;
  }
  if (hold?.kind === "other_tier") {
    return `${hold.raidName} is being searched. This tier can be searched once that finishes.`;
  }
  if (hold?.kind === "all_busy") {
    return `${hold.count === 1 ? "This character's" : "Every character's"} evidence is being collected. This tier can be searched once that finishes.`;
  }
  return null;
}

/** The time now, read again as each of `deadlines` passes. */
function useNow(deadlines: readonly (number | null)[]): number {
  const [now, setNow] = useState(() => Date.now());
  const next = deadlines.reduce<number | null>(
    (soonest, at) =>
      at !== null && at > now && (soonest === null || at < soonest)
        ? at
        : soonest,
    null
  );
  useEffect(() => {
    if (next === null) return;
    const timeout = setTimeout(
      () => setNow(Date.now()),
      // The longest delay a timer honours; an earlier wake only looks again.
      Math.min(Math.max(0, next - Date.now()), 2_147_483_647)
    );
    return () => clearTimeout(timeout);
  }, [next, now]);
  return now;
}

/**
 * Asks for a deeper look at one tier (#435) for every character in the
 * dossier (#449): every known guild's logs for the tier are searched for
 * reports that include each character, which finds what its own history
 * leaves out -- guildless kills, nights of wipes, kills from before
 * collection settled.
 *
 * `tierSearch` is the dossier's own view, so the state survives a reload and
 * follows the page's polling. A press's answer adds what the dossier cannot
 * know: why a character was not queued. Each running character's steps are
 * shown beneath its name in the character list.
 *
 * While a press would be refused the button is disabled and the reason shown
 * beside it (#853). `hold` and `limit` come from the page, which clears them
 * as the work finishes or the limit resets. A reason that applies to every
 * tier is announced only by the control that was pressed.
 */
export function DossierTierSearchControl({
  raidName,
  tierSearch,
  collecting,
  hold = null,
  limit = null,
  onSearch
}: Readonly<{
  raidName: string;
  tierSearch?: DossierTierSearch | undefined;
  /** Which listed characters are being collected, to date a press's answer. */
  collecting?: CollectingCharacters | undefined;
  hold?: TierSearchHold | null | undefined;
  limit?: TierSearchLimit | null | undefined;
  /** Null when the caller's limit refused it, which `limit` then describes. */
  onSearch: () => Promise<DossierTierSearchResponse | null>;
}>) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [answer, setAnswer] = useState<DossierTierSearchResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [pressed, setPressed] = useState(false);
  const now = useNow(
    (tierSearch?.characters ?? []).map((character) =>
      timeOf(character.waitingUntil)
    )
  );

  const view = tierSearchView(tierSearch, answer, collecting, now);
  const notice = view.disabled ? null : holdNotice(hold, limit, now);
  const disabled = pending || view.disabled || notice !== null;
  // What the limit says once it holds nothing back, for whoever met it.
  const limitNews =
    !pressed || !limit || notice !== null || view.disabled
      ? null
      : limit.over
        ? "You can search again now."
        : "Search limit reached. The time it resets is not known. Try again later.";
  const status = failed
    ? "The search could not be queued. Try again later."
    : [pressed ? notice : null, limitNews, view.summary]
        .filter((part) => part !== null)
        .join(" ");
  const aside = pressed && !failed ? null : notice;
  const statusId = `${id}-status`;
  const asideId = `${id}-reason`;

  return (
    <div className="dossier-tier-search">
      <button
        aria-describedby={
          [aside ? asideId : null, status ? statusId : null]
            .filter((part) => part !== null)
            .join(" ") || undefined
        }
        aria-label={`Search guild logs for ${raidName}`}
        className="dossier-refresh-button"
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          setPending(true);
          setPressed(true);
          setFailed(false);
          void onSearch()
            .then((next) => {
              if (next) setAnswer(next);
            })
            .catch(() => setFailed(true))
            .finally(() => setPending(false));
        }}
        title="Searches every guild's logs for this tier for reports that include each of the dossier's characters. Once a day per tier and character."
        type="button"
      >
        {pending ? "Queuing…" : view.label}
      </button>
      {aside ? (
        <p className="dossier-tier-search-status" id={asideId}>
          {aside}
        </p>
      ) : null}
      {/* Always in place: a live region reads changes, not what it held when
          it appeared. */}
      <p className="dossier-tier-search-status" id={statusId} role="status">
        {status}
      </p>
      {view.characters.length > 0 ? (
        <ul
          aria-label={`${raidName} search by character`}
          className="dossier-tier-search-characters"
        >
          {view.characters.map((character, index) => (
            <li key={`${character.name}-${index}`}>
              <span className="dossier-tier-search-character">
                {character.name}
              </span>
              : {character.status}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
