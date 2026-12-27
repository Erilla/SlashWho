// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CharacterKey } from "@slashwho/contracts";
import type { ReactElement } from "react";

import { compactDossierWipes, type ApplicantDossier } from "@slashwho/domain";
import { DossierCharacterProvider } from "./dossier-character-name";
import { DossierRaidList } from "./dossier-raid-list";
import type { BossEvidenceState } from "../lib/boss-evidence-store";
import {
  AssembledRaidList,
  readRaids,
  type AssembledRaid
} from "../test-support/assembled-raid-list";

const ryii: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "ryii"
};
const ryalts: CharacterKey = {
  region: "eu",
  realm: "draenor",
  name: "ryalts"
};
const knownCharacters = [
  {
    key: ryii,
    displayName: "Ryii",
    className: "Mage",
    raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryii",
    source: "submitted" as const
  },
  {
    key: ryalts,
    displayName: "Ryalts",
    className: "Priest",
    raiderIoUrl: "https://raider.io/characters/eu/draenor/ryalts",
    source: "fingerprint_derived" as const
  }
];

function renderWithDossierCharacters(ui: ReactElement) {
  return render(
    <DossierCharacterProvider characters={knownCharacters}>
      {ui}
    </DossierCharacterProvider>
  );
}

const boss = {
  bossId: "2602",
  bossName: "Queen Ansurek",
  bossOrder: 8,
  imageUrl: null,
  state: "kill" as const,
  firstKill: {
    killedAt: "2025-01-14T20:30:00.000Z",
    guild: null,
    historicWorldRank: null,
    reportUrl: null,
    characters: [ryii],
    parses: []
  },
  bestParses: []
};

afterEach(cleanup);

it("shows the grouped rank and keeps distinct reports in a click-only menu", async () => {
  const reportUrls = [
    "https://www.warcraftlogs.com/reports/one#fight=1",
    "https://www.warcraftlogs.com/reports/two#fight=2"
  ];
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={[
        {
          raidId: "1320",
          raidName: "The Venomous Abyss",
          imageUrl: null,
          cuttingEdge: null,
          bosses: [
            {
              ...boss,
              bossName: "Nek'zali the Soulcoiler",
              imageUrl: null,
              firstKill: {
                ...boss.firstKill,
                historicWorldRank: 48,
                guild: { name: "Rancour", region: "eu", realm: "draenor" },
                reportUrl: reportUrls[0]!,
                reportUrls
              }
            }
          ]
        }
      ]}
    />
  );
  expect(screen.getByText("World #48")).toBeVisible();
  fireEvent.click(screen.getByText("View kill evidence"));
  const trigger = screen.getByRole("button", {
    name: "Choose from 2 kill reports"
  });
  expect(trigger).toHaveAccessibleDescription("2 reports found");
  await userEvent.click(trigger);

  const links = within(
    screen.getByRole("list", { name: "Kill reports" })
  ).getAllByRole("link");
  expect(links.map((link) => link.getAttribute("href"))).toEqual(reportUrls);
  expect(
    screen.getByRole("link", {
      name: "Rancour — Guild log uploaded by Unknown uploader"
    })
  ).toBeVisible();
  expect(
    screen.getByRole("link", { name: "Unknown uploader, personal log" })
  ).toBeVisible();
  for (const link of links) {
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  }
  expect(screen.getAllByText("First kill")).toHaveLength(1);
});

it("opens duplicate kill reports on hover with guild and uploader labels", () => {
  const reportUrls = [
    "https://www.warcraftlogs.com/reports/personal#fight=1",
    "https://www.warcraftlogs.com/reports/guild#fight=2",
    "https://www.warcraftlogs.com/reports/personal-two#fight=3"
  ];
  const raids = [
    {
      raidId: "menu-raid",
      raidName: "Menu Raid",
      imageUrl: null,
      cuttingEdge: null,
      bosses: [
        {
          ...boss,
          firstKill: {
            ...boss.firstKill,
            reportUrl: reportUrls[1]!,
            reportUrls,
            reports: [
              {
                reportUrl: reportUrls[0]!,
                source: "personal_log",
                uploader: "Ryiislogs",
                guild: null
              },
              {
                reportUrl: reportUrls[1]!,
                source: "guild_log",
                uploader: "Dorian",
                guild: { name: "Rancour", region: "eu", realm: "draenor" }
              },
              {
                reportUrl: reportUrls[2]!,
                source: "personal_log",
                uploader: "Varod",
                guild: null
              }
            ]
          }
        }
      ]
    }
  ] as unknown as AssembledRaid[];

  renderWithDossierCharacters(<AssembledRaidList raids={raids} />);
  fireEvent.click(screen.getByText("View kill evidence"));

  const trigger = screen.getByRole("button", {
    name: "Choose from 3 kill reports"
  });
  expect(trigger).toHaveAccessibleDescription("3 reports found");
  expect(
    screen.queryByRole("link", { name: /guild log/i })
  ).not.toBeInTheDocument();

  fireEvent.pointerEnter(trigger);

  expect(
    within(screen.getByRole("list", { name: "Kill reports" }))
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"))
  ).toEqual([reportUrls[1], reportUrls[0], reportUrls[2]]);
  expect(
    screen.getByRole("link", {
      name: "Rancour — Guild log uploaded by Dorian"
    })
  ).toBeVisible();
  expect(
    screen.getByRole("link", { name: "Ryiislogs, personal log" })
  ).toBeVisible();
});

it("opens duplicate wipe reports on hover with guild and uploader labels", () => {
  const reportUrls = [
    "https://www.warcraftlogs.com/reports/personal-wipe#fight=1",
    "https://www.warcraftlogs.com/reports/guild-wipe#fight=2",
    "https://www.warcraftlogs.com/reports/personal-wipe-two#fight=3"
  ];
  const raids = [
    {
      raidId: "wipe-menu-raid",
      raidName: "Wipe Menu Raid",
      imageUrl: null,
      cuttingEdge: null,
      bosses: [
        {
          bossId: "wipe-menu-boss",
          bossName: "Wipe Menu Boss",
          bossOrder: 1,
          imageUrl: null,
          state: "wipe",
          wipe: {
            attemptedAt: "2025-02-14T20:30:00.000Z",
            reportUrl: reportUrls[1],
            source: "guild_log",
            uploader: "Dorian",
            guild: { name: "Rancour", region: "eu", realm: "draenor" },
            characters: [ryii]
          },
          wipes: [
            {
              attemptedAt: "2025-02-14T20:30:00.000Z",
              reportUrl: reportUrls[0],
              source: "personal_log",
              uploader: "Ryiislogs",
              guild: null,
              characters: [ryii]
            },
            {
              attemptedAt: "2025-02-14T20:30:00.000Z",
              reportUrl: reportUrls[1],
              source: "guild_log",
              uploader: "Dorian",
              guild: { name: "Rancour", region: "eu", realm: "draenor" },
              characters: [ryii]
            },
            {
              attemptedAt: "2025-02-14T20:30:00.000Z",
              reportUrl: reportUrls[2],
              source: "personal_log",
              uploader: "Varod",
              guild: null,
              characters: [ryii]
            }
          ]
        }
      ]
    }
  ] as unknown as AssembledRaid[];

  renderWithDossierCharacters(<AssembledRaidList raids={raids} />);
  fireEvent.click(screen.getByText("View wipe evidence"));

  const trigger = screen.getByRole("button", {
    name: "Choose from 3 wipe reports"
  });
  expect(trigger).toHaveAccessibleDescription("3 reports found");
  expect(
    screen.queryByRole("link", { name: /guild log/i })
  ).not.toBeInTheDocument();

  fireEvent.pointerEnter(trigger);

  expect(
    within(screen.getByRole("list", { name: "Wipe reports" }))
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"))
  ).toEqual([reportUrls[1], reportUrls[0], reportUrls[2]]);
  expect(
    screen.getByRole("link", {
      name: "Rancour — Guild log uploaded by Dorian"
    })
  ).toBeVisible();
  expect(
    screen.getByRole("link", { name: "Ryiislogs, personal log" })
  ).toBeVisible();
});

