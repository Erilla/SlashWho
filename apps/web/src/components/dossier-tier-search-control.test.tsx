// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import type {
  DossierTierSearch,
  DossierTierSearchCharacter,
  DossierTierSearchOutcome,
  DossierTierSearchResponse
} from "@slashwho/contracts";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DossierTierSearchControl,
  tierSearchView
} from "./dossier-tier-search-control";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const searchedAt = "2026-09-23T06:00:00.000Z";
const searchableAgainAt = "2026-09-24T06:00:00.000Z";
const key = (name: string) => ({
  region: "eu" as const,
  realm: "silvermoon",
  name
});

function tier(
  state: DossierTierSearch["state"],
  characters: readonly [string, DossierTierSearchCharacter["state"]][]
): DossierTierSearch {
  return {
    state,
    searchedAt,
    searchableAgainAt,
    characters: characters.map(([name, characterState]) => ({
      key: key(name.toLowerCase()),
      displayName: name,
      state: characterState,
      ...(characterState === "not_searched"
        ? {}
        : { searchedAt, searchableAgainAt })
    }))
  };
}

function answer(
  state: DossierTierSearchResponse["state"],
  characters: readonly [string, DossierTierSearchOutcome["outcome"]][]
): DossierTierSearchResponse {
  return {
    state,
    searchableAgainAt: null,
    characters: characters.map(([name, outcome]) => ({
      key: key(name.toLowerCase()),
      displayName: name,
      outcome,
      searchableAgainAt: outcome === "searched" ? searchableAgainAt : null
    }))
  };
}

