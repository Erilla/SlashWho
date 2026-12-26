// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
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

import { evidenceBosses, evidencePath, initialDossier } from "./capture";
import {
  dynamicParams,
  generateStaticParams,
  GET
} from "./evidence/[capture]/[raidId]/[bossId]/route";
import DemoPage from "./page";
import evidence from "./ryii-boss-evidence.json";
import fixture from "./ryii-dossier.json";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** The evidence file a path names, or a 404 for one that was not built. */
async function readEvidenceFile(path: string): Promise<Response> {
  const built = generateStaticParams().find(
    ({ capture, raidId, bossId }) =>
      path === `/demo/evidence/${capture}/${raidId}/${bossId}`
  );
  if (!built) return new Response(null, { status: 404 });
  return GET(new Request(`http://localhost${path}`), {
    params: Promise.resolve(built)
  });
}

/** Opens one boss's evidence panel. */
async function openPanel(
  user: ReturnType<typeof userEvent.setup>,
  bossName: string
) {
  const panel = await screen.findByRole(
    "group",
    { name: `${bossName} evidence` },
    { timeout: 15_000 }
  );
  await user.click(within(panel).getByText("View kill evidence"));
  return panel;
}

/** The boss with the most kills that were not sent with the page. */
const busiest = applicantDossierSchema
  .parse(fixture)
  .raids.flatMap((raid, raidIndex) =>
    raid.bosses.flatMap((boss, bossIndex) => {
      const sent = initialDossier.raids[raidIndex]!.bosses[bossIndex]!;
      return boss.state === "kill" && sent.state === "kill"
        ? [
            {
              boss,
              every: boss.firstKills.length,
              sent: sent.firstKills.length
            }
          ]
        : [];
    })
  )
  .reduce((most, next) =>
    next.every - next.sent > most.every - most.sent ? next : most
  );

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

    // The captured fixture is a full real dossier of hundreds of bosses,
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
    vi.spyOn(globalThis, "fetch").mockImplementation((path) =>
      readEvidenceFile(String(path))
    );

    render(DemoPage());

    const panel = await openPanel(user, "The Twin Fangs");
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

  it("reads one boss's frozen evidence when its panel opens, and nothing live", async () => {
    // Break caught: the demo asking the live API, or leaving out the kills
    // that were not sent with the page.
    const user = userEvent.setup();
    let answer = () => {};
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      (path) =>
        new Promise((resolve) => {
          answer = () => resolve(readEvidenceFile(String(path)));
        })
    );
    expect(busiest.sent).toBeLessThan(busiest.every);

    render(DemoPage());

    const panel = await openPanel(user, busiest.boss.bossName);
    const kills = () => within(panel).getAllByText(/^(First kill|Kill)$/);
    expect(kills()).toHaveLength(busiest.sent);
    expect(within(panel).getByText("Loading other kills…")).toBeVisible();
    expect(within(panel).queryByText("No public logs found")).toBeNull();

    answer();
    await waitFor(() => expect(kills()).toHaveLength(busiest.every));
    expect(within(panel).queryByText("Loading other kills…")).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toMatch(
      new RegExp(`^${evidencePath}/[^/]+/[^/]+$`)
    );
  }, 20_000);

  it("says what is missing when the evidence cannot be read, and reads it again", async () => {
    const user = userEvent.setup();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockImplementation((path) => readEvidenceFile(String(path)));

    render(DemoPage());

    const panel = await openPanel(user, busiest.boss.bossName);
    expect(
      await within(panel).findByText(
        "Reports, wipes and roster could not be loaded."
      )
    ).toBeVisible();
    expect(within(panel).getByText("There may be other kills.")).toBeVisible();
    expect(within(panel).queryByText("No public logs found")).toBeNull();

    await user.click(within(panel).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(within(panel).getAllByText(/^(First kill|Kill)$/)).toHaveLength(
        busiest.every
      )
    );
    expect(within(panel).queryByText("There may be other kills.")).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  }, 20_000);

  it("builds a lasting file for every boss with a panel, and answers for no other", async () => {
    const files = generateStaticParams();
    expect(files.map(({ raidId, bossId }) => ({ raidId, bossId }))).toEqual(
      evidenceBosses
    );
    expect(dynamicParams).toBe(false);
    const file = await readEvidenceFile(
      `${evidencePath}/${files[0]!.raidId}/${files[0]!.bossId}`
    );
    expect(file.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable"
    );
    const other = await GET(new Request("http://localhost/"), {
      params: Promise.resolve({ ...files[0]!, capture: "older" })
    });
    expect(other.status).toBe(404);
  });

  it("omits the add character action so the demo cannot mutate real data", () => {
    render(DemoPage());

    expect(
      screen.queryByRole("button", { name: "Add character" })
    ).not.toBeInTheDocument();
  }, 20_000);
});