it("renders guild attribution as a concise value with an accessible label", async () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "guild-label",
            raidName: "Guild Label Raid",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              {
                ...boss,
                firstKill: {
                  ...boss.firstKill,
                  guild: { name: "Rancour", region: "eu", realm: "Draenor" }
                },
                firstKills: [
                  {
                    ...boss.firstKill,
                    guild: { name: "Rancour", region: "eu", realm: "Draenor" }
                  },
                  {
                    ...boss.firstKill,
                    killedAt: "2025-02-14T20:30:00.000Z",
                    guild: null
                  }
                ]
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  await userEvent.setup().click(screen.getByText("View kill evidence"));

  const evidence = screen.getByRole("region", { name: "Kill evidence" });
  const guildValues = within(evidence)
    .getAllByText("Guild", { selector: "dt" })
    .map((label) => label.parentElement?.querySelector("dd"));

  expect(guildValues[0]).toHaveTextContent(/^Rancour · Draenor$/);
  expect(guildValues[1]).toHaveTextContent(/^—$/);
  expect(guildValues[0]).not.toHaveTextContent(/^Guild:/);
  expect(guildValues[1]).not.toHaveTextContent(/^Guild:/);
  expect(
    within(evidence).getAllByText("Guild", { selector: "dt" })
  ).toHaveLength(2);
});

it("colours kill report controls green and wipe report controls grey", async () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "report-colours",
            raidName: "Report Colours Raid",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              {
                ...boss,
                firstKill: {
                  ...boss.firstKill,
                  reportUrl: "https://www.warcraftlogs.com/reports/kill#fight=1"
                },
                firstKills: [
                  {
                    ...boss.firstKill,
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/kill#fight=1"
                  },
                  {
                    ...boss.firstKill,
                    killedAt: "2025-02-14T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/kill-later#fight=3"
                  }
                ],
                wipes: [
                  {
                    attemptedAt: "2025-01-13T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/wipe#fight=2",
                    characters: [ryii]
                  }
                ]
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  await userEvent.setup().click(screen.getByText("View kill evidence"));

  expect(
    screen
      .getAllByRole("link", {
        name: "View Warcraft Logs report (opens in a new tab)"
      })
      .every((link) =>
        link.classList.contains("upstream-icon-link--evidence-kill")
      )
  ).toBe(true);
  expect(
    screen.getByRole("link", {
      name: "View Warcraft Logs wipe report (opens in a new tab)"
    })
  ).toHaveClass("upstream-icon-link--evidence-wipe");
});