describe("tierSearchView", () => {
  it("offers the search when no character has searched the tier", () => {
    expect(tierSearchView(undefined, null)).toMatchObject({
      label: "Search this tier",
      disabled: false,
      summary: null,
      characters: []
    });
  });

  it("never says searched while only some characters were", () => {
    // Break caught (#449): one character's search made the tier read
    // "Searched", though the others' gaps were never looked at.
    const view = tierSearchView(
      tier("partly_searched", [
        ["Ryii", "completed"],
        ["Alt", "not_searched"],
        ["Third", "not_searched"]
      ]),
      null
    );

    expect(view.label).toBe("Search remaining characters");
    expect(view.disabled).toBe(false);
    expect(view.summary).toBe("1 of 3 characters searched. 2 not searched.");
    expect(view.characters).toEqual([
      { name: "Ryii", status: "searched" },
      { name: "Alt", status: "not searched" },
      { name: "Third", status: "not searched" }
    ]);
  });

  it("counts each outcome while searches are in flight", () => {
    const view = tierSearchView(
      tier("running", [
        ["Ryii", "running"],
        ["Alt", "queued"],
        ["Third", "completed"],
        ["Fourth", "partial"],
        ["Fifth", "failed"],
        ["Sixth", "not_searched"]
      ]),
      null
    );

    expect(view).toMatchObject({ label: "Searching…", disabled: true });
    expect(view.summary).toBe(
      "2 of 6 characters searched. 1 running, 1 queued, 1 incomplete, 1 failed, 1 not searched."
    );
    expect(view.characters.map((character) => character.status)).toEqual([
      "searching",
      "queued",
      "searched",
      "searched, but incomplete",
      "search failed",
      "not searched"
    ]);
    expect(
      tierSearchView(
        tier("queued", [
          ["Ryii", "queued"],
          ["Alt", "completed"]
        ]),
        null
      )
    ).toMatchObject({ label: "Search queued", disabled: true });
  });

  // Break caught (#1063): a search that gave up on a report it could not read
  // showed the same "Searched" as one that read the whole tier.
  it("says a settled tier is incomplete when a search did not cover it", () => {
    const view = tierSearchView(
      tier("searched", [
        ["Ryii", "completed"],
        ["Alt", "partial"]
      ]),
      null
    );

    expect(view).toMatchObject({
      label: "Searched, incomplete",
      disabled: true
    });
    expect(view.summary).toMatch(
      /^2 of 2 characters searched\. 1 incomplete\./
    );
    expect(view.characters[1]?.status).toBe("searched, but incomplete");
  });

  it("says searched only once every character was, and when it may run again", () => {
    const view = tierSearchView(
      tier("searched", [
        ["Ryii", "completed"],
        ["Alt", "failed"]
      ]),
      null
    );

    expect(view.label).toBe("Searched");
    expect(view.disabled).toBe(true);
    // A failed search still holds the limit, but is never counted as done.
    expect(view.summary).toMatch(
      /^1 of 2 characters searched\. 1 failed\. It can be searched again after .+\.$/
    );
  });

  it("does not offer a search for characters it cannot reach", () => {
    // Break caught (#494 re-review): a character with nothing collected kept
    // "Search remaining characters" enabled, though every press is refused.
    const view = tierSearchView(
      tier("searched", [
        ["Ryii", "completed"],
        ["Empty", "no_evidence"]
      ]),
      null
    );

    expect(view.label).toBe("Searched");
    expect(view.disabled).toBe(true);
    expect(view.summary).toMatch(
      /^1 of 2 characters searched\. 1 with nothing collected yet\. It can be searched again after .+\.$/
    );
    expect(view.characters).toEqual([
      { name: "Ryii", status: "searched" },
      { name: "Empty", status: "not searchable: nothing collected for it yet" }
    ]);
    // The same holds when only a press has said so.
    expect(
      tierSearchView(
        tier("partly_searched", [
          ["Ryii", "completed"],
          ["Empty", "not_searched"]
        ]),
        answer("searched", [
          ["Ryii", "searched"],
          ["Empty", "no_evidence"]
        ])
      )
    ).toMatchObject({ label: "Searched", disabled: true });
  });

  it("gives each character the press skipped the reason it was skipped", () => {
    const view = tierSearchView(
      tier("queued", [
        ["Ryii", "queued"],
        ["Busy", "not_searched"],
        ["Empty", "not_searched"],
        ["Late", "not_searched"],
        ["Broken", "not_searched"],
        ["Cooling", "completed"]
      ]),
      answer("queued", [
        ["Ryii", "queued"],
        ["Busy", "busy"],
        ["Empty", "no_evidence"],
        ["Late", "over_limit"],
        ["Broken", "failed"],
        ["Cooling", "searched"]
      ])
    );

    expect(view.characters).toEqual([
      { name: "Ryii", status: "queued" },
      {
        name: "Busy",
        status: "skipped: another collection is running for it"
      },
      {
        name: "Empty",
        status: "not searchable: nothing collected for it yet"
      },
      {
        name: "Late",
        status: "not queued: beyond the most one search may queue"
      },
      { name: "Broken", status: "failed: could not be queued" },
      { name: "Cooling", status: "searched" }
    ]);
    expect(view.summary).toBe(
      "1 of 6 characters searched. 1 queued, 1 failed, 2 skipped, 1 with nothing collected yet."
    );
  });

  it("says when a settled character was searched, never that it was recent", () => {
    // The dossier only shows a day of searches, so it calls it not searched.
    const settled = answer("searched", [["Ryii", "settled"]]);
    const view = tierSearchView(
      tier("partly_searched", [["Ryii", "not_searched"]]),
      {
        ...settled,
        characters: settled.characters.map((character) => ({
          ...character,
          searchedAt: "2026-09-20T06:00:00.000Z",
          searchableAgainAt: "2026-09-27T06:00:00.000Z"
        }))
      }
    );

    const status = view.characters[0]!.status;
    expect(status).toMatch(
      /^searched .*20.* and nothing was found in this tier; again after .*27/
    );
    expect(status).not.toContain("recently");
    expect(view).toMatchObject({ label: "Searched", disabled: true });
    expect(view.summary).toContain("1 of 1 character searched.");
  });

  it("shows a press's answer before the dossier catches up with it", () => {
    const view = tierSearchView(
      undefined,
      answer("queued", [
        ["Ryii", "queued"],
        ["Alt", "searched"],
        ["Third", "running"]
      ])
    );

    expect(view.label).toBe("Searching…");
    expect(view.disabled).toBe(true);
    expect(view.characters.map((character) => character.status)).toEqual([
      "queued",
      expect.stringMatching(/^searched recently; again after /),
      "searching"
    ]);
  });
});

