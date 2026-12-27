// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApplicantDossier } from "@slashwho/contracts";
import { afterEach, expect, it, vi } from "vitest";

import {
  DossierSectionNavigation,
  usePageUntouched
} from "./dossier-section-navigation";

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
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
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

it("leaves the first look at the page's geometry to the resize observer", () => {
  let report = () => {};
  const observe = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        report = callback;
      }
      observe = observe;
      disconnect() {}
    }
  );
  const measured = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(() => ({ top: 0, bottom: 0 }) as DOMRect);
  const scrollY = vi.spyOn(window, "scrollY", "get");
  const page = render(
    <div className="dossier-layout">
      <section id="dossier-raid-current" />
    </div>
  );
  render(
    <DossierSectionNavigation
      hasLimitations={false}
      landOnFragment={{ current: true }}
      raids={[raid("current", [kill])]}
    />
  );

  // Either read would make the browser style and lay out the page at once.
  expect(measured).not.toHaveBeenCalled();
  expect(scrollY).not.toHaveBeenCalled();
  expect(observe).toHaveBeenCalledExactlyOnceWith(
    page.container.querySelector(".dossier-layout")
  );

  act(() => report());
  expect(screen.getByRole("link", { name: "Raid: current" })).toHaveAttribute(
    "aria-current",
    "location"
  );
});

it.each([
  ["the browser has no resize observer", true, false],
  ["the page has no dossier layout", false, true]
])("finds the current section at once when %s", (_, hasLayout, hasObserver) => {
  vi.stubGlobal(
    "ResizeObserver",
    hasObserver
      ? class {
          observe() {}
          disconnect() {}
        }
      : undefined
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ top: 0, bottom: 0 }) as DOMRect
  );
  render(
    <div className={hasLayout ? "dossier-layout" : undefined}>
      <section id="dossier-raid-current" />
    </div>
  );
  render(
    <DossierSectionNavigation
      hasLimitations={false}
      raids={[raid("current", [kill])]}
    />
  );
  expect(screen.getByRole("link", { name: "Raid: current" })).toHaveAttribute(
    "aria-current",
    "location"
  );
});

it("marks the page as scrolling only where its scrollbar hides", () => {
  let matches = false;
  const matchMedia = vi.fn(() => ({
    get matches() {
      return matches;
    }
  }));
  vi.stubGlobal("matchMedia", matchMedia);
  const root = document.documentElement;
  const edge = () => {
    const event = new MouseEvent("pointermove", { clientX: window.innerWidth });
    Object.defineProperty(event, "pointerType", { value: "mouse" });
    window.dispatchEvent(event);
  };
  render(<DossierSectionNavigation hasLimitations={false} raids={[]} />);
  expect(matchMedia).toHaveBeenCalledWith("(min-width: 75rem)");

  window.dispatchEvent(new Event("scroll"));
  edge();
  expect(root).not.toHaveAttribute("data-dossier-scrolling");
  expect(root).not.toHaveAttribute("data-dossier-scrollbar-hover");

  matches = true;
  window.dispatchEvent(new Event("scroll"));
  edge();
  expect(root).toHaveAttribute("data-dossier-scrolling");
  expect(root).toHaveAttribute("data-dossier-scrollbar-hover");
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

/** A dossier page whose sections arrive after the page itself has rendered. */
function LatePage({
  raids,
  hasLimitations = false
}: Readonly<{ raids: Raid[] | null; hasLimitations?: boolean }>) {
  const untouched = usePageUntouched();
  return raids ? (
    <>
      <DossierSectionNavigation
        hasLimitations={hasLimitations}
        landOnFragment={untouched}
        raids={raids}
      />
      {raids.map(({ raidId }) => (
        <section key={raidId} id={`dossier-raid-${raidId}`} />
      ))}
    </>
  ) : null;
}

function mockPageScroll(startY = 0, loadType = "navigate") {
  // jsdom has no navigation timing.
  vi.stubGlobal("performance", {
    now: () => 0,
    getEntriesByType: () => [{ type: loadType }]
  });
  let scrollY = startY;
  vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
  vi.spyOn(window, "scrollY", "get").mockImplementation(() => scrollY);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return {
        top: (this.id === "dossier-raid-named" ? 5_000 : 100) - scrollY,
        bottom: 0
      } as DOMRect;
    }
  );
  return vi.spyOn(window, "scrollTo").mockImplementation(((
    options: ScrollToOptions
  ) => {
    scrollY = options.top!;
  }) as typeof window.scrollTo);
}

