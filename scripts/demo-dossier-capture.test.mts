import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  ApplicantDossier,
  DossierBossEvidence
} from "@slashwho/contracts";
import { expect, it, vi } from "vitest";

import { captureDemoDossier } from "./demo-dossier-capture.mts";

const source = new URL(
  "https://demo-source.invalid/api/dossiers/eu/silvermoon/ryii"
);
const outputs = { dossier: "dossier.json", evidence: "evidence.json" };
const character = { region: "eu", realm: "silvermoon", name: "ryii" } as const;

/** The committed capture with one wiped boss, at the version given. */
async function dossierAt(publishedVersion: string): Promise<ApplicantDossier> {
  const fixture = JSON.parse(
    await readFile(
      resolve(
        import.meta.dirname,
        "../apps/web/src/app/demo/ryii-dossier.json"
      ),
      "utf8"
    )
  ) as ApplicantDossier;
  const wipe = {
    attemptedAt: "2026-08-30T21:00:00.000Z",
    reportUrl: "https://www.warcraftlogs.com/reports/AbCdEf123456#fight=1",
    characters: [character]
  };
  return {
    ...fixture,
    publishedVersion,
    raids: [
      {
        raidId: "1",
        raidName: "Demo Raid",
        imageUrl: null,
        cuttingEdge: null,
        bosses: [
          {
            bossId: "2",
            bossName: "Demo Boss",
            bossOrder: 1,
            imageUrl: null,
            state: "wipe",
            wipe,
            latestWipes: [wipe]
          },
          {
            bossId: "3",
            bossName: "Unseen Boss",
            bossOrder: 2,
            imageUrl: null,
            state: "no_logs"
          }
        ]
      }
    ]
  };
}

function evidenceAt(
  publishedVersion: string,
  uploaders: readonly string[]
): DossierBossEvidence {
  return {
    publishedVersion,
    kills: [],
    wipes: uploaders.map((uploader, index) => ({
      attemptedAt: "2026-08-30T21:00:00.000Z",
      reportUrl: `https://www.warcraftlogs.com/reports/AbCdEf12345${index}#fight=1`,
      source: "personal_log",
      uploader,
      guild: null,
      characters: [character]
    }))
  };
}

const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

async function capture(answers: readonly Response[]) {
  const written: Record<string, string> = {};
  const fetchSource = vi.fn<typeof fetch>();
  for (const response of answers) fetchSource.mockResolvedValueOnce(response);
  await captureDemoDossier(source, outputs, {
    fetch: fetchSource,
    mkdir: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn(async (path, data) => {
      written[String(path)] = String(data);
    }) as never
  });
  return {
    written,
    asked: fetchSource.mock.calls.map(([url]) => String(url))
  };
}

it("redacts padded email uploaders while preserving public uploader labels", async () => {
  // Break caught: a live report uploader can be an email address padded with
  // whitespace; capturing it would publish a personal identity in `/demo`.
  const { written } = await capture([
    answer(await dossierAt("v1")),
    answer(evidenceAt("v1", [" someone@example.test ", "Lflilkitty"]))
  ]);

  const evidence = JSON.parse(written["evidence.json"]!) as Record<
    string,
    Record<string, DossierBossEvidence>
  >;
  expect(evidence["1"]!["2"]!.wipes.map((wipe) => wipe.uploader)).toEqual([
    null,
    "Lflilkitty"
  ]);
});

it("captures the evidence of each boss that has any, minified", async () => {
  const { written, asked } = await capture([
    answer(await dossierAt("v1")),
    answer(evidenceAt("v1", ["laotl"]))
  ]);

  expect(asked).toEqual([
    source.href,
    `${source.href}/raids/1/bosses/2?version=v1`
  ]);
  for (const output of Object.values(outputs))
    expect(written[output]!.trimEnd()).not.toContain("\n");
});

it("starts again when evidence is published during the capture", async () => {
  // Break caught: a capture whose panels belong to another version than its
  // dossier, which the page refuses to show.
  const stale = answer({ error: { code: "dossier_version_stale" } }, 409);
  const { written } = await capture([
    answer(await dossierAt("v1")),
    stale,
    answer(await dossierAt("v2")),
    answer(evidenceAt("v2", ["laotl"]))
  ]);

  expect(JSON.parse(written["dossier.json"]!)).toMatchObject({
    publishedVersion: "v2"
  });
  expect(JSON.parse(written["evidence.json"]!)).toMatchObject({
    1: { 2: { publishedVersion: "v2" } }
  });
});
