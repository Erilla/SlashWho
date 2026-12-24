// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApplicantDossier, CharacterKey } from "@slashwho/contracts";

// Each stands in for something its section renders once every time the section
// itself renders, so the counts are of whole-section renders.
const rendered = vi.hoisted(() => ({
  characters: vi.fn(),
  raids: vi.fn(),
  guilds: vi.fn()
}));
vi.mock(
  "../../../../../components/dossier-character-visibility-toggle",
  () => ({
    DossierCharacterVisibilityToggle: () => {
      rendered.characters();
      return null;
    }
  })
);
vi.mock("../../../../../components/dossier-tier-search-control", () => ({
  DossierTierSearchControl: () => {
    rendered.raids();
    return null;
  }
}));
vi.mock("../../../../../lib/guild-timeline-layout", async (original) => {
  const actual =
    await original<typeof import("../../../../../lib/guild-timeline-layout")>();
  return {
    ...actual,
    tierBands: (...args: Parameters<typeof actual.tierBands>) => {
      rendered.guilds();
      return actual.tierBands(...args);
    }
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { headerIdentitySlotId } from "../../../../../components/site-header";
import { DossierPageClient } from "./dossier-page-client";

type EvidenceState = NonNullable<
  ApplicantDossier["characters"][number]["evidenceState"]
>;

const ryii: CharacterKey = { region: "eu", realm: "silvermoon", name: "ryii" };

function dossier(evidenceState: EvidenceState): ApplicantDossier {
  return {
    root: ryii,
    publishedVersion: "g.test",
    research: { state: "complete", message: "Complete." },
    characters: [
      {
        key: ryii,
        displayName: "Ryii",
        className: "Mage",
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryii",
        source: "raiderio_declared",
        evidenceState,
        researchState: "complete",
        // Due already, so the page polls for the run that resumes it.
        ...(evidenceState === "partial"
          ? { evidenceResumesAt: "2025-01-01T00:00:00.000Z" }
          : {})
      }
    ],
    raids: [
      {
        raidId: "raid",
        raidName: "Raid",
        imageUrl: null,
        cuttingEdge: null,
        bosses: [
          {
            bossId: "boss",
            bossName: "Boss",
            bossOrder: 1,
            imageUrl: null,
            state: "no_logs"
          }
        ]
      }
    ],
    guildHistory: [
      {
        guild: { name: "Rancour", region: "eu", realm: "draenor" },
        // Two nights, because one alone gives the timeline nothing to lay out.
        nights: ["2025-01-10", "2025-02-10"].map((date) => ({
          date,
          characters: [ryii]
        }))
      }
    ],
    cuttingEdges: [],
    limitations: []
  };
}

const renders = () => ({
  characters: rendered.characters.mock.calls.length,
  raids: rendered.raids.mock.calls.length,
  guilds: rendered.guilds.mock.calls.length
});
const once = { characters: 1, raids: 1, guilds: 1 };
const none = { characters: 0, raids: 0, guilds: 0 };
const forgetRenders = () =>
  Object.values(rendered).forEach((counter) => counter.mockClear());
/** Starts counting afresh, once every counter is known to be counting. */
function startCounting() {
  for (const count of Object.values(renders()))
    expect(count).toBeGreaterThan(0);
  forgetRenders();
}
const liveRegion = () =>
  document.querySelector('.dossier-page > [role="status"][aria-live]');

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  document.getElementById(headerIdentitySlotId)?.remove();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  forgetRenders();
});

it("renders no dossier section when the heading crosses the viewport edge", () => {
  const headerSlot = document.createElement("div");
  headerSlot.id = headerIdentitySlotId;
  document.body.append(headerSlot);
  let observe!: (entries: Partial<IntersectionObserverEntry>[]) => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof observe) {
        observe = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  render(
    <DossierPageClient
      identity={ryii}
      initialDossier={dossier("complete")}
      jobId={null}
    />
  );
  startCounting();

  act(() => observe([{ isIntersecting: false }]));
  expect(headerSlot).toHaveTextContent("RyiiEU · silvermoon");
  act(() => observe([{ isIntersecting: true }]));
  expect(headerSlot).toBeEmptyDOMElement();

  expect(renders()).toEqual(none);
});

it("takes a first read from null as the baseline, then announces what changes", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockImplementationOnce(async () => Response.json(dossier("partial")))
      .mockImplementation(async () => Response.json(dossier("complete")))
  );
  render(
    <DossierPageClient identity={ryii} initialDossier={null} jobId={null} />
  );
  const announced: (string | null)[] = [];
  const observer = new MutationObserver(() =>
    announced.push(liveRegion()!.textContent)
  );
  observer.observe(liveRegion()!, {
    childList: true,
    characterData: true,
    subtree: true
  });

  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(
    screen.getByRole("heading", { name: "Connected characters" })
  ).toBeInTheDocument();
  expect(liveRegion()).toBeEmptyDOMElement();
  expect(announced).toEqual([]);
  expect(renders()).toEqual(once);

  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(liveRegion()).toHaveTextContent(
    "Ryii evidence collection is complete."
  );
  expect(announced).toEqual(["Ryii evidence collection is complete."]);
  observer.disconnect();
});

it("renders no dossier section when a poll fails and says nothing new", async () => {
  const fetchMock = vi.fn(async () => Response.json({}, { status: 503 }));
  vi.stubGlobal("fetch", fetchMock);
  render(
    <DossierPageClient
      identity={ryii}
      initialDossier={dossier("partial")}
      jobId={null}
    />
  );
  expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
  startCounting();

  await act(() => vi.advanceTimersByTimeAsync(1_000));

  expect(fetchMock).toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(renders()).toEqual(none);
});