const lateRaids = [raid("named", [kill]), raid("other", [kill])];

it("lands on the section the address names once the dossier has loaded, and only once", () => {
  window.history.replaceState(null, "", "/#dossier-raid-named");
  const scrollTo = mockPageScroll();
  const { rerender } = render(<LatePage raids={null} />);
  expect(scrollTo).not.toHaveBeenCalled();

  rerender(<LatePage raids={lateRaids} />);
  expect(scrollTo).toHaveBeenCalledExactlyOnceWith({
    top: 4_988,
    behavior: "instant"
  });
  expect(screen.getByRole("link", { name: "Raid: named" })).toHaveAttribute(
    "aria-current",
    "location"
  );

  // A later refresh replaces the raids, with the visitor back at the top.
  window.scrollTo({ top: 0 });
  scrollTo.mockClear();
  rerender(<LatePage hasLimitations raids={[...lateRaids].reverse()} />);
  expect(scrollTo).not.toHaveBeenCalled();
});

it.each(["wheel", "touchstart", "pointerdown", "keydown"])(
  "stays put when the visitor used the page before it loaded (%s)",
  (input) => {
    window.history.replaceState(null, "", "/#dossier-raid-named");
    const scrollTo = mockPageScroll();
    const { rerender } = render(<LatePage raids={null} />);
    window.dispatchEvent(new Event(input));

    rerender(<LatePage raids={lateRaids} />);
    expect(scrollTo).not.toHaveBeenCalled();
  }
);

it("leaves a page that is already scrolled where it is", () => {
  window.history.replaceState(null, "", "/#dossier-raid-named");
  const scrollTo = mockPageScroll(700);
  render(<LatePage raids={lateRaids} />);
  expect(scrollTo).not.toHaveBeenCalled();
});

it("leaves a page reached by going back to the browser's own restoration", () => {
  window.history.replaceState(null, "", "/#dossier-raid-named");
  const scrollTo = mockPageScroll(0, "back_forward");
  render(<LatePage raids={lateRaids} />);
  expect(scrollTo).not.toHaveBeenCalled();
});

it.each(["", "#", "#dossier-raid-unknown", "#other-element", "#%E0%A4%A"])(
  "does nothing for an address that names no section (%s)",
  (fragment) => {
    const other = document.createElement("div");
    other.id = "other-element";
    document.body.append(other);
    window.history.replaceState(null, "", `/${fragment}`);
    const scrollTo = mockPageScroll();
    render(<LatePage raids={lateRaids} />);
    expect(scrollTo).not.toHaveBeenCalled();
    other.remove();
  }
);

it("leaves the fragment to the browser when the sections were in the server's HTML", () => {
  window.history.replaceState(null, "", "/#dossier-raid-named");
  const scrollTo = mockPageScroll();
  render(<DossierSectionNavigation hasLimitations={false} raids={lateRaids} />);
  expect(scrollTo).not.toHaveBeenCalled();
});

it("lands on a raid that arrives after the first sections, and only once", () => {
  // Break caught (#1068): the server sends the top first, so the raid the
  // address names is not on the page when the navigation mounts.
  window.history.replaceState(null, "", "/#dossier-raid-named");
  const scrollTo = mockPageScroll();
  const untouched = { current: true };
  const page = (raids: Raid[]) => (
    <>
      <DossierSectionNavigation
        hasLimitations={false}
        landOnFragment={raids.length > 0 ? untouched : undefined}
        raids={raids}
      />
      {raids.map(({ raidId }) => (
        <section key={raidId} id={`dossier-raid-${raidId}`} />
      ))}
    </>
  );
  const { rerender } = render(page([]));
  expect(scrollTo).not.toHaveBeenCalled();
  rerender(page(lateRaids));
  expect(scrollTo).toHaveBeenCalledOnce();
  window.scrollTo({ top: 0, behavior: "instant" });
  scrollTo.mockClear();
  rerender(page([...lateRaids]));
  expect(scrollTo).not.toHaveBeenCalled();
});
