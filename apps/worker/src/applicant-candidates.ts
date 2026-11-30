import {
  applicantRaiderIoHosts,
  applicantWarcraftLogsHosts,
  parseApplicantCharacterUrl,
  parseWarcraftLogsCharacterIdUrl,
  type CharacterKey
} from "@slashwho/domain";
import { characterIdentity, numericIdentity } from "./applicant-identity";

export type ApplicantCandidate =
  | { identity: string; kind: "character"; key: CharacterKey; url: string }
  | { identity: string; kind: "warcraftlogs_id"; id: number; url: string };

export type CandidateParse = {
  candidates: ApplicantCandidate[];
  invalid: number;
  truncated: boolean;
};

/**
 * Bump whenever what `parseApplicantCandidates` accepts changes. The watcher
 * re-baselines on a new version, so responses a new parser can read for the
 * first time are not announced as new applicants.
 */
export const applicantParserVersion = 3;

/**
 * A parser change that only adds hosts can recover the responses the previous
 * version skipped, instead of absorbing them into the re-baseline. It applies
 * once: on the first poll under the new version, and only when the stored
 * version is `fromVersion`. A link is recovered when only `addedHosts` made it
 * readable and its response's Forms serial is above `afterSerial`; anything
 * older is re-baselined as before.
 */
export type ApplicantParserRecovery = {
  fromVersion: number;
  afterSerial: number;
  addedHosts: readonly string[];
};

/**
 * Version 3 (#933) added `raiderio.com`, `www.raiderio.com`, `www.raider.io`
 * and bare `warcraftlogs.com`. Raider.IO links on `raiderio.com` began
 * arriving on 2026-11-26 and were skipped until this version, so responses
 * from 2026-11-26 00:00 sheet time (serial 46352) on are recovered.
 */
export const applicantParserRecovery: ApplicantParserRecovery = {
  fromVersion: 2,
  afterSerial: 46_352,
  addedHosts: [
    "www.raider.io",
    "raiderio.com",
    "www.raiderio.com",
    "warcraftlogs.com"
  ]
};

const acceptedHosts: readonly string[] = [
  ...applicantRaiderIoHosts,
  ...applicantWarcraftLogsHosts
];

const maxCellLength = 4096;
const urlPattern = /https:\/\/[^\s<>"'`]+/gi;

/**
 * Only literal, recognized HTTPS character links leave this parser. `ignoreHosts`
 * reads the cell as a parser without those hosts would have.
 */
export function parseApplicantCandidates(
  value: unknown,
  ignoreHosts: readonly string[] = []
): CandidateParse {
  if (typeof value !== "string")
    return { candidates: [], invalid: 0, truncated: false };
  const truncated = value.length > maxCellLength;
  const text = value.slice(0, maxCellLength);
  const candidates: ApplicantCandidate[] = [];
  const seen = new Set<string>();
  let invalid = 0;
  for (const match of text.matchAll(urlPattern)) {
    const literal = match[0].replace(/[),.;!?\]}]+$/g, "");
    let url: URL;
    try {
      url = new URL(literal);
    } catch {
      invalid += 1;
      continue;
    }
    if (
      !acceptedHosts.includes(url.hostname) ||
      ignoreHosts.includes(url.hostname)
    )
      continue;
    url.search = "";
    url.hash = "";
    const clean = url.toString().replace(/\/$/, "");
    const id = parseWarcraftLogsCharacterIdUrl(clean);
    if (id !== undefined) {
      const identity = numericIdentity(id);
      if (!seen.has(identity))
        candidates.push({ identity, kind: "warcraftlogs_id", id, url: clean });
      seen.add(identity);
      continue;
    }
    try {
      const key = parseApplicantCharacterUrl(clean);
      const identity = characterIdentity(key);
      if (!seen.has(identity))
        candidates.push({ identity, kind: "character", key, url: clean });
      seen.add(identity);
    } catch {
      // Report links and other WCL paths are unrelated, not malformed applicants.
      if (/^\/characters?\//.test(url.pathname)) invalid += 1;
    }
  }
  return { candidates, invalid, truncated };
}