it("renders raid artwork as a decorative banner behind the real heading", () => {
  // Break caught: raid artwork could be announced as a duplicate identifier
  // or regress to a thumbnail that does not frame the section heading.
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "1273",
            raidName: "Nerub-ar Palace",
            imageUrl: "https://render.example/raids/nerub-ar.jpg",
            cuttingEdge: null,
            bosses: [
              {
                ...boss,
                imageUrl: "https://render.example/bosses/ansurek.jpg"
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  const heading = screen.getByRole("heading", {
    level: 3,
    name: "Nerub-ar Palace"
  });
  const artwork = heading.querySelector("img");

  expect(artwork).toHaveAttribute("alt", "");
  expect(artwork).toHaveAttribute("aria-hidden", "true");
  expect(artwork).toHaveAttribute(
    "src",
    "https://render.example/raids/nerub-ar.jpg"
  );
  expect(screen.getByAltText("Queen Ansurek artwork")).toHaveAttribute(
    "src",
    "https://render.example/bosses/ansurek.jpg"
  );
});

it("offers every tier a search, and none where the dossier is read-only", async () => {
  // #435: a reviewer looking at a thin tier -- including one with no logs at
  // all -- can ask for a deeper look at that tier alone.
  const raids = [
    {
      raidId: "1273",
      raidName: "Nerub-ar Palace",
      imageUrl: null,
      cuttingEdge: null,
      bosses: [boss]
    },
    {
      raidId: "1179",
      raidName: "The Eternal Palace",
      imageUrl: null,
      cuttingEdge: null,
      bosses: [{ ...boss, bossId: "2299", state: "no_logs" as const }],
      tierSearch: {
        state: "running" as const,
        searchedAt: "2026-09-23T06:00:00.000Z",
        searchableAgainAt: "2026-09-24T06:00:00.000Z",
        characters: [
          {
            key: { region: "eu", realm: "silvermoon", name: "ryii" },
            displayName: "Ryii",
            state: "running" as const,
            searchedAt: "2026-09-23T06:00:00.000Z",
            searchableAgainAt: "2026-09-24T06:00:00.000Z"
          }
        ]
      }
    }
  ] as AssembledRaid[];
  const onSearchTier = vi.fn().mockResolvedValue({
    state: "queued",
    searchableAgainAt: null,
    characters: []
  });
  const view = renderWithDossierCharacters(
    <AssembledRaidList onSearchTier={onSearchTier} raids={raids} />
  );

  await userEvent.click(
    screen.getByRole("button", {
      name: "Search guild logs for Nerub-ar Palace"
    })
  );
  expect(onSearchTier).toHaveBeenCalledWith("1273");
  expect(
    screen.getByRole("button", {
      name: "Search guild logs for The Eternal Palace"
    })
  ).toHaveTextContent("Searching…");

  view.unmount();
  renderWithDossierCharacters(<AssembledRaidList raids={raids} />);
  expect(
    screen.queryByRole("button", { name: /search guild logs/i })
  ).toBeNull();
});

it("keeps the raid heading visible when its banner artwork fails to load", () => {
  // Break caught: a failed Blizzard image request could leave a broken-image
  // marker over the raid name instead of the text-first fallback.
  const view = renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "1273",
            raidName: "Nerub-ar Palace",
            imageUrl: "https://render.example/raids/missing.jpg",
            cuttingEdge: null,
            bosses: [{ ...boss, imageUrl: null }]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  const heading = screen.getByRole("heading", {
    level: 3,
    name: "Nerub-ar Palace"
  });
  const artwork = heading.querySelector("img");

  expect(artwork).not.toBeNull();
  fireEvent.error(artwork!);
  expect(artwork).toHaveAttribute("hidden");
  expect(heading).toBeVisible();

  view.rerender(
    <DossierCharacterProvider characters={knownCharacters}>
      <AssembledRaidList
        raids={
          [
            {
              raidId: "1273",
              raidName: "Nerub-ar Palace",
              imageUrl: "https://render.example/raids/recovered.jpg",
              cuttingEdge: null,
              bosses: [{ ...boss, imageUrl: null }]
            }
          ] satisfies AssembledRaid[]
        }
      />
    </DossierCharacterProvider>
  );
  const recoveredArtwork = heading.querySelector("img");
  fireEvent.load(recoveredArtwork!);
  expect(recoveredArtwork).not.toHaveAttribute("hidden");
});

it("renders boss artwork at the enlarged intrinsic size", () => {
  // Break caught: artwork without intrinsic dimensions reserves no space, so
  // the boss name and evidence state shift as each image arrives.
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "1273",
            raidName: "Nerub-ar Palace",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              { ...boss, imageUrl: "https://render.example/bosses/ansurek.jpg" }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  const artwork = screen.getByRole("img", { name: "Queen Ansurek artwork" });
  expect(artwork).toHaveAttribute("width", "112");
  expect(artwork).toHaveAttribute("height", "112");
});

it("falls back to the placeholder when boss artwork fails to load", () => {
  // Break caught: a Blizzard render that 404s left a broken-image marker
  // beside the boss name, and hiding it collapsed the heading alignment.
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "1273",
            raidName: "Nerub-ar Palace",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              { ...boss, imageUrl: "https://render.example/bosses/missing.jpg" }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  const artwork = screen.getByRole("img", { name: "Queen Ansurek artwork" });
  expect(artwork.tagName).toBe("IMG");

  fireEvent.error(artwork);

  const fallback = screen.getByRole("img", { name: "Queen Ansurek artwork" });
  expect(fallback.tagName).toBe("svg");
  expect(fallback).toHaveClass("dossier-boss-artwork");
  expect(screen.queryByRole("img", { name: "" })).not.toBeInTheDocument();
  expect(screen.getByText("Queen Ansurek")).toBeVisible();
});

it("shows the placeholder when a boss has no catalogued artwork", () => {
  // Break caught: bosses missing upstream artwork must keep the same framed
  // slot so the evidence rows stay aligned down the raid.
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "1273",
            raidName: "Nerub-ar Palace",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [{ ...boss, imageUrl: null }]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  const fallback = screen.getByRole("img", { name: "Queen Ansurek artwork" });
  expect(fallback.tagName).toBe("svg");
  expect(fallback).toHaveClass("dossier-boss-artwork");
});

it("keeps a text-first raid heading when official artwork is unavailable", () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "unmapped",
            raidName: "Unmapped raid",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [{ ...boss, imageUrl: null }]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  expect(
    screen.queryByRole("img", { name: "Unmapped raid artwork" })
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("heading", { level: 3, name: "Unmapped raid" })
  ).toBeVisible();
  expect(
    screen.getByRole("img", { name: "Queen Ansurek artwork" })
  ).toBeVisible();
  expect(screen.getByText("Queen Ansurek")).toBeVisible();
});

it("orders equal-timestamp kill evidence by report URL", async () => {
  const tieB = {
    ...boss.firstKill,
    killedAt: "2025-01-14T20:30:00.000Z",
    reportUrl: "https://www.warcraftlogs.com/reports/tie-b#fight=1"
  };
  const tieA = {
    ...boss.firstKill,
    killedAt: "2025-01-14T20:30:00.000Z",
    reportUrl: "https://www.warcraftlogs.com/reports/tie-a#fight=1"
  };

  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "tie-order",
            raidName: "Tie Order Raid",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [{ ...boss, firstKill: tieB, firstKills: [tieB, tieA] }]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  await userEvent.setup().click(screen.getByText("View kill evidence"));
  expect(
    within(screen.getByRole("region", { name: "Kill evidence" }))
      .getAllByRole("link", { name: /View Warcraft Logs report/ })
      .map((link) => link.getAttribute("href"))
  ).toEqual([
    "https://www.warcraftlogs.com/reports/tie-a#fight=1",
    "https://www.warcraftlogs.com/reports/tie-b#fight=1"
  ]);
});

it("uses the earliest sorted kill for the boss summary", () => {
  const earliest = {
    ...boss.firstKill,
    killedAt: "2025-01-14T20:30:00.000Z",
    historicWorldRank: 2,
    reportUrl: "https://www.warcraftlogs.com/reports/earliest#fight=1"
  };
  const latest = {
    ...boss.firstKill,
    killedAt: "2025-02-14T20:30:00.000Z",
    historicWorldRank: 99,
    reportUrl: "https://www.warcraftlogs.com/reports/latest#fight=2"
  };

  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "summary-order",
            raidName: "Summary Order Raid",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              { ...boss, firstKill: latest, firstKills: [latest, earliest] }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  expect(
    screen.getByText(
      (_, element) =>
        !!element?.classList.contains("dossier-boss-first-kill") &&
        !!element.textContent?.includes("14 Jan 2025")
    )
  ).toBeVisible();
  expect(screen.getByText("World #2")).toBeVisible();
});

it("keeps the chronological first-kill summary coherent while listing events oldest first", async () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "1273",
            raidName: "Nerub-ar Palace",
            imageUrl: null,
            cuttingEdge: true,
            bosses: [
              {
                ...boss,
                imageUrl: null,
                firstKill: {
                  killedAt: "2025-01-14T20:30:00.000Z",
                  guild: {
                    name: "Earliest",
                    region: "eu",
                    realm: "Silvermoon"
                  },
                  historicWorldRank: 2,
                  reportUrl:
                    "https://www.warcraftlogs.com/reports/first#fight=8",
                  characters: [ryii],
                  parses: [
                    {
                      character: "Ryii",
                      damage: {
                        state: "available",
                        percentile: 77,
                        reportUrl:
                          "https://www.warcraftlogs.com/reports/first#fight=8"
                      },
                      healing: { state: "not_applicable" },
                      bossDamage: { state: "unavailable" }
                    }
                  ]
                },
                firstKills: [
                  {
                    killedAt: "2025-02-14T20:30:00.000Z",
                    guild: {
                      name: "Method",
                      region: "eu",
                      realm: "Tarren Mill"
                    },
                    historicWorldRank: null,
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/second#fight=9",
                    characters: [ryalts],
                    parses: [
                      {
                        character: "Ryalts",
                        damage: {
                          state: "available",
                          percentile: 99,
                          reportUrl:
                            "https://www.warcraftlogs.com/reports/second#fight=9"
                        },
                        healing: { state: "not_applicable" },
                        bossDamage: { state: "unavailable" }
                      }
                    ]
                  },
                  {
                    killedAt: "2025-01-14T20:30:00.000Z",
                    guild: {
                      name: "Method",
                      region: "eu",
                      realm: "Tarren Mill"
                    },
                    historicWorldRank: 2,
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/first#fight=8",
                    characters: [ryii],
                    parses: [
                      {
                        character: "Ryii",
                        damage: {
                          state: "available",
                          percentile: 77,
                          reportUrl:
                            "https://www.warcraftlogs.com/reports/first#fight=8"
                        },
                        healing: { state: "not_applicable" },
                        bossDamage: { state: "unavailable" }
                      }
                    ]
                  }
                ],
                bestParses: [
                  {
                    character: "Ryalts",
                    damage: {
                      state: "available",
                      percentile: 99,
                      reportUrl:
                        "https://www.warcraftlogs.com/reports/second#fight=9"
                    },
                    healing: { state: "not_applicable" },
                    bossDamage: { state: "unavailable" }
                  }
                ]
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  const firstKillSummary = screen
    .getByText("Ryii", {
      selector: ".dossier-boss-first-kill .dossier-character-name"
    })
    .closest(".dossier-boss-first-kill");
  expect(firstKillSummary).toHaveTextContent("First kill: 14 Jan 2025 · Ryii");
  expect(screen.getByText("World #2")).toBeVisible();
  const firstKillParses = screen
    .getAllByRole("region", { name: "First kill parses" })
    .find((region) =>
      within(region).queryByRole("link", { name: "Damage 77 percentile" })
    )!;
  expect(
    within(firstKillParses).getByRole("link", {
      name: "Damage 77 percentile"
    })
  ).toHaveAttribute(
    "href",
    "https://www.warcraftlogs.com/reports/first#fight=8"
  );
  expect(
    within(firstKillParses).getByRole("group", { name: "Ryii parses" })
  ).toBeVisible();
  expect(
    within(screen.getByRole("region", { name: "Best parses" })).getByRole(
      "group",
      { name: "Ryalts parses" }
    )
  ).toBeVisible();
  expect(
    within(screen.getByRole("region", { name: "Best parses" })).getByRole(
      "link",
      { name: "Damage 99 percentile" }
    )
  ).toHaveAttribute(
    "href",
    "https://www.warcraftlogs.com/reports/second#fight=9"
  );
  expect(screen.getByText("View kill evidence")).toBeVisible();
  await userEvent.setup().click(screen.getByText("View kill evidence"));
  const killEvidence = screen.getByRole("region", { name: "Kill evidence" });
  expect(
    within(killEvidence).getByRole("group", { name: "Ryii parses" })
  ).toBeVisible();
  expect(screen.getAllByText("First kill")).toHaveLength(1);
  expect(screen.getByText("Kill")).toBeInTheDocument();
  const evidenceRows = screen.getAllByText(/^(First kill|Kill)$/, {
    selector: "dt"
  });
  expect(evidenceRows[0]).toHaveTextContent("First kill");
  expect(evidenceRows[0]?.closest(".dossier-evidence")).toHaveClass(
    "dossier-evidence-first-kill"
  );
  expect(evidenceRows[1]).toHaveTextContent("Kill");
  expect(evidenceRows[1]?.closest(".dossier-evidence")).not.toHaveClass(
    "dossier-evidence-first-kill"
  );
  expect(
    screen.getByRole("region", { hidden: true, name: "Kill evidence" })
  ).toBeInTheDocument();

  const dates = screen
    .getAllByText(/14 (Jan|Feb) 2025/)
    .filter((date) => date.tagName === "TIME");
  expect(dates.map((date) => date.textContent)).toEqual([
    "14 Jan 2025",
    "14 Feb 2025"
  ]);
});

it("lists kill reports before inline wipe reports ordered newest to oldest", async () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "wipe-order",
            raidName: "Wipe Order Raid",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              {
                ...boss,
                wipes: [
                  {
                    attemptedAt: "2025-01-13T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/latest#fight=4",
                    characters: [ryii]
                  },
                  {
                    attemptedAt: "2025-01-12T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/older#fight=2",
                    characters: [ryii]
                  }
                ]
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  await userEvent.setup().click(screen.getByText("View kill evidence"));
  const rows = screen.getAllByText(/First kill|Wipe/, { selector: "dt" });
  expect(rows.map((row) => row.textContent)).toEqual(["First kill"]);
  const reportLinks = screen
    .getByRole("region", { name: "Kill evidence" })
    .querySelectorAll<HTMLAnchorElement>(
      ".dossier-report-links a.upstream-icon-link"
    );
  expect(Array.from(reportLinks).map((link) => link.href)).toEqual([
    "https://www.warcraftlogs.com/reports/latest#fight=4",
    "https://www.warcraftlogs.com/reports/older#fight=2"
  ]);
  expect(reportLinks[0]).toHaveClass("upstream-icon-link--evidence-wipe");
  expect(reportLinks[1]).toHaveClass("upstream-icon-link--evidence-wipe");
  expect(
    screen.getAllByRole("img", { name: "Verified Mythic kill" })
  ).not.toHaveLength(0);
});

it("groups multiple wipes after each corresponding kill report", async () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "grouped-wipes",
            raidName: "Grouped Wipes Raid",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              {
                ...boss,
                firstKill: {
                  ...boss.firstKill,
                  killedAt: "2025-01-10T20:30:00.000Z",
                  reportUrl:
                    "https://www.warcraftlogs.com/reports/first#fight=8"
                },
                firstKills: [
                  {
                    ...boss.firstKill,
                    killedAt: "2025-01-10T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/first#fight=8"
                  },
                  {
                    ...boss.firstKill,
                    killedAt: "2025-01-20T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/second#fight=9"
                  }
                ],
                wipes: [
                  {
                    attemptedAt: "2025-01-19T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/progression#fight=7",
                    characters: [ryii]
                  },
                  {
                    attemptedAt: "2025-01-05T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/early#fight=6",
                    characters: [ryii]
                  },
                  {
                    attemptedAt: "2025-01-19T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/progression#fight=8",
                    characters: [ryii]
                  },
                  {
                    attemptedAt: "2025-01-20T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/second#fight=10",
                    characters: [ryii]
                  }
                ]
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  await userEvent.setup().click(screen.getByText("View kill evidence"));
  const evidence = screen.getByRole("region", {
    name: "Kill evidence"
  });
  const rows = within(evidence).getAllByText(/First kill|Kill|Wipe/, {
    selector: "dt"
  });

  expect(rows.map((row) => row.textContent)).toEqual(["First kill", "Kill"]);
  expect(
    within(evidence).getAllByRole("link", {
      name: "View Warcraft Logs wipe report (opens in a new tab)"
    })
  ).toHaveLength(2);
  const evidenceRows = Array.from(
    evidence.querySelectorAll<HTMLElement>(".dossier-evidence-row")
  );
  expect(
    Array.from(
      evidenceRows[0]!.querySelectorAll<HTMLAnchorElement>(
        ".dossier-report-links a.upstream-icon-link"
      )
    ).map((link) => link.getAttribute("href"))
  ).toEqual([
    "https://www.warcraftlogs.com/reports/first#fight=8",
    "https://www.warcraftlogs.com/reports/early#fight=6"
  ]);
  expect(
    Array.from(
      evidenceRows[1]!.querySelectorAll<HTMLAnchorElement>(
        ".dossier-report-links a.upstream-icon-link"
      )
    ).map((link) => link.getAttribute("href"))
  ).toEqual([
    "https://www.warcraftlogs.com/reports/second#fight=9",
    "https://www.warcraftlogs.com/reports/progression#fight=8"
  ]);
  expect(
    within(evidence).getAllByRole("link", {
      name: "View Warcraft Logs report (opens in a new tab)"
    })
  ).toHaveLength(2);
  expect(
    within(evidence).getAllByRole("link", {
      name: "View Warcraft Logs wipe report (opens in a new tab)"
    })
  ).toHaveLength(2);
  expect(
    within(evidence).getAllByRole("img", { name: "Verified Mythic kill" })
  ).toHaveLength(2);
});

it("renders kill, wipe, no-log, and incomplete states with accessible labels", async () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={[
        {
          raidId: "mixed",
          raidName: "Mixed Evidence Raid",
          imageUrl: null,
          cuttingEdge: null,
          bosses: [
            { ...boss, bossId: "kill", bossOrder: 1 },
            {
              bossId: "wipe",
              bossName: "Wipe Boss",
              bossOrder: 2,
              imageUrl: null,
              state: "wipe",
              wipe: {
                attemptedAt: "2025-02-14T20:30:00.000Z",
                reportUrl: "https://www.warcraftlogs.com/reports/wipe#fight=12",
                characters: [
                  { region: "eu", realm: "silvermoon", name: "ryii" },
                  { region: "eu", realm: "draenor", name: "ryalts" }
                ]
              },
              wipes: [
                {
                  attemptedAt: "2025-02-14T20:30:00.000Z",
                  reportUrl:
                    "https://www.warcraftlogs.com/reports/wipe#fight=12",
                  characters: [
                    { region: "eu", realm: "silvermoon", name: "ryii" },
                    { region: "eu", realm: "draenor", name: "ryalts" }
                  ]
                }
              ]
            },
            {
              bossId: "no-logs",
              bossName: "No Logs Boss",
              bossOrder: 3,
              imageUrl: null,
              state: "no_logs"
            },
            {
              bossId: "incomplete",
              bossName: "Incomplete Boss",
              bossOrder: 4,
              imageUrl: null,
              state: "incomplete"
            }
          ]
        }
      ]}
    />
  );

  expect(
    screen.getAllByRole("img", { name: "Verified Mythic kill" })[0]
  ).toBeVisible();
  expect(
    screen.getAllByRole("img", { name: "Mythic wipe found" })[0]
  ).toBeVisible();
  expect(
    screen.getByRole("img", { name: "No qualifying public logs found" })
  ).toBeVisible();
  expect(
    screen.getByText("No qualifying public logs found", { selector: "p" })
  ).toBeVisible();
  expect(screen.getByText("Evidence incomplete")).toBeVisible();
  expect(
    screen.getByText(
      (_, element) =>
        element?.tagName === "P" &&
        /Wipe found: 14 Feb 2025 · Ryii.*Ryalts/.test(element.textContent ?? "")
    )
  ).toBeVisible();
  await userEvent.setup().click(screen.getByText("View wipe evidence"));
  expect(
    screen.getByRole("link", {
      name: "View Warcraft Logs wipe report (opens in a new tab)"
    })
  ).toHaveAttribute(
    "href",
    "https://www.warcraftlogs.com/reports/wipe#fight=12"
  );
});

