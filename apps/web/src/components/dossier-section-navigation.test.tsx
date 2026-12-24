// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApplicantDossier } from "@slashwho/contracts";
import { afterEach, expect, it, vi } from "vitest";

import { DossierSectionNavigation } from "./dossier-section-navigation";

type Raid = ApplicantDossier["raids"][number];
type Boss = Raid["bosses"][number];

const metadata = {
  bossId: "boss",
  bossName: "Boss",
  bossOrder: 0,
  imageUrl: null
};
const kill: Extract<Boss, { state: "kill" }> = {
  ...metadata,
  state: "kill",
  latestWipes: [],
  firstKills: [
    {
      killedAt: "2025-01-14T20:30:00.000Z",
      guild: null,
      historicWorldRank: null,
      reportUrl: null,
      characters: [],
      parses: []
    }
  ],
  bestParses: []
};
const wipedNight = {
  attemptedAt: "2025-01-14T20:30:00.000Z",
  reportUrl: "https://www.warcraftlogs.com/reports/wipe",
  characters: [{ region: "eu", realm: "silvermoon", name: "Ryii" }]
} satisfies Extract<Boss, { state: "wipe" }>["wipe"];
const wipe: Extract<Boss, { state: "wipe" }> = {
  ...metadata,
  state: "wipe",
  wipe: wipedNight,
  latestWipes: [wipedNight]
};
const noLogs: Boss = { ...metadata, state: "no_logs" };
const incomplete: Boss = { ...metadata, state: "incomplete" };

function raid(id: string, bosses: Boss[]): Raid {
  return {
    raidId: id,
    raidName: id,
    imageUrl: null,
    cuttingEdge: null,
    bosses
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows the strongest raid evidence and describes the colour without changing navigation names", () => {
  render(
    <DossierSectionNavigation
      hasLimitations={false}
      raids={[
        raid("logged", [
          wipe,
          noLogs,
          {
            ...kill,
            firstKills: [
              {
                ...kill.firstKills[0]!,
                reportUrl: "https://www.warcraftlogs.com/reports/kill"
              }
            ]
          }
        ]),
        raid("later-report", [
          {
            ...kill,
            firstKills: [
              ...kill.firstKills,
              {
                ...kill.firstKills[0]!,
                reportUrl: "https://www.warcraftlogs.com/reports/later"
              }
            ]
          }
        ]),
        raid("verified", [kill, wipe]),
        raid("wipes", [wipe, noLogs]),
        raid("none", [noLogs, noLogs]),
        raid("partial-none", [noLogs, incomplete]),
        raid("incomplete", [incomplete]),
        raid("empty", [])
      ]}
    />
  );

  for (const [name, state, description] of [
    ["logged", "kill-log", "Boss kill logged"],
    ["later-report", "kill-log", "Boss kill logged"],
    ["verified", "verified-kill", "Boss kill verified"],
    ["wipes", "wipe-log", "Wipes logged"],
    ["none", "no-logs", "No logs"],
    ["partial-none", "no-logs", "No logs"],
    ["incomplete", "incomplete", "Incomplete"],
    ["empty", "incomplete", "Incomplete"]
  ]) {
    const link = screen.getByRole("link", { name: `Raid: ${name}` });
    expect(link).toHaveAttribute("data-evidence", state);
    expect(link).toHaveAttribute("aria-description", description);
    expect(
      link.querySelector(".dossier-section-navigation-label")
    ).toHaveAttribute("data-evidence-label", description);
  }
});

it("returns to the top of the page and clears the section fragment", async () => {
  const user = userEvent.setup();
  const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  window.history.replaceState(
    null,
    "",
    "/eu/silvermoon/ryii?tier=all#limitations-heading"
  );
  render(<DossierSectionNavigation hasLimitations raids={[]} />);

  const button = screen.getByRole("button", { name: "Back to top" });
  expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  await user.click(button);

  expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: "instant" });
  expect(window.location.hash).toBe("");
  expect(window.location.pathname + window.location.search).toBe(
    "/eu/silvermoon/ryii?tier=all"
  );
  expect(
    screen.getByRole("link", { name: "Connected characters" })
  ).toHaveAttribute("aria-current", "location");
});

it("marks the Mythic evidence heading while one of its raids is current", async () => {
  const user = userEvent.setup();
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const targets = [
    "dossier-characters-heading",
    "dossier-raid-amirdrassil"
  ].map((id) => {
    const target = document.createElement("h2");
    target.id = id;
    document.body.append(target);
    return target;
  });
  render(
    <DossierSectionNavigation
      hasLimitations={false}
      raids={[raid("amirdrassil", [kill])]}
    />
  );
  const heading = screen.getByRole("link", {
    name: "Historic Mythic boss evidence"
  });

  await user.click(screen.getByRole("link", { name: "Raid: amirdrassil" }));
  expect(heading).toHaveAttribute("data-current-raid", "true");
  expect(heading).not.toHaveAttribute("aria-current");

  await user.click(screen.getByRole("link", { name: "Connected characters" }));
  expect(heading).not.toHaveAttribute("data-current-raid");

  for (const target of targets) target.remove();
});

it("holds a jump in place while raids take their real heights, until the visitor scrolls", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
    frames.push(callback)
  );
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
    frames.length = 0;
  });
  const nextFrame = () => frames.shift()?.(0);
  let scrollY = 0;
  let documentTop = 5_000;
  vi.spyOn(window, "scrollY", "get").mockImplementation(() => scrollY);
  vi.spyOn(window, "scrollTo").mockImplementation(((
    options: ScrollToOptions
  ) => {
    scrollY = options.top!;
  }) as typeof window.scrollTo);
  const target = document.createElement("section");
  target.id = "dossier-raid-last";
  target.getBoundingClientRect = () =>
    ({ top: documentTop - scrollY }) as DOMRect;
  document.body.append(target);
  render(
    <DossierSectionNavigation
      hasLimitations={false}
      raids={[raid("last", [kill])]}
    />
  );
  const link = screen.getByRole("link", { name: "Raid: last" });

  await userEvent.click(link);
  expect(scrollY).toBe(4_988);
  documentTop = 4_300;
  nextFrame();
  expect(scrollY).toBe(4_288);
  for (let index = 0; index < 3; index += 1) nextFrame();
  expect(frames).toHaveLength(0);

  await userEvent.click(link);
  window.dispatchEvent(new Event("wheel"));
  documentTop = 6_000;
  nextFrame();
  expect(scrollY).toBe(4_288);

  target.remove();
});
