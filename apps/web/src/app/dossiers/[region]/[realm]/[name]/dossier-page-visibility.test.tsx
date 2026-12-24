// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApplicantDossier, CharacterKey } from "@slashwho/contracts";

// Every boss renders its artwork exactly once per render, whatever its state,
// so counting these counts how often each boss rendered.
const onBossRender = vi.hoisted(() => vi.fn<(bossName: string) => void>());
vi.mock("../../../../../components/boss-artwork", () => ({
  BossArtwork: ({ bossName }: { bossName: string }) => {
    onBossRender(bossName);
    return null;
  }
}));
// Likewise the guild timeline works out its tier bands once per render.
const onTimelineRender = vi.hoisted(() => vi.fn());
vi.mock("../../../../../lib/guild-timeline-layout", async (original) => {
  const actual =
    await original<typeof import("../../../../../lib/guild-timeline-layout")>();
  return {
    ...actual,
    tierBands: (...args: Parameters<typeof actual.tierBands>) => {
      onTimelineRender();
      return actual.tierBands(...args);
    }
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { DossierPageClient } from "./dossier-page-client";

type Boss = ApplicantDossier["raids"][number]["bosses"][number];
type KillBoss = Extract<Boss, { state: "kill" }>;

const ryii: CharacterKey = { region: "eu", realm: "silvermoon", name: "ryii" };
const ryalts: CharacterKey = { region: "eu", realm: "draenor", name: "ryalts" };

function kill(
  killedAt: string,
  characters: CharacterKey[]
): KillBoss["firstKills"][number] {
  return {
    killedAt,
    guild: null,
    historicWorldRank: null,
    reportUrl: null,
    characters,
    parses: characters.map(({ name }) => ({
      character: name,
      damage: {
        state: "available",
        percentile: 0,
        reportUrl: "https://www.warcraftlogs.com/reports/one#fight=1"
      },
      healing: { state: "not_applicable" },
      bossDamage: { state: "unavailable" }
    }))
  };
}

function killBoss(
  bossName: string,
  bossOrder: number,
  firstKills: KillBoss["firstKills"]
): KillBoss {
  return {
    bossId: bossName,
    bossName,
    bossOrder,
    imageUrl: null,
    state: "kill",
    firstKills,
    latestWipes: [],
    bestParses: firstKills[0]!.parses
  };
}

const january = "2025-01-10T20:00:00.000Z";
const february = "2025-02-10T20:00:00.000Z";

const dossier: ApplicantDossier = {
  root: ryii,
  publishedVersion: "g.test",
  research: { state: "complete", message: "Complete." },
  characters: [
    {
      key: ryii,
      displayName: "Ryii",
      className: "Mage",
      raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryii",
      source: "submitted"
    },
    {
      key: ryalts,
      displayName: "Ryalts",
      className: "Rogue",
      raiderIoUrl: "https://raider.io/characters/eu/draenor/ryalts",
      source: "raiderio_declared"
    }
  ],
  raids: [
    {
      raidId: "raid",
      raidName: "Raid",
      imageUrl: null,
      cuttingEdge: null,
      bosses: [
        killBoss("Ryii only", 1, [kill(january, [ryii])]),
        killBoss("Ryalts only", 2, [kill(january, [ryalts])]),
        killBoss("Both", 3, [kill(january, [ryalts]), kill(february, [ryii])]),
        {
          bossId: "Unlogged",
          bossName: "Unlogged",
          bossOrder: 4,
          imageUrl: null,
          state: "no_logs"
        }
      ]
    }
  ],
  guildHistory: [ryii, ryalts].map((character) => ({
    guild: { name: `${character.name} guild`, region: "eu", realm: "draenor" },
    nights: ["2025-01-10", "2025-02-10"].map((date) => ({
      date,
      characters: [character]
    }))
  })),
  cuttingEdges: [],
  limitations: []
};

const eye = (name: string) =>
  screen.getByRole("button", { name: `Show ${name} in the evidence` });
const evidence = (bossName: string) =>
  screen.getByRole("group", { name: `${bossName} evidence` });
const renderedBosses = () => onBossRender.mock.calls.map(([name]) => name);
const allHidden = "Evidence found only for hidden characters";

function show(initialDossier = dossier) {
  render(
    <DossierPageClient
      canAddCharacters={false}
      identity={ryii}
      initialDossier={initialDossier}
      jobId={null}
    />
  );
  onBossRender.mockClear();
  onTimelineRender.mockClear();
}

/**
 * Clicks as a browser does, outside `act`, which would run the evidence's
 * update before returning. Awaiting it leaves React's urgent work done and
 * everything it deferred still to do.
 */
async function click(button: HTMLElement) {
  button.click();
  await Promise.resolve();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  onBossRender.mockReset();
  onTimelineRender.mockReset();
});

it("re-renders only the bosses whose visible characters change", () => {
  show();

  act(() => eye("Ryalts").click());
  expect(evidence("Ryalts only")).toHaveTextContent(allHidden);
  expect(renderedBosses().sort()).toEqual(["Both", "Ryalts only"]);

  onBossRender.mockClear();
  act(() => eye("Ryalts").click());
  expect(evidence("Ryalts only")).toHaveTextContent(/First kill:.*Ryalts/);
  expect(renderedBosses().sort()).toEqual(["Both", "Ryalts only"]);
});

it("shows the eye's pressed state before it updates the evidence", async () => {
  show();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);

  await click(eye("Ryalts"));

  expect(eye("Ryalts")).toHaveAttribute("aria-pressed", "false");
  expect(renderedBosses()).toEqual([]);
  expect(onTimelineRender).not.toHaveBeenCalled();
  expect(evidence("Ryalts only")).toHaveTextContent(/First kill:.*Ryalts/);

  await waitFor(() =>
    expect(evidence("Ryalts only")).toHaveTextContent(allHidden)
  );
  expect(onTimelineRender).toHaveBeenCalled();
  expect(
    screen.queryByRole("button", { name: /^ryalts guild/ })
  ).not.toBeInTheDocument();
});

it("moves the first kill to the earliest visible one, and keeps each parse state", () => {
  show();
  expect(evidence("Both")).toHaveTextContent(/First kill: 10 Jan 2025.*Ryalts/);

  act(() => eye("Ryalts").click());

  expect(evidence("Both")).toHaveTextContent(/First kill: 10 Feb 2025.*Ryii/);
  const parses = within(evidence("Both")).getByRole("region", {
    name: "First kill parses"
  });
  expect(parses).toHaveTextContent(/Damage0Healing-Boss Dam-/);
});

it.each([
  { clicks: 3, pressed: "false", text: allHidden },
  { clicks: 4, pressed: "true", text: /First kill:.*Ryalts/ }
])(
  "ends in the right state after $clicks rapid toggles",
  async ({ clicks, pressed, text }) => {
    show();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);

    for (let index = 0; index < clicks; index += 1) await click(eye("Ryalts"));

    expect(eye("Ryalts")).toHaveAttribute("aria-pressed", pressed);
    await waitFor(() =>
      expect(evidence("Ryalts only")).toHaveTextContent(text)
    );
    // Long enough for an update left over from an earlier toggle to land.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(evidence("Ryalts only")).toHaveTextContent(text);
    expect(evidence("Ryii only")).toHaveTextContent(/First kill:.*Ryii/);
    const stored = window.localStorage.getItem(
      "slashwho:dossier-hidden-characters:eu/silvermoon/ryii"
    );
    expect(stored).toBe(pressed === "false" ? '["eu/draenor/ryalts"]' : null);
  }
);

