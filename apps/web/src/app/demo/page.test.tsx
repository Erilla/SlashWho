// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applicantDossierSchema,
  dossierBossEvidenceSchema
} from "@slashwho/contracts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() })
}));

import DemoPage from "./page";
import evidence from "./ryii-boss-evidence.json";
import fixture from "./ryii-dossier.json";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("demo page", () => {
  it("keeps the captured dossier valid against the published contract", () => {
    const parsed = applicantDossierSchema.safeParse(fixture);

    expect(parsed.success).toBe(true);
  });

  it("holds the evidence of every boss the captured dossier has any for", () => {
    // Break caught: a recapture of the dossier alone, whose panels would all
    // say that their evidence could not be loaded.
    const captured = new Map(
      Object.entries(evidence).flatMap(([raidId, bosses]) =>
        Object.entries(bosses).map(([bossId, value]) => [
          `${raidId}/${bossId}`,
          dossierBossEvidenceSchema.parse(value)
        ])
      )
    );
    const dossier = applicantDossierSchema.parse(fixture);
    const shown = dossier.raids.flatMap((raid) =>
      raid.bosses.flatMap((boss) =>
        boss.state === "kill" || boss.state === "wipe"
          ? [
              {
                id: `${raid.raidId}/${boss.bossId}`,
                kills: boss.state === "kill" ? boss.firstKills : []
              }
            ]
          : []
      )
    );
    expect([...captured.keys()].sort()).toEqual(
      shown.map(({ id }) => id).sort()
    );
    for (const { id, kills } of shown) {
      expect(captured.get(id)!.publishedVersion).toBe(dossier.publishedVersion);
      expect(
        captured.get(id)!.kills.map((kill) => [kill.killedAt, kill.reportUrl])
      ).toEqual(kills.map((kill) => [kill.killedAt, kill.reportUrl]));
    }
  });

  it("keeps the captured dossier within its size budget", () => {
    // Break caught: the capture was committed pretty-printed with every wiped
    // pull unfolded, 9 MB that `/demo` serialised into every page load.
    const bytes = ["ryii-dossier.json", "ryii-boss-evidence.json"]
      .map((file) => statSync(resolve(import.meta.dirname, file)).size)
      .reduce((total, size) => total + size, 0);

    expect(bytes).toBeLessThan(2_000_000);
  });

  it("redacts email-form identities from the frozen capture", () => {
    // Break caught: a public report's uploader field can contain a personal
    // email address, which must not become part of the committed demo data.
    expect(JSON.stringify([fixture, evidence])).not.toMatch(
      /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i
    );
  });

  it("renders the captured dossier without any network request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    render(DemoPage());

    // The captured fixture is a full real dossier (some 1.5 MB of JSON),
    // so mounting it is CPU-bound work that can run well past the default
    // timeouts on a loaded CI runner, even though nothing here is async.
    expect(
      await screen.findByRole(
        "heading",
        { level: 1, name: /Ryii/ },
        { timeout: 15_000 }
      )
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Connected characters" })
    ).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 20_000);

  it("shows public report uploaders in Twin Fangs evidence", async () => {
    // Break caught: an outdated frozen capture silently drops public uploader
    // names and the rendered report menu falls back to “Unknown uploader”.
    const user = userEvent.setup();

    render(DemoPage());

    const panel = await screen.findByRole(
      "group",
      { name: "The Twin Fangs evidence" },
      { timeout: 15_000 }
    );
    await user.click(within(panel).getByText("View kill evidence"));
    await user.click(
      await within(panel).findByRole("button", {
        name: "Choose from 3 kill reports"
      })
    );

    const reports = screen.getByRole("list", { name: "Kill reports" });
    expect(
      within(reports).getByRole("link", {
        name: "Rancour — Guild log uploaded by binded"
      })
    ).toBeVisible();
    expect(
      within(reports).getByRole("link", {
        name: "Lflilkitty, personal log"
      })
    ).toBeVisible();
    expect(
      within(reports).getByRole("link", {
        name: "d4mnBoY, personal log"
      })
    ).toBeVisible();
  }, 20_000);

  it("omits the add character action so the demo cannot mutate real data", () => {
    render(DemoPage());

    expect(
      screen.queryByRole("button", { name: "Add character" })
    ).not.toBeInTheDocument();
  }, 20_000);
});