it("orders wipe-only evidence newest first with a stable tie-break", async () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "wipe-only-order",
            raidName: "Wipe Only Raid",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              {
                bossId: "wipe-only",
                bossName: "Wipe Only Boss",
                bossOrder: 1,
                imageUrl: null,
                state: "wipe",
                wipe: {
                  attemptedAt: "2025-02-10T20:30:00.000Z",
                  reportUrl:
                    "https://www.warcraftlogs.com/reports/tie-a#fight=1",
                  characters: [ryii]
                },
                wipes: [
                  {
                    attemptedAt: "2025-02-09T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/older#fight=2",
                    characters: [ryii]
                  },
                  {
                    attemptedAt: "2025-02-10T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/tie-b#fight=1",
                    characters: [ryii]
                  },
                  {
                    attemptedAt: "2025-02-10T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/tie-a#fight=1",
                    characters: [ryii]
                  }
                ]
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  await userEvent.setup().click(screen.getByText("View wipe evidence"));
  const evidence = screen.getByRole("region", { name: "Wipe evidence" });
  expect(
    within(evidence).getByRole("link", {
      name: "View Warcraft Logs wipe report (opens in a new tab)"
    })
  ).toHaveAttribute(
    "href",
    "https://www.warcraftlogs.com/reports/older#fight=2"
  );
  await userEvent.click(
    within(evidence).getByRole("button", {
      name: "Choose from 2 wipe reports"
    })
  );
  expect(
    screen
      .getAllByRole("link", { name: /log$/i })
      .map((link) => link.getAttribute("href"))
  ).toEqual([
    "https://www.warcraftlogs.com/reports/tie-b#fight=1",
    "https://www.warcraftlogs.com/reports/tie-a#fight=1"
  ]);
});