describe("DossierTierSearchControl", () => {
  it("queues a search of the tier when pressed", async () => {
    const onSearch = vi.fn().mockResolvedValue(
      answer("queued", [
        ["Ryii", "queued"],
        ["Alt", "queued"]
      ])
    );
    render(
      <DossierTierSearchControl
        onSearch={onSearch}
        raidName="Nerub-ar Palace"
      />
    );

    await userEvent.click(
      screen.getByRole("button", {
        name: "Search guild logs for Nerub-ar Palace"
      })
    );

    expect(onSearch).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.getByRole("button")).toHaveTextContent("Search queued")
    );
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(
      "0 of 2 characters searched. 2 queued."
    );
    expect(
      screen.getByRole("list", { name: "Nerub-ar Palace search by character" })
    ).toHaveTextContent(/Ryii.*queued.*Alt.*queued/);
  });

  it("follows the dossier's state for every character", () => {
    const onSearch = vi.fn();
    const { rerender } = render(
      <DossierTierSearchControl
        onSearch={onSearch}
        raidName="Nerub-ar Palace"
        tierSearch={tier("running", [
          ["Ryii", "running"],
          ["Alt", "queued"]
        ])}
      />
    );
    expect(screen.getByRole("button")).toHaveTextContent("Searching…");
    expect(screen.getByRole("button")).toBeDisabled();

    rerender(
      <DossierTierSearchControl
        onSearch={onSearch}
        raidName="Nerub-ar Palace"
        tierSearch={tier("searched", [
          ["Ryii", "completed"],
          ["Alt", "completed"]
        ])}
      />
    );
    expect(screen.getByRole("button")).toHaveTextContent("Searched");
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(
      /all 2 characters searched.*searched again after/i
    );
  });

  it("says why nothing was queued, and lets the reader try again", async () => {
    const onSearch = vi
      .fn()
      .mockResolvedValueOnce(answer("busy", [["Ryii", "busy"]]))
      .mockRejectedValueOnce(new Error("tier_search_failed"));
    render(
      <DossierTierSearchControl
        onSearch={onSearch}
        raidName="Nerub-ar Palace"
      />
    );

    await userEvent.click(screen.getByRole("button"));
    await waitFor(() =>
      expect(screen.getByRole("list")).toHaveTextContent(
        /another collection is running/i
      )
    );
    expect(screen.getByRole("button")).toBeEnabled();

    await userEvent.click(screen.getByRole("button"));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        /could not be queued/i
      )
    );
    expect(screen.getByRole("button")).toBeEnabled();
  });

  const now = new Date(2026, 11, 23, 14, 0, 0);
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  const time = (value: Date) =>
    value.toLocaleTimeString(undefined, { timeStyle: "short" });
  function waiting(until?: Date): DossierTierSearch {
    const value = tier("queued", [["Ryii", "waiting"]]);
    return {
      ...value,
      characters: value.characters.map((character) => ({
        ...character,
        ...(until ? { waitingUntil: until.toISOString() } : {})
      }))
    };
  }
  const control = (
    props: Partial<Parameters<typeof DossierTierSearchControl>[0]> = {}
  ) => (
    <DossierTierSearchControl
      onSearch={vi.fn().mockResolvedValue(null)}
      raidName="Nerub-ar Palace"
      {...props}
    />
  );

  it("says until when a deferred search is waiting, and when that has passed", async () => {
    // Break caught (#853): a search put off for the hourly allowance said
    // only "queued", with no reason and no time, for over an hour.
    vi.useFakeTimers({ now });
    render(control({ tierSearch: waiting(at(20)) }));

    expect(screen.getByRole("button")).toHaveTextContent("Search waiting");
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(
      `Waiting for the hourly Warcraft Logs allowance: next try at ${time(at(20))}.`
    );
    expect(screen.getByRole("list")).toHaveTextContent(
      `Ryii: waiting for the hourly Warcraft Logs allowance; next try at ${time(at(20))}`
    );

    await act(() => vi.advanceTimersByTimeAsync(20 * 60_000));
    expect(screen.getByRole("status")).toHaveTextContent(
      "it should start again shortly"
    );
  });

  it.each([
    ["no time", undefined],
    ["a malformed time", "soon"]
  ])("invents no time for a waiting search given %s", (_name, waitingUntil) => {
    const value = waiting();
    render(
      control({
        tierSearch: {
          ...value,
          characters: value.characters.map((character) => ({
            ...character,
            ...(waitingUntil ? { waitingUntil } : {})
          }))
        }
      })
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "the time of the next try is not known"
    );
    expect(screen.getByRole("status")).not.toHaveTextContent(/\d:\d|Invalid/);
  });

  it("names the date of a time that is not today, and never rounds it down", () => {
    vi.useFakeTimers({ now });
    const tomorrow = new Date(2026, 11, 24, 1, 5, 20);
    render(control({ tierSearch: waiting(tomorrow) }));
    expect(screen.getByRole("status")).toHaveTextContent(
      new Date(2026, 11, 24, 1, 6).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short"
      })
    );
  });

  it("explains a limit to whoever pressed, and frees the button when it resets", async () => {
    // Break caught (#853): a 429 read as a failure, so visitors pressed again.
    vi.useFakeTimers({ now });
    const retryAt = at(12).getTime();
    const { rerender } = render(control());
    // The region is there before it has anything to say, or its first words
    // would never be announced.
    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    await act(async () => screen.getByRole("button").click());
    rerender(control({ limit: { retryAt, over: false } }));

    const message = `Search limit reached. You can search again at ${time(at(12))}.`;
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.getByRole("button")).toHaveAccessibleDescription(message);
    expect(screen.getByRole("status")).toHaveTextContent(message);
    expect(screen.queryByText(/could not be queued/)).not.toBeInTheDocument();

    rerender(control({ limit: { retryAt, over: true } }));
    expect(screen.getByRole("button")).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent(
      "You can search again now."
    );
  });

  it("shows other tiers the limit without announcing it for each of them", () => {
    vi.useFakeTimers({ now });
    render(control({ limit: { retryAt: at(12).getTime(), over: false } }));
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.getByRole("button")).toHaveAccessibleDescription(
      /^Search limit reached/
    );
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("invents no reset time for a limit that gave none, and holds nothing", async () => {
    const limit = { retryAt: null, over: false };
    render(control({ limit }));
    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    await userEvent.click(screen.getByRole("button"));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Search limit reached. The time it resets is not known. Try again later."
    );
    expect(screen.getByRole("button")).toBeEnabled();
  });

  it("holds the button while the dossier is busy, says why, then lets go", () => {
    const { rerender } = render(
      control({ hold: { kind: "all_busy", count: 1 } })
    );
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.getByRole("button")).toHaveAccessibleDescription(
      "This character's evidence is being collected. This tier can be searched once that finishes."
    );

    rerender(control({ hold: { kind: "all_busy", count: 3 } }));
    expect(screen.getByRole("button")).toHaveAccessibleDescription(
      /^Every character's evidence/
    );

    rerender(control({ hold: { kind: "other_tier", raidName: "Uldir" } }));
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.getByRole("button")).toHaveAccessibleDescription(
      "Uldir is being searched. This tier can be searched once that finishes."
    );

    rerender(control());
    expect(screen.getByRole("button")).toBeEnabled();
    expect(screen.getByRole("button")).not.toHaveAccessibleDescription(/being/);
  });

  it("does not say a collection is still running once the page saw it end", () => {
    const pressed = answer("busy", [["Ryii", "busy"]]);
    const status = (collecting: boolean) =>
      tierSearchView(
        undefined,
        pressed,
        new Map([["eu/silvermoon/ryii", collecting]])
      ).characters[0]!.status;
    expect(status(true)).toBe("skipped: another collection is running for it");
    expect(status(false)).toBe(
      "skipped: another collection was running for it"
    );
  });
});
