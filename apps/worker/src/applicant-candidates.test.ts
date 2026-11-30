import { expect, it } from "vitest";
import {
  applicantParserRecovery,
  applicantParserVersion,
  parseApplicantCandidates
} from "./applicant-candidates";

it("extracts distinct supported characters and ignores unrelated links", () => {
  const result = parseApplicantCandidates(
    "(https://raider.io/characters/eu/example/aria?view=1), https://www.warcraftlogs.com/character/eu/example/aria#latest https://www.warcraftlogs.com/character/id/42. https://www.warcraftlogs.com/reports/abc"
  );
  expect(result.candidates.map((candidate) => candidate.identity)).toEqual([
    'character:["eu","example","aria"]',
    "warcraftlogs_id:42"
  ]);
  expect(result.invalid).toBe(0);
});

it("bounds parsing and never returns raw text", () => {
  const result = parseApplicantCandidates("private answer ".repeat(400));
  expect(result).toEqual({ candidates: [], invalid: 0, truncated: true });
});

it("finds supported links after sixteen unrelated or duplicate URLs", () => {
  const unrelated = Array.from(
    { length: 17 },
    () => "https://www.warcraftlogs.com/reports/abc"
  );
  const result = parseApplicantCandidates(
    [...unrelated, "https://raider.io/characters/eu/example/late"].join(" ")
  );
  expect(result.candidates.map((candidate) => candidate.identity)).toEqual([
    'character:["eu","example","late"]'
  ]);
  expect(result.truncated).toBe(false);
});

it("accepts an accented Raider.IO realm as the character on Blizzard's slug", () => {
  const result = parseApplicantCandidates(
    "https://raider.io/characters/eu/aggra-portugu%C3%AAs/Aria https://www.warcraftlogs.com/character/eu/aggra-portugues/aria"
  );
  expect(result.candidates.map((candidate) => candidate.identity)).toEqual([
    'character:["eu","aggra-portugues","aria"]'
  ]);
  expect(result.invalid).toBe(0);
});

const corpus = [
  "https://raider.io/characters/eu/example/aria",
  "https://www.warcraftlogs.com/character/eu/example/aria",
  "https://www.warcraftlogs.com/character/id/42",
  "HTTPS://RAIDER.IO/characters/EU/Example/Aria",
  "https://raider.io/characters/eu/aggra-portugu%C3%AAs/Aria",
  "https://www.warcraftlogs.com/character/eu/pozzo-delleternit%C3%A0/aria",
  "https://raider.io/characters/eu/%D0%B3%D0%BE%D1%80/aria",
  "https://raider.io/characters/xx/example/aria",
  "https://raider.io/characters/eu/example/ariahttps://raider.io/characters/eu/example/bela",
  "https://www.warcraftlogs.com/reports/abc",
  "https://example.com/characters/eu/example/aria",
  "https://raiderio.com/characters/eu/example/aria",
  "https://www.raiderio.com/characters/eu/example/aria",
  "https://www.raider.io/characters/eu/example/aria",
  "https://warcraftlogs.com/character/eu/example/aria",
  "https://warcraftlogs.com/character/id/42"
];

/**
 * What each parser version made of the corpus. A change here changes what the
 * watcher counts, and a rising count is an alert: add a new version rather
 * than editing the current one, so the watcher re-baselines on deploy.
 */
const outcomesByVersion: Record<number, string[]> = {
  1: [
    'character:["eu","example","aria"]',
    'character:["eu","example","aria"]',
    "warcraftlogs_id:42",
    'character:["eu","example","aria"]',
    "invalid",
    "invalid",
    "invalid",
    "invalid",
    "invalid",
    "ignored",
    "ignored",
    "ignored",
    "ignored",
    "ignored",
    "ignored",
    "ignored"
  ],
  2: [
    'character:["eu","example","aria"]',
    'character:["eu","example","aria"]',
    "warcraftlogs_id:42",
    'character:["eu","example","aria"]',
    'character:["eu","aggra-portugues","aria"]',
    'character:["eu","pozzo-delleternita","aria"]',
    "invalid",
    "invalid",
    "invalid",
    "ignored",
    "ignored",
    "ignored",
    "ignored",
    "ignored",
    "ignored",
    "ignored"
  ],
  3: [
    'character:["eu","example","aria"]',
    'character:["eu","example","aria"]',
    "warcraftlogs_id:42",
    'character:["eu","example","aria"]',
    'character:["eu","aggra-portugues","aria"]',
    'character:["eu","pozzo-delleternita","aria"]',
    "invalid",
    "invalid",
    "invalid",
    "ignored",
    "ignored",
    'character:["eu","example","aria"]',
    'character:["eu","example","aria"]',
    'character:["eu","example","aria"]',
    'character:["eu","example","aria"]',
    "warcraftlogs_id:42"
  ]
};

it("changes what it accepts only under a new parser version", () => {
  const outcomes = corpus.map((cell) => {
    const result = parseApplicantCandidates(cell);
    return (
      result.candidates[0]?.identity ??
      (result.invalid > 0 ? "invalid" : "ignored")
    );
  });
  expect(outcomes).toEqual(outcomesByVersion[applicantParserVersion]);
});

it.each([
  "https://raider.io/characters/eu/example/Aria",
  "https://www.raider.io/characters/eu/example/Aria",
  "https://raiderio.com/characters/eu/example/Aria",
  "https://www.raiderio.com/characters/eu/example/Aria/",
  "https://www.warcraftlogs.com/character/eu/example/Aria",
  "https://warcraftlogs.com/character/eu/example/Aria"
])("reads %s as the same identity as its canonical link", (cell) => {
  expect(parseApplicantCandidates(cell)).toEqual({
    candidates: [
      expect.objectContaining({ identity: 'character:["eu","example","aria"]' })
    ],
    invalid: 0,
    truncated: false
  });
});

it("counts a character once when one response links it on two hosts", () => {
  const result = parseApplicantCandidates(
    "https://raiderio.com/characters/eu/example/aria https://raider.io/characters/eu/example/aria"
  );
  expect(result.candidates.map((candidate) => candidate.identity)).toEqual([
    'character:["eu","example","aria"]'
  ]);
});

it("reads a cell as the previous version did when the added hosts are ignored", () => {
  const cell =
    "https://raiderio.com/characters/eu/example/aria https://warcraftlogs.com/character/id/42 https://raider.io/characters/eu/example/bela";
  expect(
    parseApplicantCandidates(
      cell,
      applicantParserRecovery.addedHosts
    ).candidates.map((candidate) => candidate.identity)
  ).toEqual(['character:["eu","example","bela"]']);
});

it("recovers only links the previous version ignored and this one reads", () => {
  expect(applicantParserRecovery.fromVersion).toBe(applicantParserVersion - 1);
  const before = outcomesByVersion[applicantParserRecovery.fromVersion]!;
  const now = outcomesByVersion[applicantParserVersion]!;
  for (const host of applicantParserRecovery.addedHosts) {
    const indexes = corpus.flatMap((cell, index) =>
      new URL(cell).hostname === host ? [index] : []
    );
    expect(indexes.length).toBeGreaterThan(0);
    for (const index of indexes) {
      expect(before[index]).toBe("ignored");
      expect(now[index]).not.toBe("ignored");
    }
  }
});