it("merges wipe rows on the same date and deduplicates reports", async () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "merged-wipes",
            raidName: "Merged Wipes Raid",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              {
                bossId: "merged-wipe-boss",
                bossName: "Merged Wipe Boss",
                bossOrder: 1,
                imageUrl: null,
                state: "wipe",
                wipe: {
                  attemptedAt: "2025-02-14T20:30:00.000Z",
                  reportUrl:
                    "https://www.warcraftlogs.com/reports/shared#fight=1",
                  characters: [ryii]
                },
                wipes: [
                  {
                    attemptedAt: "2025-02-14T20:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/shared#fight=1",
                    characters: [ryii]
                  },
                  {
                    attemptedAt: "2025-02-14T21:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/shared#fight=2",
                    characters: [ryalts]
                  },
                  {
                    attemptedAt: "2025-02-14T22:30:00.000Z",
                    reportUrl:
                      "https://www.warcraftlogs.com/reports/other#fight=3",
                    characters: [ryii]
                  }
                ]
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  await userEvent.setup().click(screen.getByText("View wipe evidence"));
  const evidence = screen.getByRole("region", { name: "Wipe evidence" });
  expect(evidence.querySelectorAll(".dossier-evidence-row")).toHaveLength(1);
  expect(within(evidence).getByText("14 Feb 2025")).toBeVisible();
  await userEvent.click(
    within(evidence).getByRole("button", {
      name: "Choose from 2 wipe reports"
    })
  );
  expect(
    screen
      .getAllByRole("link", { name: /log$/i })
      .map((link) => link.getAttribute("href"))
  ).toEqual([
    "https://www.warcraftlogs.com/reports/other#fight=3",
    "https://www.warcraftlogs.com/reports/shared#fight=2"
  ]);
  expect(within(evidence).getByText("Ryii")).toBeVisible();
  expect(within(evidence).getByText("Ryalts")).toBeVisible();
});

it("greys out an entire no-log tier as a single explanatory row", () => {
  render(
    <AssembledRaidList
      raids={[
        {
          raidId: "empty-tier",
          raidName: "Empty Tier",
          imageUrl: "https://render.example/raids/empty.jpg",
          cuttingEdge: null,
          bosses: [
            {
              bossId: "one",
              bossName: "First Boss",
              bossOrder: 1,
              imageUrl: null,
              state: "no_logs"
            },
            {
              bossId: "two",
              bossName: "Second Boss",
              bossOrder: 2,
              imageUrl: null,
              state: "no_logs"
            }
          ]
        }
      ]}
    />
  );

  const row = screen.getByRole("group", { name: "Empty Tier evidence" });
  expect(row).toHaveClass("dossier-raid-no-logs");
  expect(
    within(row).getByRole("heading", { name: "Empty Tier" })
  ).toBeVisible();
  expect(within(row).getByText("No logs found")).toBeVisible();
  expect(
    within(row).getByText(
      "No qualifying public logs found; this does not prove no attempt."
    )
  ).toBeVisible();
  expect(within(row).queryByRole("article")).not.toBeInTheDocument();
  expect(
    within(row).queryByAltText("Empty Tier artwork")
  ).not.toBeInTheDocument();
});

it("shows first-kill and best parse summaries before evidence details are opened", () => {
  // Break caught: meaningful parse evidence could be buried behind the
  // disclosure, preventing a reviewer from comparing a boss at a glance.
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "1273",
            raidName: "Nerub-ar Palace",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              {
                ...boss,
                imageUrl: null,
                firstKill: {
                  ...boss.firstKill,
                  parses: [
                    {
                      character: "Ryii",
                      damage: {
                        state: "available",
                        percentile: 87,
                        reportUrl:
                          "https://www.warcraftlogs.com/reports/first#fight=8"
                      },
                      healing: { state: "not_applicable" },
                      bossDamage: { state: "unavailable" }
                    }
                  ]
                },
                bestParses: [
                  {
                    character: "Ryii",
                    damage: {
                      state: "available",
                      percentile: 99.2,
                      reportUrl:
                        "https://www.warcraftlogs.com/reports/best#fight=9"
                    },
                    healing: { state: "not_applicable" },
                    bossDamage: { state: "unavailable" }
                  }
                ]
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  const firstKillParses = screen.getAllByRole("region", {
    name: "First kill parses"
  })[0]!;
  expect(firstKillParses.closest("details")).toBeNull();
  expect(firstKillParses).toBeVisible();
  const bestParses = screen.getByRole("region", {
    name: "Best parses"
  });
  expect(bestParses).toBeVisible();
  expect(
    within(firstKillParses).getByRole("link", {
      name: "Damage 87 percentile"
    })
  ).toHaveAttribute(
    "href",
    "https://www.warcraftlogs.com/reports/first#fight=8"
  );
  expect(
    within(firstKillParses).getByRole("group", { name: "Ryii parses" })
  ).toBeVisible();
  expect(
    within(bestParses).getByRole("link", { name: "Damage 99 percentile" })
  ).toHaveAttribute(
    "href",
    "https://www.warcraftlogs.com/reports/best#fight=9"
  );
  expect(
    within(bestParses).getByRole("group", { name: "Ryii parses" })
  ).toBeVisible();
  expect(
    screen.getByText("View kill evidence").closest("details")
  ).not.toHaveAttribute("open");
  fireEvent.click(screen.getByText("View kill evidence"));
  const eventParses = within(
    screen.getByRole("region", { name: "Kill evidence" })
  ).getByRole("region", { name: "First kill parses" });
  expect(
    within(eventParses).getByRole("link", { name: "Damage 87 percentile" })
  ).toHaveAttribute(
    "href",
    "https://www.warcraftlogs.com/reports/first#fight=8"
  );
  expect(
    within(eventParses).getByRole("group", { name: "Ryii parses" })
  ).toBeVisible();
});

it("lists bosses within a raid last-to-first, with the raid order untouched", () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "1273",
            raidName: "Nerub-ar Palace",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              { ...boss, bossId: "1", bossName: "Ulgrax the Devourer" },
              { ...boss, bossId: "2", bossName: "The Bloodbound Horror" },
              { ...boss, bossId: "3", bossName: "Queen Ansurek" }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  expect(
    screen
      .getAllByRole("group", { name: /evidence$/ })
      .map((group) => group.getAttribute("aria-label"))
  ).toEqual([
    "Queen Ansurek evidence",
    "The Bloodbound Horror evidence",
    "Ulgrax the Devourer evidence"
  ]);
});