it("applies a toggle made as new dossier data arrives to the new data", async () => {
  vi.useFakeTimers();
  let answer!: (response: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)))
  );
  const collecting = (state: "scanning" | "complete") =>
    dossier.characters.map((character) => ({
      ...character,
      evidenceState: state,
      researchState: "complete" as const
    }));
  render(
    <DossierPageClient
      identity={ryii}
      initialDossier={{ ...dossier, characters: collecting("scanning") }}
      jobId={null}
    />
  );
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(answer).toBeDefined();

  const [raid] = dossier.raids;
  await act(async () => {
    answer(
      Response.json({
        ...dossier,
        characters: collecting("complete"),
        raids: [
          {
            ...raid!,
            bosses: [
              ...raid!.bosses,
              killBoss("Newly read", 5, [kill(january, [ryalts])])
            ]
          }
        ]
      })
    );
    eye("Ryalts").click();
    await vi.advanceTimersByTimeAsync(0);
  });

  expect(eye("Ryalts")).toHaveAttribute("aria-pressed", "false");
  expect(evidence("Newly read")).toHaveTextContent(allHidden);
  expect(evidence("Ryalts only")).toHaveTextContent(allHidden);
  expect(evidence("Ryii only")).toHaveTextContent(/First kill:.*Ryii/);
});