function evidenceSeenFor(
  raids: AssembledRaid[],
  summary: string,
  region: string
): string {
  renderWithDossierCharacters(<AssembledRaidList raids={raids} />);
  fireEvent.click(screen.getByText(summary));
  // React's generated ids differ between renders; nothing else may.
  const html = screen
    .getByRole("region", { name: region })
    .innerHTML.replace(/_r_[0-9a-z]+_/g, "_r_id_");
  cleanup();
  return html;
}

function compacted(raids: AssembledRaid[]) {
  return compactDossierWipes({
    raids
  } as unknown as ApplicantDossier).raids as unknown as AssembledRaid[];
}

const pulls = (
  report: string,
  night: string,
  times: readonly string[],
  characters: readonly CharacterKey[]
) =>
  times.map((time, index) => ({
    attemptedAt: `${night}T${time}:00.000Z`,
    reportUrl: `https://www.warcraftlogs.com/reports/${report}#fight=${index + 1}`,
    source: "guild_log" as const,
    uploader: "Abradix",
    guild: { name: "Rancour", region: "eu" as const, realm: "draenor" },
    characters: [...characters]
  }));

it("shows the same wipe evidence from compacted pulls as from every pull", () => {
  // Break caught: the dossier route folds each night's pulls before sending
  // them, so any difference here is evidence the page stops showing.
  const wipes = [
    ...pulls("night-one", "2025-02-11", ["20:10", "20:40", "21:15"], [ryii]),
    ...pulls("night-one-alt", "2025-02-11", ["21:30"], [ryalts]),
    ...pulls("night-two", "2025-02-12", ["19:50", "22:05"], [ryii, ryalts])
  ];
  const raids = [
    {
      raidId: "1320",
      raidName: "The Venomous Abyss",
      imageUrl: null,
      cuttingEdge: null,
      bosses: [
        {
          bossId: boss.bossId,
          bossName: boss.bossName,
          bossOrder: boss.bossOrder,
          imageUrl: boss.imageUrl,
          state: "wipe" as const,
          wipe: wipes[0]!,
          wipes
        }
      ]
    }
  ] satisfies AssembledRaid[];

  expect(
    evidenceSeenFor(compacted(raids), "View wipe evidence", "Wipe evidence")
  ).toBe(evidenceSeenFor(raids, "View wipe evidence", "Wipe evidence"));
});

it("files compacted pulls under the same kills as every pull", () => {
  const kill = (killedAt: string, report: string) => ({
    ...boss.firstKill,
    killedAt,
    reportUrl: `https://www.warcraftlogs.com/reports/${report}#fight=9`
  });
  const wipes = [
    ...pulls("main", "2025-02-11", ["20:10", "20:40", "21:45"], [ryii]),
    ...pulls("main-2", "2025-02-18", ["20:05", "20:30"], [ryii])
  ];
  const raids = [
    {
      raidId: "1320",
      raidName: "The Venomous Abyss",
      imageUrl: null,
      cuttingEdge: null,
      bosses: [
        {
          ...boss,
          firstKill: kill("2025-02-11T21:00:00.000Z", "alt"),
          firstKills: [
            kill("2025-02-11T21:00:00.000Z", "alt"),
            kill("2025-02-18T21:00:00.000Z", "main-3")
          ],
          wipes
        }
      ]
    }
  ] satisfies AssembledRaid[];

  expect(
    evidenceSeenFor(compacted(raids), "View kill evidence", "Kill evidence")
  ).toBe(evidenceSeenFor(raids, "View kill evidence", "Kill evidence"));
});

it("builds a boss's evidence only once its panel is opened", () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={[
        {
          raidId: "1320",
          raidName: "The Venomous Abyss",
          imageUrl: null,
          cuttingEdge: null,
          bosses: [boss]
        }
      ]}
    />
  );

  expect(
    screen.queryByRole("region", { hidden: true, name: "Kill evidence" })
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("View kill evidence"));
  expect(
    screen.getByRole("region", { name: "Kill evidence" })
  ).toBeInTheDocument();
});

it("shows only the visible characters' evidence and says the view is filtered", async () => {
  const onShowAllCharacters = vi.fn();
  const raid = {
    raidId: "nerubar-palace",
    raidName: "Nerub-ar Palace",
    imageUrl: null,
    cuttingEdge: null,
    bosses: [
      {
        ...boss,
        firstKill: {
          ...boss.firstKill,
          characters: [ryii, ryalts],
          parses: ["Ryii", "Ryalts"].map((character) => ({
            character,
            damage: {
              state: "available" as const,
              percentile: 90,
              reportUrl: "https://www.warcraftlogs.com/reports/one#fight=1"
            },
            healing: { state: "not_applicable" as const },
            bossDamage: { state: "unavailable" as const }
          }))
        }
      },
      {
        ...boss,
        bossId: "2601",
        bossName: "Silken Court",
        bossOrder: 7,
        firstKill: { ...boss.firstKill, characters: [ryalts] }
      }
    ]
  };
  renderWithDossierCharacters(
    <AssembledRaidList
      filter={{
        isCharacterVisible: (key) => key.name !== "ryalts",
        isParseVisible: (name) => name !== "Ryalts",
        visibleCount: 1,
        totalCount: 2
      }}
      onShowAllCharacters={onShowAllCharacters}
      raids={[raid]}
    />
  );

  expect(
    screen.getByText("Showing evidence for 1 of 2 characters.")
  ).toBeInTheDocument();

  const ansurek = screen.getByRole("group", {
    name: "Queen Ansurek evidence"
  });
  expect(within(ansurek).getByText(/First kill:/)).toHaveTextContent(
    /First kill: .* · Ryii$/
  );
  expect(within(ansurek).getAllByLabelText("Ryii parses")).not.toHaveLength(0);
  expect(
    within(ansurek).queryByLabelText("Ryalts parses")
  ).not.toBeInTheDocument();

  const court = screen.getByRole("group", { name: "Silken Court evidence" });
  expect(court).toHaveTextContent("Evidence found only for hidden characters");
  expect(court).not.toHaveTextContent("No qualifying public logs found");

  await userEvent.click(screen.getByRole("button", { name: "Show all" }));
  expect(onShowAllCharacters).toHaveBeenCalledOnce();
});

it("shows a kill with no public logs as such, and builds its roster only once asked (#732)", () => {
  const roster = {
    state: "available" as const,
    playerCount: 2,
    roleCounts: { tank: 1, healer: 0, dps: 1 },
    itemLevel: { average: 290.312, min: 284.938, max: 293.062 },
    pulledAt: "2026-07-20T17:17:29.977Z",
    durationMs: 507_324,
    deathCount: 2,
    vantusCount: 16,
    members: [
      {
        name: "Bravo",
        realm: "twisting-nether",
        region: "eu",
        className: "Warrior",
        specName: "Protection",
        role: "tank" as const,
        itemLevel: 292.1,
        isDossierCharacter: false
      },
      {
        name: "Ryii",
        realm: "silvermoon",
        region: "eu",
        className: "Mage",
        specName: "Frost",
        role: "dps" as const,
        itemLevel: null,
        isDossierCharacter: true
      }
    ]
  };
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={[
        {
          raidId: "1308",
          raidName: "March on Quel'Danas",
          imageUrl: null,
          cuttingEdge: null,
          bosses: [
            {
              ...boss,
              bossName: "Midnight Falls",
              firstKill: {
                ...boss.firstKill,
                killedAt: "2026-07-20T17:25:57.301Z",
                guild: {
                  name: "Fixture Guild Alfa",
                  region: "eu",
                  realm: "twisting-nether"
                },
                reports: [],
                roster
              }
            }
          ]
        }
      ]}
    />
  );

  const firstKillParses = screen.getAllByRole("region", {
    name: "First kill parses"
  })[0]!;
  expect(
    within(firstKillParses).getByText("No public logs found")
  ).toBeVisible();
  expect(
    within(screen.getByRole("region", { name: "Best parses" })).getByText(
      "No public logs found"
    )
  ).toBeVisible();

  fireEvent.click(screen.getByText("View kill evidence"));
  const evidence = screen.getByRole("region", { name: "Kill evidence" });
  const reports = within(evidence).getByText("Reports", {
    selector: "dt"
  }).parentElement!;
  expect(within(reports).getByText("No public logs found")).toBeVisible();

  expect(
    within(evidence).queryByRole("table", { name: "Raid roster" })
  ).not.toBeInTheDocument();
  fireEvent.click(within(evidence).getByText("View roster"));
  const table = within(evidence).getByRole("table", { name: "Raid roster" });
  expect(within(table).getAllByRole("row")).toHaveLength(3);
  expect(within(table).getByText("Connected character")).toBeInTheDocument();
});

it("offers no roster disclosure for a kill Raider.IO never matched", () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={[
        {
          raidId: "1320",
          raidName: "The Venomous Abyss",
          imageUrl: null,
          cuttingEdge: null,
          bosses: [boss]
        }
      ]}
    />
  );
  fireEvent.click(screen.getByText("View kill evidence"));
  expect(screen.queryByText("View roster")).not.toBeInTheDocument();
});

it("says the roster is unavailable inside the disclosure", () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={[
        {
          raidId: "1308",
          raidName: "March on Quel'Danas",
          imageUrl: null,
          cuttingEdge: null,
          bosses: [
            {
              ...boss,
              firstKill: {
                ...boss.firstKill,
                roster: { state: "unavailable", reason: "private" }
              }
            }
          ]
        }
      ]}
    />
  );
  fireEvent.click(screen.getByText("View kill evidence"));
  fireEvent.click(screen.getByText("View roster"));
  expect(screen.getByText("Roster unavailable")).toBeInTheDocument();
  expect(
    screen.getByText("The guild has hidden this raid's roster on Raider.IO.")
  ).toBeInTheDocument();
});

it("opens a raid section's character links on that boss's Mythic view", async () => {
  // Catalogue ids for The Voidspire / Imperator Averzian; Warcraft Logs files
  // the boss as encounter 3176 in zone 46.
  const scoped =
    "https://www.warcraftlogs.com/character/eu/silvermoon/ryii?zone=46&boss=3176&difficulty=5";
  const rancour = { name: "Rancour", region: "eu", realm: "draenor" } as const;
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "1307",
            raidName: "The Voidspire",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              {
                ...boss,
                bossId: "2733",
                bossName: "Imperator Averzian",
                bossOrder: 1,
                firstKill: { ...boss.firstKill, guild: rancour }
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  const heading = screen.getByText(/^First kill:/);
  expect(
    within(heading).getByRole("link", {
      name: "View Ryii on Warcraft Logs (opens in a new tab)"
    })
  ).toHaveAttribute("href", scoped);
  expect(
    within(heading).getByRole("link", {
      name: "View Ryii on Raider.IO (opens in a new tab)"
    })
  ).toHaveAttribute("href", "https://raider.io/characters/eu/silvermoon/ryii");

  await userEvent.setup().click(screen.getByText("View kill evidence"));
  const evidence = screen.getByRole("region", { name: "Kill evidence" });
  expect(
    within(evidence).getByRole("link", {
      name: "View Ryii on Warcraft Logs (opens in a new tab)"
    })
  ).toHaveAttribute("href", scoped);
  // Neither provider's guild page takes a raid filter.
  expect(
    within(evidence).getByRole("link", {
      name: "View Rancour on Warcraft Logs (opens in a new tab)"
    })
  ).toHaveAttribute(
    "href",
    "https://www.warcraftlogs.com/guild/eu/draenor/Rancour"
  );
  expect(
    within(evidence).getByRole("link", {
      name: "View Rancour on Raider.IO (opens in a new tab)"
    })
  ).toHaveAttribute("href", "https://raider.io/guilds/eu/draenor/Rancour");
});

it("scopes a wipe-only boss's character links too", async () => {
  const scoped =
    "https://www.warcraftlogs.com/character/eu/silvermoon/ryii?zone=46&boss=3176&difficulty=5";
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "1307",
            raidName: "The Voidspire",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [
              {
                bossId: "2733",
                bossName: "Imperator Averzian",
                bossOrder: 1,
                imageUrl: null,
                state: "wipe",
                wipe: {
                  attemptedAt: "2026-03-20T20:00:00.000Z",
                  reportUrl: "https://www.warcraftlogs.com/reports/wipe",
                  characters: [ryii]
                },
                wipes: [
                  {
                    attemptedAt: "2026-03-20T20:00:00.000Z",
                    reportUrl: "https://www.warcraftlogs.com/reports/wipe",
                    characters: [ryii]
                  }
                ]
              }
            ]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  expect(
    within(screen.getByText(/^Wipe found:/)).getByRole("link", {
      name: "View Ryii on Warcraft Logs (opens in a new tab)"
    })
  ).toHaveAttribute("href", scoped);

  await userEvent.setup().click(screen.getByText("View wipe evidence"));
  expect(
    within(screen.getByRole("region", { name: "Wipe evidence" })).getByRole(
      "link",
      { name: "View Ryii on Warcraft Logs (opens in a new tab)" }
    )
  ).toHaveAttribute("href", scoped);
});

// Break caught: a raid the generated snapshot cannot place must not get a
// guessed or half-filled filter.
it("keeps bare character links in a raid the snapshot cannot place", () => {
  renderWithDossierCharacters(
    <AssembledRaidList
      raids={
        [
          {
            raidId: "guild-label",
            raidName: "Uncatalogued Raid",
            imageUrl: null,
            cuttingEdge: null,
            bosses: [boss]
          }
        ] satisfies AssembledRaid[]
      }
    />
  );

  expect(
    within(screen.getByText(/^First kill:/)).getByRole("link", {
      name: "View Ryii on Warcraft Logs (opens in a new tab)"
    })
  ).toHaveAttribute(
    "href",
    "https://www.warcraftlogs.com/character/eu/silvermoon/ryii"
  );
});

const parse = (character: string) => ({
  character,
  spec: null,
  damage: { state: "unavailable" as const },
  healing: { state: "unavailable" as const },
  bossDamage: { state: "unavailable" as const }
});

const mixedRaid: AssembledRaid = {
  raidId: "1320",
  raidName: "The Venomous Abyss",
  imageUrl: null,
  cuttingEdge: null,
  bosses: [
    { ...boss, bestParses: [parse("Ryii"), parse("Ryalts")] },
    { ...boss, bossId: "2603", bossName: "Second", bossOrder: 9 },
    {
      bossId: "2604",
      bossName: "Third",
      bossOrder: 10,
      imageUrl: null,
      state: "incomplete"
    }
  ]
};

it("says what each raid holds so its height can be estimated", () => {
  const { container } = renderWithDossierCharacters(
    <AssembledRaidList raids={[mixedRaid]} />
  );
  const { style } = container.querySelector<HTMLElement>(".dossier-raid")!;
  expect(style.getPropertyValue("--raid-kills")).toBe("2");
  // Two best parses and three lists of none, which each say so on a line.
  expect(style.getPropertyValue("--raid-parse-rows")).toBe("5");
  expect(style.getPropertyValue("--raid-other-bosses")).toBe("1");
});

it("marks every raid drawn after the first frame, and any raid added later", async () => {
  // Break caught: a raid left undrawn is missing from the accessibility tree.
  const raidsNamed = (...ids: string[]) =>
    ids.map((raidId) => ({ ...mixedRaid, raidId }));
  const ui = (raids: AssembledRaid[]) => (
    <DossierCharacterProvider characters={knownCharacters}>
      <AssembledRaidList raids={raids} />
    </DossierCharacterProvider>
  );
  const { container, rerender } = render(ui(raidsNamed("1", "2", "3")));
  const undrawn = () =>
    container.querySelectorAll(".dossier-raid:not([data-drawn])").length;
  expect(undrawn()).toBe(3);
  await vi.waitFor(() => expect(undrawn()).toBe(0));

  rerender(ui(raidsNamed("0", "1", "2", "3")));
  expect(undrawn()).toBe(1);
  await vi.waitFor(() => expect(undrawn()).toBe(0));
});

describe("report menus in use (#1058)", () => {
  const url = (code: string) =>
    `https://www.warcraftlogs.com/reports/${code}#fight=1`;
  const raid: AssembledRaid = {
    raidId: "menus",
    raidName: "Menus",
    imageUrl: null,
    cuttingEdge: null,
    bosses: ["First", "Second"].map((bossName, index) => ({
      ...boss,
      bossId: bossName,
      bossName,
      bossOrder: index,
      firstKill: {
        ...boss.firstKill,
        reportUrl: url(`${bossName}-1`),
        reportUrls: [url(`${bossName}-1`), url(`${bossName}-2`)]
      }
    }))
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const pass = () =>
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
  const menus = () => screen.queryAllByRole("list", { name: "Kill reports" });
  const linksShown = () =>
    menus().flatMap((menu) =>
      within(menu)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"))
    );
  const triggerOf = (bossName: string) =>
    within(
      screen.getByRole("group", { name: `${bossName} evidence` })
    ).getByRole("button", { name: /^Choose from/ });

  function show() {
    renderWithDossierCharacters(<AssembledRaidList raids={[raid]} />);
    for (const summary of screen.getAllByText("View kill evidence"))
      fireEvent.click(summary);
    return { first: triggerOf("First"), second: triggerOf("Second") };
  }

  it("stays open under a click or focus when the pointer leaves", () => {
    const { first } = show();
    // A click alone, as in Safari, which does not focus a clicked button.
    fireEvent.pointerEnter(first);
    fireEvent.click(first);
    fireEvent.pointerLeave(first);
    pass();
    expect(menus()).toHaveLength(1);

    const link = within(menus()[0]!).getAllByRole("link")[0]!;
    act(() => {
      link.focus();
    });
    fireEvent.pointerEnter(menus()[0]!);
    fireEvent.pointerLeave(menus()[0]!);
    pass();
    expect(menus()).toHaveLength(1);

    act(() => {
      link.blur();
    });
    pass();
    expect(menus()).toHaveLength(0);
  });

  it("closes when a pointer that only hovered moves away", () => {
    const { first } = show();
    fireEvent.pointerEnter(first);
    fireEvent.pointerLeave(first);
    fireEvent.pointerEnter(menus()[0]!);
    pass();
    expect(menus()).toHaveLength(1);
    fireEvent.pointerLeave(menus()[0]!);
    pass();
    expect(menus()).toHaveLength(0);
  });

  it("closes on Escape from the menu too, and hands focus back", () => {
    const { first } = show();
    act(() => {
      first.focus();
    });
    const link = within(menus()[0]!).getAllByRole("link")[0]!;
    act(() => {
      link.focus();
    });
    fireEvent.keyDown(link, { key: "Escape" });
    expect(menus()).toHaveLength(0);
    expect(first).toHaveFocus();
    pass();
    expect(menus()).toHaveLength(0);
  });

  it("leaves a menu that holds focus alone while the pointer crosses another", () => {
    const { first, second } = show();
    act(() => {
      first.focus();
    });
    fireEvent.pointerEnter(second);
    expect(linksShown()).toEqual([url("First-1"), url("First-2")]);

    fireEvent.click(second);
    expect(linksShown()).toEqual([url("Second-1"), url("Second-2")]);

    // Closed by Escape, a focused trigger holds nothing open.
    fireEvent.keyDown(second, { key: "Escape" });
    fireEvent.pointerEnter(first);
    expect(linksShown()).toEqual([url("First-1"), url("First-2")]);
  });

  it("closes a hovered menu at once when another opens", () => {
    const { first, second } = show();
    fireEvent.pointerEnter(first);
    fireEvent.pointerLeave(first);
    fireEvent.pointerEnter(second);
    expect(linksShown()).toEqual([url("Second-1"), url("Second-2")]);
    act(() => {
      first.focus();
    });
    expect(linksShown()).toEqual([url("First-1"), url("First-2")]);
  });

  describe("while a newer dossier's evidence is read", () => {
    function showWithStore() {
      const read = readRaids([raid]);
      const ready = read.evidence.get({ raidId: "menus", bossId: "First" });
      let state = ready;
      let changed = () => {};
      renderWithDossierCharacters(
        <DossierRaidList
          evidence={{
            ...read.evidence,
            get: () => state,
            subscribe: (listener) => {
              changed = listener;
              return () => undefined;
            }
          }}
          raids={read.raids.map((item) => ({
            ...item,
            bosses: item.bosses.slice(0, 1)
          }))}
        />
      );
      fireEvent.click(screen.getByText("View kill evidence"));
      return {
        trigger: triggerOf("First"),
        ready,
        become: (next: BossEvidenceState) =>
          act(() => {
            state = next;
            changed();
          })
      };
    }

    it("keeps an open menu, its focus and its links until the new ones arrive", () => {
      const { trigger, ready, become } = showWithStore();
      fireEvent.click(trigger);
      become({ state: "updating" });
      become({ state: "loading" });
      expect(linksShown()).toEqual([url("First-1"), url("First-2")]);
      expect(trigger).toHaveFocus();

      const kill = ready.evidence!.kills[0]!;
      become({
        state: "ready",
        evidence: {
          wipes: [],
          kills: [
            {
              ...kill,
              reports: [
                ...kill.reports,
                { ...kill.reports[0]!, reportUrl: url("First-3") }
              ]
            }
          ]
        }
      });
      expect(linksShown()).toContain(url("First-3"));
      expect(trigger).toHaveFocus();
      expect(trigger).toBeInTheDocument();
    });

    it("holds nothing back once the menu closes, or if it was never open", () => {
      const { trigger, ready, become } = showWithStore();
      become({ state: "loading" });
      expect(screen.getByText("Loading reports…")).toBeVisible();
      expect(trigger).not.toBeInTheDocument();

      become(ready);
      const next = triggerOf("First");
      fireEvent.click(next);
      become({ state: "loading" });
      expect(menus()).toHaveLength(1);
      fireEvent.keyDown(next, { key: "Escape" });
      expect(menus()).toHaveLength(0);
      expect(screen.getByText("Loading reports…")).toBeVisible();
    });

    it("says so rather than keep the old links when the read fails", () => {
      const { trigger, become } = showWithStore();
      fireEvent.click(trigger);
      become({ state: "loading" });
      become({ state: "failed", retryAt: null, rateLimited: false });
      expect(menus()).toHaveLength(0);
      expect(screen.getByText(/There may be other reports/)).toBeVisible();

      become({ state: "loading" });
      expect(menus()).toHaveLength(0);
      expect(screen.getByText("Loading reports…")).toBeVisible();
    });
  });
});
