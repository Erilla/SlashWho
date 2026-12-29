// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applicantDossierSchema,
  type ApplicantDossier,
  type CharacterKey
} from "@slashwho/contracts";
import {
  clearStoredCredentials,
  writeStoredCredentials
} from "../../../../../lib/api-credentials";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push })
}));

import { headerIdentitySlotId } from "../../../../../components/site-header";
import {
  earlyDossierReadScript,
  earlyReadSlot
} from "../../../../../lib/early-dossier-read";

import { DossierPageClient } from "./dossier-page-client";

const identity: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "ryii"
};
const jobId = "ca3ccfdf-1e8b-49b1-9729-459f42a104c0";
const dossierPath = "/api/dossiers/eu/silvermoon/ryii";

function dossier(
  state: ApplicantDossier["research"]["state"],
  message: string,
  raidName: string
): ApplicantDossier {
  return {
    root: identity,
    publishedVersion: "g.test",
    research: { state, message },
    characters: [
      {
        key: identity,
        displayName: "Ryii",
        className: "Mage",
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryii",
        source: state === "initial" ? "submitted" : "raiderio_declared"
      }
    ],
    raids: [
      {
        raidId: raidName.toLowerCase().replaceAll(" ", "-"),
        raidName,
        imageUrl: null,
        cuttingEdge: true,
        bosses: [
          {
            bossId: "boss",
            bossName: `${raidName} boss`,
            bossOrder: 1,
            imageUrl: null,
            state: "kill",
            latestWipes: [],
            firstKills: [
              {
                killedAt: "2025-01-14T20:30:00.000Z",
                guild: null,
                historicWorldRank: null,
                reportUrl: null,
                characters: [identity],
                parses: []
              }
            ],
            bestParses: []
          }
        ]
      }
    ],
    cuttingEdges: [],
    limitations: []
  };
}

const initial = dossier(
  "initial",
  "Linked-character research is still running; this evidence covers only the submitted character.",
  "Initial evidence"
);
const storedRootOnly = {
  ...initial,
  research: {
    state: "initial" as const,
    message:
      "Linked-character research is pending; stored evidence is shown only for the submitted character."
  }
};
const expanded = dossier(
  "complete",
  "Linked-character research is complete.",
  "Expanded evidence"
);
const partiallyExpanded = dossier(
  "partial",
  "Additional linked characters may exist; this dossier is not exhaustive.",
  "Partial evidence"
);
const linkedCharacters = initial.characters.concat({
  key: { region: "eu" as const, realm: "silvermoon", name: "ryalts" },
  displayName: "Ryalts",
  className: "Rogue",
  raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryalts",
  source: "manually_added" as const
});
// Rancour is a Draenor guild while Ryii is on Silvermoon, so this fixture also
// pins that the heading never invents a realm suffix for the guild.
const guilded: ApplicantDossier = {
  ...expanded,
  characters: expanded.characters.map((character) => ({
    ...character,
    guild: { name: "Rancour", region: "eu" as const, realm: "draenor" }
  }))
};
const rateLimited = {
  ...expanded,
  limitations: [
    {
      source: "raiderio" as const,
      character: null,
      code: "rate_limited" as const,
      message: "Raider.IO is temporarily rate limited.",
      affects: "world_ranks" as const,
      recovery: "automatic" as const,
      observedAt: "2026-09-15T12:00:00.000Z",
      retryAt: "2026-09-15T12:02:05.000Z"
    }
  ]
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  push.mockReset();
  clearStoredCredentials();
  Reflect.deleteProperty(window, earlyReadSlot);
});

/** Runs the shell's inline read script, as the browser does before hydration. */
function runShellScript() {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function(earlyDossierReadScript(dossierPath))();
}

async function startFirstLiveEvidenceRead() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
}

async function waitForFirstLiveEvidenceRead() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  });
}

async function flushAsyncWork() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function discoveryNotReady(): Response {
  return Response.json(
    {
      error: {
        code: "discovery_not_ready",
        message: "Linked-character discovery is still running."
      }
    },
    { status: 409 }
  );
}

const provisional = {
  ...dossier(
    "provisional",
    "Linked characters are shown from an existing dossier while this character's own research runs; the list may change.",
    "Provisional evidence"
  ),
  characters: linkedCharacters.map((character) => ({
    ...character,
    source: "raiderio_declared" as const
  }))
};

function withEvidenceState(
  source: ApplicantDossier,
  evidenceState: "waiting" | "scanning" | "partial" | "complete"
): ApplicantDossier {
  return {
    ...source,
    characters: source.characters.map((character) => ({
      ...character,
      evidenceState,
      researchState: "complete"
    }))
  };
}

/** Partial evidence whose retry time has passed, so the next read collects. */
function resuming(source: ApplicantDossier, at = "2026-01-01T00:00:00.000Z") {
  return {
    ...source,
    characters: source.characters.map((character) => ({
      ...character,
      evidenceResumesAt: at
    }))
  };
}

function withCharacterEvidenceStates(
  source: ApplicantDossier,
  states: Record<string, "waiting" | "scanning" | "partial" | "complete">
): ApplicantDossier {
  return {
    ...source,
    characters: linkedCharacters.map((character) => ({
      ...character,
      evidenceState: states[character.key.name],
      researchState: "complete" as const
    }))
  };
}

describe("DossierPageClient live evidence", () => {
  it("keeps a stale group dossier after a refused automatic page start", async () => {
    const stale = { ...expanded, groupStale: true };
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (input === "/api/dossiers") {
        requests.push(init?.body as string);
        return Response.json(
          { error: { code: "rate_limited", message: "Too many requests" } },
          { status: 429 }
        );
      }
      return Response.json(stale);
    });
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(JSON.parse(requests[0]!)).toMatchObject({ startedFrom: "page" });
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
  it.each(["failed", "refused"])(
    "keeps a stale group silent after a joined job is %s",
    async (outcome) => {
      // A page visit may join existing research; its failure must not replace
      // the usable group evidence with the root-only research error banner.
      const stale = { ...expanded, groupStale: true };
      let finishJob!: (response: Response) => void;
      vi.stubGlobal("fetch", async (input: string) => {
        if (input === "/api/dossiers")
          return Response.json({ kind: "job", jobId, status: "running" });
        if (input === `/api/dossiers/jobs/${jobId}`)
          return new Promise<Response>((resolve) => {
            finishJob = resolve;
          });
        return Response.json(stale);
      });
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={null}
          jobId={null}
        />
      );
      await waitFor(() => expect(finishJob).toBeDefined());
      await act(async () => {
        finishJob(
          outcome === "failed"
            ? Response.json({
                status: "failed",
                error: {
                  code: "upstream_unavailable",
                  message: "Joined research failed."
                }
              })
            : Response.json(
                {
                  error: {
                    code: "unauthorized",
                    message: "Joined research is unavailable."
                  }
                },
                { status: 403 }
              )
        );
      });
      expect(screen.getByText("Expanded evidence")).toBeVisible();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(
        screen.queryByText(/research failed; this evidence/)
      ).not.toBeInTheDocument();
    }
  );
  it("does not restart a failed silent group poll after a hidden tab becomes visible", async () => {
    vi.useFakeTimers();
    const visibleState = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    const visibility = (state: DocumentVisibilityState) => {
      visibleState.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    };
    const stale = { ...expanded, groupStale: true };
    let finishJob!: (response: Response) => void;
    let statusCalls = 0;
    vi.stubGlobal("fetch", async (input: string) => {
      if (input === "/api/dossiers")
        return Response.json({ kind: "job", jobId, status: "running" });
      if (input === `/api/dossiers/jobs/${jobId}`) {
        statusCalls++;
        return new Promise<Response>((resolve) => {
          finishJob = resolve;
        });
      }
      return Response.json(stale);
    });
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );
    await flushAsyncWork();
    expect(statusCalls).toBe(1);

    await act(async () => {
      visibility("hidden");
      finishJob(
        Response.json({
          status: "failed",
          error: {
            code: "upstream_unavailable",
            message: "Joined research failed."
          }
        })
      );
    });
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await act(async () => visibility("visible"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(statusCalls).toBe(1);
  });
  it("hides the Refresh control for a read-only dossier", () => {
    // Break caught: the frozen demo can expose a refresh action even though it
    // has no writable data source or character-management controls.
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={expanded}
        jobId={null}
        canAddCharacters={false}
      />
    );

    expect(
      screen.queryByRole("button", { name: "Refresh" })
    ).not.toBeInTheDocument();
  });

  it("cancels the old dossier read when navigating to another character", async () => {
    vi.useFakeTimers();
    let resolveOld!: (response: Response) => void;
    const fetchMock = vi.fn().mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveOld = resolve;
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const view = render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(initial, "scanning")}
        jobId={null}
      />
    );
    await startFirstLiveEvidenceRead();
    const signal = fetchMock.mock.calls[0]?.[1].signal as AbortSignal;
    view.rerender(
      <DossierPageClient
        identity={{ ...identity, name: "other" }}
        initialDossier={withEvidenceState(expanded, "complete")}
        jobId={null}
      />
    );
    expect(signal.aborted).toBe(true);
    await act(async () => {
      resolveOld(
        Response.json(withEvidenceState(partiallyExpanded, "partial"))
      );
    });
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByText("Partial evidence")).not.toBeInTheDocument();
  });

  it("keeps an open character dialog and its draft while evidence refreshes", async () => {
    const user = userEvent.setup();
    let resolveRead!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockReturnValue(
        new Promise<Response>((resolve) => {
          resolveRead = resolve;
        })
      )
    );
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(initial, "scanning")}
        jobId={null}
      />
    );
    await waitForFirstLiveEvidenceRead();
    await user.click(screen.getByRole("button", { name: "Add character" }));
    const textbox = screen.getByRole("textbox", { name: "Character/URL" });
    await user.type(textbox, "Ryalts");
    await act(async () => {
      resolveRead(Response.json(withEvidenceState(expanded, "complete")));
    });
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Character/URL" })).toHaveValue(
      "Ryalts"
    );
  });

  it("allows manual refresh to recover after a terminal live-read error", async () => {
    const user = userEvent.setup();
    let reads = 0;
    const fetchMock = vi.fn((input: string) => {
      if (input.endsWith("/refresh"))
        return Promise.resolve(
          Response.json({ mode: "light", lastCollectedAt: null })
        );
      reads += 1;
      return Promise.resolve(
        reads === 1
          ? Response.json({}, { status: 403 })
          : Response.json(
              withEvidenceState(
                reads === 2 ? partiallyExpanded : expanded,
                reads === 2 ? "scanning" : "complete"
              )
            )
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(initial, "scanning")}
        jobId={null}
      />
    );
    await waitForFirstLiveEvidenceRead();
    expect(screen.getByRole("alert")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitForFirstLiveEvidenceRead();
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(`${dossierPath}/refresh`, {
      method: "POST",
      headers: {}
    });
    expect(reads).toBe(3);
    // The live read is a poll and the read after Refresh says so (#863).
    expect(fetchMock).toHaveBeenCalledWith(
      dossierPath,
      expect.objectContaining({
        headers: expect.objectContaining({ "x-dossier-read": "poll" })
      })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      dossierPath,
      expect.objectContaining({
        headers: expect.objectContaining({ "x-dossier-read": "refresh" })
      })
    );
  });

  it.each(["network", "server"])(
    "retries a %s failure while leaving manual refresh usable",
    async (failure) => {
      vi.useFakeTimers();
      const fetchMock = vi.fn();
      if (failure === "network")
        fetchMock.mockRejectedValueOnce(new Error("offline"));
      else fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
      fetchMock.mockResolvedValueOnce(
        Response.json(withEvidenceState(expanded, "complete"))
      );
      vi.stubGlobal("fetch", fetchMock);
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={withEvidenceState(initial, "scanning")}
          jobId={null}
        />
      );
      await startFirstLiveEvidenceRead();
      expect(screen.getByText("Initial evidence")).toBeVisible();
      expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
      await act(() => vi.advanceTimersByTimeAsync(9_999));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByText("Expanded evidence")).toBeVisible();
    }
  );

  it.each(["excluded", "demo", "legacy"])(
    "does not poll %s evidence",
    async (kind) => {
      vi.useFakeTimers();
      const source = withEvidenceState(expanded, "scanning");
      const snapshot = {
        ...source,
        characters: source.characters.map((character) => ({
          ...character,
          ...(kind === "excluded" ? { excluded: true as const } : {}),
          ...(kind === "legacy"
            ? { evidenceState: undefined, researchState: "gathering" as const }
            : {})
        }))
      };
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={snapshot}
          jobId={null}
          canAddCharacters={kind !== "demo"}
        />
      );
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("shows each character's outcome when a tier search press could queue nothing", async () => {
    // A 503 from the search still says what happened to each character
    // (#494 review), so it is an answer, not a bare failure.
    const settled = withEvidenceState(expanded, "complete");
    const raid = settled.raids[0]!;
    const fetchMock = vi.fn(async () =>
      Response.json(
        {
          state: "failed",
          searchableAgainAt: null,
          characters: [
            {
              key: identity,
              displayName: "Ryii",
              outcome: "failed",
              searchableAgainAt: null
            }
          ]
        },
        { status: 503 }
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={settled}
        jobId={null}
      />
    );

    await userEvent.click(
      screen.getByRole("button", {
        name: `Search guild logs for ${raid.raidName}`
      })
    );

    expect(
      await screen.findByRole("list", {
        name: `${raid.raidName} search by character`
      })
    ).toHaveTextContent("Ryii: failed: could not be queued");
  });

  it("holds every tier when a search is refused by the limit, until it resets", async () => {
    // Break caught (#853): a 429 threw, so the page said the search failed
    // and left the button inviting the same press again.
    vi.useFakeTimers();
    const settled = withEvidenceState(expanded, "complete");
    const raid = settled.raids[0]!;
    const two = {
      ...settled,
      raids: [raid, { ...raid, raidId: "second", raidName: "Second tier" }]
    };
    const fetchMock = vi.fn(async () =>
      Response.json(
        { error: { code: "rate_limited", message: "Too many requests." } },
        { status: 429, headers: { "retry-after": "600" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={two}
        jobId={null}
      />
    );
    const button = (name: string) =>
      screen.getByRole("button", { name: `Search guild logs for ${name}` });

    await act(async () => button(raid.raidName).click());

    for (const name of [raid.raidName, "Second tier"]) {
      expect(button(name)).toBeDisabled();
      expect(button(name)).toHaveAccessibleDescription(
        /^Search limit reached\. You can search again at /
      );
    }
    expect(screen.queryByText(/could not be queued/)).not.toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(599_000));
    expect(button("Second tier")).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(button(raid.raidName)).toBeEnabled();
    expect(button("Second tier")).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([null, "later", "1e300"])(
    "gives no reset time for a refusal whose Retry-After is %s",
    async (retryAfter) => {
      const settled = withEvidenceState(expanded, "complete");
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(null, {
              status: 429,
              headers: retryAfter ? { "retry-after": retryAfter } : {}
            })
        )
      );
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={settled}
          jobId={null}
        />
      );
      const button = screen.getByRole("button", {
        name: /^Search guild logs for/
      });

      await userEvent.click(button);

      expect(
        await screen.findByText(/The time it resets is not known/)
      ).toBeVisible();
      expect(button).toBeEnabled();
    }
  );

  it("lets a limit with no time left be tried again at once", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, { status: 429, headers: { "retry-after": "0" } })
      )
    );
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(expanded, "complete")}
        jobId={null}
      />
    );
    const button = screen.getByRole("button", {
      name: /^Search guild logs for/
    });

    await act(async () => button.click());
    await act(() => vi.advanceTimersByTimeAsync(1));

    expect(button).toBeEnabled();
    expect(screen.getByText("You can search again now.")).toBeVisible();
  });

  it.each(["the search fails", "polling stops"])(
    "frees a tier held by another tier's search when %s",
    async (ending) => {
      vi.useFakeTimers();
      const settled = withEvidenceState(expanded, "complete");
      const raid = settled.raids[0]!;
      const withSearch = (state: "running" | "failed") => ({
        ...settled,
        raids: [
          {
            ...raid,
            tierSearch: {
              state: state === "running" ? state : ("searched" as const),
              searchedAt: "2026-09-23T06:00:00.000Z",
              searchableAgainAt: "2026-09-24T06:00:00.000Z",
              characters: [{ key: identity, displayName: "Ryii", state }]
            }
          },
          { ...raid, raidId: "second", raidName: "Second tier" }
        ]
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          ending === "polling stops"
            ? Response.json({}, { status: 404 })
            : Response.json(withSearch("failed"))
        )
      );
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={withSearch("running")}
          jobId={null}
        />
      );
      const second = screen.getByRole("button", {
        name: "Search guild logs for Second tier"
      });
      expect(second).toBeDisabled();
      expect(second).toHaveAccessibleDescription(/is being searched/);

      await act(() => vi.advanceTimersByTimeAsync(1_000));

      expect(second).toBeEnabled();
    }
  );

  it("keeps a busy answer when the re-read after it fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method !== "POST") throw new Error("offline");
        return Response.json(
          {
            state: "busy",
            searchableAgainAt: null,
            characters: [
              {
                key: identity,
                displayName: "Ryii",
                outcome: "busy",
                searchableAgainAt: null
              }
            ]
          },
          { status: 409 }
        );
      })
    );
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(expanded, "complete")}
        jobId={null}
      />
    );

    await userEvent.click(
      screen.getByRole("button", { name: /^Search guild logs for/ })
    );

    expect(await screen.findByText(/another collection was/)).toBeVisible();
    expect(screen.queryByText(/could not be queued/)).not.toBeInTheDocument();
  });

  it("holds a tier while its character is busy and frees it without a reload", async () => {
    vi.useFakeTimers();
    const settled = withEvidenceState(expanded, "complete");
    const collecting = withEvidenceState(expanded, "scanning");
    let read = collecting;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Response.json(
            {
              state: "busy",
              searchableAgainAt: null,
              characters: [
                {
                  key: identity,
                  displayName: "Ryii",
                  outcome: "busy",
                  searchableAgainAt: null
                }
              ]
            },
            { status: 409 }
          )
        : Response.json(read)
    );
    vi.stubGlobal("fetch", fetchMock);
    // Shown before the collection began, so the press is what finds it.
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={settled}
        jobId={null}
      />
    );
    const button = screen.getByRole("button", {
      name: /^Search guild logs for/
    });
    expect(button).toBeEnabled();

    await act(async () => button.click());
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(
      /This character's evidence is being collected/
    );

    read = settled;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(button).toBeEnabled();
    expect(button).not.toHaveAccessibleDescription(/being collected/);
  });

  it("follows a tier search in flight for a character the list does not show", async () => {
    // Break caught (#449): polling followed only the listed characters, so a
    // search queued for one beyond the display cap was never seen to finish.
    vi.useFakeTimers();
    const settled = withEvidenceState(expanded, "complete");
    const searching = {
      ...settled,
      raids: settled.raids.map((raid) => ({
        ...raid,
        tierSearch: {
          state: "queued" as const,
          searchedAt: "2026-09-23T06:00:00.000Z",
          searchableAgainAt: "2026-09-24T06:00:00.000Z",
          characters: [
            {
              key: { region: "eu" as const, realm: "silvermoon", name: "far" },
              displayName: "Far",
              state: "queued" as const,
              searchedAt: "2026-09-23T06:00:00.000Z",
              searchableAgainAt: "2026-09-24T06:00:00.000Z"
            }
          ]
        }
      }))
    };
    const fetchMock = vi.fn(async () => Response.json(settled));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={searching}
        jobId={null}
      />
    );

    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The read showed no search in flight, so polling stops there.
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps credential headers and no-store on a live dossier read", async () => {
    vi.useFakeTimers();
    writeStoredCredentials({
      blizzardClientId: "id",
      blizzardClientSecret: "secret",
      raiderIoAccessKey: "",
      wclClientId: "",
      wclClientSecret: ""
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        Response.json(withEvidenceState(expanded, "complete"))
      );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(initial, "scanning")}
        jobId={null}
      />
    );
    await startFirstLiveEvidenceRead();
    expect(fetchMock).toHaveBeenCalledWith(
      dossierPath,
      expect.objectContaining({
        cache: "no-store",
        signal: expect.any(AbortSignal),
        headers: expect.objectContaining({
          "x-blizzard-client-id": "id",
          "x-blizzard-client-secret": "secret"
        })
      })
    );
  });

  it.each(["15", "Mon, 21 Sep 2026 12:00:15 GMT"])(
    "honors Retry-After %s without clearing visible evidence",
    async (retryAfter) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-21T12:00:00Z"));
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, {
            status: 429,
            headers: { "retry-after": retryAfter }
          })
        )
        .mockResolvedValueOnce(
          Response.json(withEvidenceState(expanded, "complete"))
        );
      vi.stubGlobal("fetch", fetchMock);
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={withEvidenceState(initial, "scanning")}
          jobId={null}
        />
      );
      await startFirstLiveEvidenceRead();
      await act(() =>
        vi.advanceTimersByTimeAsync(retryAfter === "15" ? 14_999 : 13_999)
      );
      expect(screen.getByText("Initial evidence")).toBeVisible();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByText("Expanded evidence")).toBeVisible();
    }
  );

  it.each([401, 403, 404, 200])(
    "stops on terminal response %s and retains evidence",
    async (status) => {
      vi.useFakeTimers();
      const fetchMock = vi
        .fn()
        .mockResolvedValue(Response.json({}, { status }));
      vi.stubGlobal("fetch", fetchMock);
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={withEvidenceState(initial, "scanning")}
          jobId={null}
        />
      );
      await startFirstLiveEvidenceRead();
      expect(screen.getByRole("alert")).toHaveTextContent(
        status === 404
          ? "This applicant dossier was not found."
          : status === 200
            ? "The dossier returned an unexpected response."
            : "The dossier could not be loaded."
      );
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Initial evidence")).toBeVisible();
      expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
    }
  );

  it.each([
    ["an empty body", ""],
    ["a truncated body", JSON.stringify(expanded).slice(0, -40)],
    ["a body that is not JSON", "<html></html>"],
    ["no root", JSON.stringify({ ...expanded, root: undefined })],
    ["no characters", JSON.stringify({ ...expanded, characters: undefined })],
    ["no raids", JSON.stringify({ ...expanded, raids: undefined })],
    [
      "a boss state this page does not know",
      JSON.stringify(expanded).replace('"state":"kill"', '"state":"withheld"')
    ]
  ])("reports %s as unexpected on the first read", async (_name, body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body))
    );
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The dossier returned an unexpected response."
    );
    expect(screen.queryByText("Expanded evidence")).not.toBeInTheDocument();
  });

  it("does not run the full contract over a dossier it reads", async () => {
    const full = vi.spyOn(applicantDossierSchema, "safeParse");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(expanded))
    );
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );
    expect(await screen.findByText("Expanded evidence")).toBeVisible();
    expect(full).not.toHaveBeenCalled();
    full.mockRestore();
  });

  it("does not poll initially terminal evidence even with gathering research", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(
          {
            ...expanded,
            research: { ...expanded.research, state: "gathering" }
          },
          "complete"
        )}
        jobId={null}
      />
    );
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  });

  it.each([
    ["waiting", withEvidenceState(initial, "waiting")],
    ["scanning", withEvidenceState(initial, "scanning")],
    [
      "partial past its retry time",
      resuming(withEvidenceState(initial, "partial"))
    ],
    [
      "refreshing",
      {
        ...initial,
        characters: withEvidenceState(initial, "complete").characters.map(
          (character) => ({ ...character, researchState: "gathering" as const })
        )
      }
    ]
  ] as const)(
    "updates %s evidence without using research.state",
    async (_state, initialDossier) => {
      vi.useFakeTimers();
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          Response.json(withEvidenceState(expanded, "complete"))
        );
      vi.stubGlobal("fetch", fetchMock);
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={initialDossier}
          jobId={null}
        />
      );
      expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
      await act(async () => {
        await Promise.resolve();
      });
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(screen.getByText("Expanded evidence")).toBeVisible();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
    }
  );

  it("stops polling partial evidence that is final (#663)", async () => {
    // Break caught: a finished partial run was polled as if more were coming,
    // so an open tab re-read the whole dossier every 10 s until it closed.
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        Response.json(withEvidenceState(partiallyExpanded, "partial"))
      );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(initial, "scanning")}
        jobId={null}
      />
    );
    await startFirstLiveEvidenceRead();
    expect(screen.getByText("Partial evidence")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  });

  it("reads partial evidence again at its retry time, then follows the run it queues (#663)", async () => {
    vi.useFakeTimers();
    const resumesAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(withEvidenceState(partiallyExpanded, "waiting"))
      )
      .mockResolvedValue(
        Response.json(withEvidenceState(expanded, "complete"))
      );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={resuming(
          withEvidenceState(initial, "partial"),
          resumesAt
        )}
        jobId={null}
      />
    );
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
    expect(fetchMock).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Partial evidence")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reads at once a retry time that passed before its snapshot arrived (#663)", async () => {
    // Break caught: the wake-up timer was armed only for times still ahead,
    // and the clock the poll is judged by moved only when it fired, so a
    // retry time already behind the wall clock was neither due nor timed.
    vi.useFakeTimers();
    const passed = new Date(Date.now() + 500).toISOString();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          resuming(withEvidenceState(partiallyExpanded, "partial"), passed)
        )
      )
      .mockResolvedValue(
        Response.json(withEvidenceState(expanded, "complete"))
      );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(initial, "scanning")}
        jobId={null}
      />
    );
    await startFirstLiveEvidenceRead();
    expect(screen.getByText("Partial evidence")).toBeVisible();
    // Due already, so the wake-up fires without waiting; each act renders
    // once, at its end, so the wake-up and the read it starts get one each.
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 404, 200])(
    "retains a newer terminal discovery response %s when an older live snapshot arrives",
    async (status) => {
      vi.useFakeTimers();
      let resolveOlder!: (response: Response) => void;
      const older = new Promise<Response>((resolve) => {
        resolveOlder = resolve;
      });
      let reads = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string) => {
          if (input === `/api/dossiers/jobs/${jobId}`) {
            return Promise.resolve(
              Response.json({ status: "complete", error: null })
            );
          }
          reads += 1;
          return reads === 1
            ? older
            : Promise.resolve(Response.json({}, { status }));
        })
      );
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={withEvidenceState(initial, "scanning")}
          jobId={jobId}
        />
      );
      await flushAsyncWork();
      await startFirstLiveEvidenceRead();
      const terminalMessage = screen.getByRole("alert").textContent;
      expect(screen.getByText("Initial evidence")).toBeVisible();
      await act(async () => {
        resolveOlder(Response.json(withEvidenceState(expanded, "complete")));
      });
      expect(screen.getByRole("alert")).toHaveTextContent(terminalMessage);
      expect(screen.getByText("Initial evidence")).toBeVisible();
      expect(screen.queryByText("Expanded evidence")).not.toBeInTheDocument();
    }
  );

  it("does not let an older dossier response replace a newer terminal response", async () => {
    vi.useFakeTimers();
    let resolveOlder!: (response: Response) => void;
    const older = new Promise<Response>((resolve) => {
      resolveOlder = resolve;
    });
    let dossierCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        if (input === `/api/dossiers/jobs/${jobId}`)
          return Promise.resolve(
            Response.json({ status: "complete", error: null })
          );
        dossierCalls += 1;
        if (dossierCalls === 2) return older;
        if (dossierCalls > 3) return new Promise<Response>(() => undefined);
        return Promise.resolve(
          Response.json(
            withEvidenceState(
              dossierCalls === 1 ? initial : expanded,
              dossierCalls === 1 ? "scanning" : "complete"
            )
          )
        );
      })
    );
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(initial, "scanning")}
        jobId={jobId}
      />
    );
    await flushAsyncWork();
    await startFirstLiveEvidenceRead();
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    await act(async () => {
      resolveOlder(
        Response.json(withEvidenceState(partiallyExpanded, "partial"))
      );
    });
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByText("Partial evidence")).not.toBeInTheDocument();
  });

  it("announces both completions in a scanning complete scanning complete cycle", async () => {
    vi.useFakeTimers();
    let resolveSecondCompletion!: (response: Response) => void;
    const secondCompletion = new Promise<Response>((resolve) => {
      resolveSecondCompletion = resolve;
    });
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        if (input.endsWith("/refresh")) {
          return Promise.resolve(
            Response.json({ mode: "full", lastCollectedAt: null })
          );
        }
        reads += 1;
        if (reads === 3) return secondCompletion;
        return Promise.resolve(
          Response.json(
            withEvidenceState(expanded, reads === 1 ? "complete" : "scanning")
          )
        );
      })
    );
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(initial, "scanning")}
        jobId={null}
      />
    );
    expect(
      screen.getByRole("status", { name: "Evidence collection updates" })
    ).toBeEmptyDOMElement();
    await startFirstLiveEvidenceRead();
    const announcement = screen.getByRole("status", {
      name: "Ryii evidence collection is complete."
    });
    const messages: (string | null)[] = [];
    const observer = new MutationObserver(() =>
      messages.push(announcement.textContent)
    );
    observer.observe(announcement, {
      childList: true,
      characterData: true,
      subtree: true
    });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await flushAsyncWork();
      // Advance the poll deliberately. With a real wall-clock wait, a poll can
      // race the click and consume this response before the refresh does.
      await startFirstLiveEvidenceRead();
      await act(async () => {
        resolveSecondCompletion(
          Response.json(withEvidenceState(expanded, "complete"))
        );
      });
      expect(
        screen.getByRole("status", {
          name: "Ryii evidence collection is complete."
        })
      ).toHaveTextContent("Ryii evidence collection is complete.");
      expect(messages).toEqual(["", "Ryii evidence collection is complete."]);
    } finally {
      observer.disconnect();
    }
  });

  it("announces partial and complete evidence changes once", async () => {
    vi.useFakeTimers();
    const partial = resuming(withEvidenceState(partiallyExpanded, "partial"));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json(partial))
      .mockResolvedValueOnce(Response.json(partial))
      .mockResolvedValueOnce(
        Response.json(withEvidenceState(expanded, "complete"))
      );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(initial, "scanning")}
        jobId={null}
      />
    );
    await startFirstLiveEvidenceRead();
    const announcement = screen.getByRole("status", {
      name: "Ryii evidence collection is partial."
    });
    expect(announcement).toHaveAttribute("aria-live", "polite");
    const changes = vi.fn();
    const observer = new MutationObserver(changes);
    observer.observe(announcement, {
      childList: true,
      characterData: true,
      subtree: true
    });
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(changes).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(
      screen.getAllByRole("status", {
        name: "Ryii evidence collection is complete."
      })
    ).toHaveLength(1);
    expect(changes).toHaveBeenCalledTimes(1);
    observer.disconnect();
  });

  it("announces each non-excluded character's evidence transition", async () => {
    // Break caught: one character completing could be hidden by another still scanning.
    vi.useFakeTimers();
    const rootCompleteAltScanning = withCharacterEvidenceStates(initial, {
      ryii: "complete",
      ryalts: "scanning"
    });
    const rootCompleteAltPartial = withCharacterEvidenceStates(initial, {
      ryii: "complete",
      ryalts: "partial"
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(rootCompleteAltScanning))
        .mockResolvedValueOnce(Response.json(rootCompleteAltPartial))
    );
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withCharacterEvidenceStates(initial, {
          ryii: "scanning",
          ryalts: "scanning"
        })}
        jobId={null}
      />
    );

    await startFirstLiveEvidenceRead();
    expect(
      screen.getByRole("status", {
        name: "Ryii evidence collection is complete."
      })
    ).toHaveTextContent("Ryii evidence collection is complete.");

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(
      screen.getByRole("status", {
        name: "Ryalts evidence collection is partial."
      })
    ).toHaveTextContent("Ryalts evidence collection is partial.");
  });
});

describe("DossierPageClient staged research", () => {
  it("does not offer section links before a dossier has loaded", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {}))
    );
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );
    expect(
      screen.queryByRole("navigation", { name: "Dossier sections" })
    ).toBeNull();
  });

  it("links to rendered dossier sections and each raid without linking absent limitations", () => {
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={{
          ...expanded,
          raids: [
            ...expanded.raids,
            {
              ...expanded.raids[0]!,
              raidId: "second-tier",
              raidName: "Second tier"
            }
          ]
        }}
        jobId={null}
      />
    );

    const navigation = screen.getByRole("navigation", {
      name: "Dossier sections"
    });
    expect(
      within(navigation).getByRole("link", { name: "Connected characters" })
    ).toBeVisible();
    expect(
      within(navigation).getByRole("link", { name: "Historic Cutting Edge" })
    ).toBeVisible();
    expect(
      within(navigation).getByRole("link", {
        name: "Historic Mythic boss evidence"
      })
    ).toBeVisible();
    expect(
      within(navigation).getByRole("link", { name: "Raid: Expanded evidence" })
    ).toBeVisible();
    expect(
      within(navigation).getByRole("link", { name: "Raid: Second tier" })
    ).toBeVisible();
    expect(
      within(navigation).queryByRole("link", { name: "Data limitations" })
    ).toBeNull();
    expect(
      within(navigation).getByRole("link", { name: "Raid: Second tier" })
    ).toHaveAttribute("href", "#dossier-raid-second-tier");
    expect(document.getElementById("dossier-raid-second-tier")).toBeVisible();
  });

  it("shows a provider reset countdown at the top of the dossier", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-15T12:00:00.000Z"));

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={rateLimited}
        jobId={null}
      />
    );

    const heading = screen
      .getByRole("heading", { name: "Ryii" })
      .closest("header");
    expect(heading).not.toBeNull();
    expect(heading).toHaveTextContent("Raider.IO limit resets in 2m 5s");
  });

  it("shows one wait, and no limit, for several capped characters", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-15T12:00:00.000Z"));

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={{
          ...expanded,
          limitations: [25, 21, 23, 22, 24].map((minutes) => ({
            source: "warcraft_logs" as const,
            character: { ...identity, name: `invented${minutes}` },
            code: "request_cap" as const,
            message: "History is incomplete.",
            affects: "kill_history" as const,
            recovery: "automatic" as const,
            observedAt: "2026-09-15T11:55:00.000Z",
            retryAt: `2026-09-15T12:${minutes}:00.000Z`
          }))
        }}
        jobId={null}
      />
    );

    const heading = screen
      .getByRole("heading", { name: "Ryii" })
      .closest("header")!;
    expect(
      within(heading).getAllByText(/^More Warcraft Logs history .* in \d+m$/)
    ).toHaveLength(1);
    expect(heading).toHaveTextContent("More Warcraft Logs history due in 21m");
    expect(heading).not.toHaveTextContent(/limit/i);
  });

  it("moves the identity into the centered header after the heading scrolls away", async () => {
    // The badge is portalled into the slot the site header owns, so the header
    // grid keeps it clear of the search controls.
    const headerSlot = document.createElement("div");
    headerSlot.id = headerIdentitySlotId;
    document.body.append(headerSlot);

    let observe: ((entries: IntersectionObserverEntry[]) => void) | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: IntersectionObserverEntry[]) => void) {
          observe = callback;
        }
        observe() {}
        disconnect() {}
      }
    );

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={expanded}
        jobId={null}
      />
    );

    expect(
      screen.queryByRole("group", { name: "Current character" })
    ).toBeNull();
    act(() =>
      observe?.([{ isIntersecting: false } as IntersectionObserverEntry])
    );

    const badge = await screen.findByRole("group", {
      name: "Current character"
    });
    expect(badge).toHaveTextContent("RyiiEU · silvermoon");
    expect(headerSlot).toContainElement(badge);
  });

  it("names the guild in the heading, as the tab title already does", () => {
    // Break caught: the tab read "Ryii <Rancour> @ Silvermoon" while the <h1>
    // read "Ryii" alone, which reads as a bug rather than a choice.
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={guilded}
        jobId={null}
      />
    );

    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toHaveTextContent("Ryii<Rancour>");
    expect(document.title).toBe("Ryii <Rancour> @ Silvermoon · Who");
  });

  it("keeps the realm out of the heading, and off the guild", () => {
    // Break caught: the realm already sits on the .identity-meta line beneath,
    // and Rancour is a Draenor guild, so a realm suffix there would be false.
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={guilded}
        jobId={null}
      />
    );

    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toHaveTextContent("Ryii<Rancour>");
    expect(heading).not.toHaveTextContent(/silvermoon|draenor/i);
    expect(
      heading.closest("header")?.querySelector(".identity-meta")
    ).toHaveTextContent("EU · silvermoon");
  });

  it("names the guild in the header identity badge too", async () => {
    // Break caught: the badge is the same subject-of-the-page identity as the
    // <h1>, so leaving it alone would keep one place the guild goes missing.
    const headerSlot = document.createElement("div");
    headerSlot.id = headerIdentitySlotId;
    document.body.append(headerSlot);

    let observe: ((entries: IntersectionObserverEntry[]) => void) | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: IntersectionObserverEntry[]) => void) {
          observe = callback;
        }
        observe() {}
        disconnect() {}
      }
    );

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={guilded}
        jobId={null}
      />
    );
    act(() =>
      observe?.([{ isIntersecting: false } as IntersectionObserverEntry])
    );

    const badge = await screen.findByRole("group", {
      name: "Current character"
    });
    expect(badge).toHaveTextContent("Ryii<Rancour>EU · silvermoon");
  });

  it("leaves the guild off the names inline in kill rows", () => {
    // Break caught: flipping DossierCharacterName's showGuild default instead of
    // passing it at the two heading call sites would bury the evidence beside
    // every inline mention. This is the regression that default exists to stop.
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={guilded}
        jobId={null}
      />
    );

    const killRow = document.querySelector(".dossier-boss-first-kill");
    expect(killRow).not.toBeNull();
    expect(killRow).toHaveTextContent("Ryii");
    expect(killRow).not.toHaveTextContent("Rancour");
  });

  it("shows a loading indicator while applicant research is in progress", () => {
    // Break caught: an in-progress dossier could show only static text, making
    // it unclear that background research is still active.
    vi.stubGlobal("fetch", () => new Promise<Response>(() => undefined));

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );

    const status = screen.getByRole("status", { name: "" });
    expect(status).toBeVisible();
    expect(status).toHaveTextContent("Researching applicant dossier…");
    expect(status.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
  });

  it("shows the read the shell started rather than reading again", async () => {
    const fetchMock = vi.fn((input: string) =>
      input === dossierPath
        ? Promise.resolve(Response.json(expanded))
        : Promise.reject(new Error(`Unexpected request: ${input}`))
    );
    vi.stubGlobal("fetch", fetchMock);
    runShellScript();

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );

    expect(await screen.findByText("Expanded evidence")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("follows a job's research from the read the shell started", async () => {
    const fetchMock = vi.fn((input: string) => {
      if (input === dossierPath) return Promise.resolve(discoveryNotReady());
      if (input === `${dossierPath}?scope=initial`)
        return Promise.resolve(Response.json(initial));
      if (input === `/api/dossiers/jobs/${jobId}`)
        return new Promise<Response>(() => undefined);
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    runShellScript();

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );

    expect(await screen.findByText("Initial evidence")).toBeVisible();
    expect(
      fetchMock.mock.calls.filter(([input]) => input === dossierPath)
    ).toHaveLength(1);
  });

  it("starts linked research for a direct visit, then shows initial evidence", async () => {
    // Break caught: a direct visit lacked the job identifier required to poll
    // linked-character research, leaving it permanently root-only.
    vi.stubGlobal("fetch", (input: string) => {
      if (input === dossierPath) {
        return Promise.resolve(
          Response.json(
            {
              error: {
                code: "discovery_not_ready",
                message: "Discovery is still in progress."
              }
            },
            { status: 409 }
          )
        );
      }
      if (input === "/api/dossiers") {
        return Promise.resolve(
          Response.json(
            { kind: "job", jobId, status: "queued" },
            { status: 202 }
          )
        );
      }
      if (input === `${dossierPath}?scope=initial`) {
        return Promise.resolve(Response.json(initial));
      }
      if (input === `/api/dossiers/jobs/${jobId}`)
        return new Promise<Response>(() => undefined);
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );

    expect(await screen.findByText("Initial evidence")).toBeVisible();
    expect(screen.getByText(/research is still running/i)).toBeVisible();
    expect(
      screen.queryByText("Loading applicant dossier…")
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("starts linked research after a direct visit immediately returns stored root evidence", async () => {
    // Break caught: returning root-only evidence with HTTP 200 could suppress
    // the discovery start that used to be triggered by the missing-snapshot
    // response, leaving connected characters permanently unknown.
    const fetchMock = vi.fn((input: string, init?: RequestInit) => {
      if (input === dossierPath)
        return Promise.resolve(Response.json(storedRootOnly));
      if (input === "/api/dossiers") {
        expect(JSON.parse(String(init?.body))).toEqual({
          characterUrl: "https://raider.io/characters/eu/silvermoon/ryii"
        });
        return Promise.resolve(
          Response.json(
            { kind: "job", jobId, status: "queued" },
            { status: 202 }
          )
        );
      }
      if (input === `${dossierPath}?scope=initial`)
        return Promise.resolve(Response.json(storedRootOnly));
      if (input === `/api/dossiers/jobs/${jobId}`)
        return new Promise<Response>(() => undefined);
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );

    expect(await screen.findByText("Initial evidence")).toBeVisible();
    expect(
      screen.getByText(/linked-character research is pending/i)
    ).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/dossiers",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          characterUrl: "https://raider.io/characters/eu/silvermoon/ryii"
        })
      })
    );
  });

  it("keeps stored root evidence and marks linked research failed when its direct start fails", async () => {
    // Break caught: the new root-only success response could leave its pending
    // spinner in place after the following discovery-start request failed.
    vi.stubGlobal("fetch", (input: string) => {
      if (input === dossierPath)
        return Promise.resolve(Response.json(storedRootOnly));
      if (input === "/api/dossiers") {
        return Promise.resolve(
          Response.json(
            {
              error: {
                code: "search_failed",
                message: "The applicant research could not be started."
              }
            },
            { status: 503 }
          )
        );
      }
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );

    expect(await screen.findByText("Initial evidence")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The applicant research could not be started."
    );
    expect(
      screen.getByText(
        /linked-character research failed;.*only the submitted character/i
      )
    ).toBeVisible();
    expect(
      screen.queryByText(/linked-character research is pending/i)
    ).not.toBeInTheDocument();
  });

  it("shows a start failure for a direct visit", async () => {
    // Break caught: a failed direct-start request could be hidden behind
    // partial dossier evidence or a persistent loading indicator.
    vi.stubGlobal("fetch", (input: string) => {
      if (input === dossierPath) {
        return Promise.resolve(
          Response.json(
            {
              error: {
                code: "discovery_not_ready",
                message: "Discovery is still in progress."
              }
            },
            { status: 409 }
          )
        );
      }
      if (input === "/api/dossiers") {
        return Promise.resolve(
          Response.json(
            {
              error: {
                code: "search_failed",
                message: "The dossier request conflicted."
              }
            },
            { status: 409 }
          )
        );
      }
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The dossier request conflicted."
    );
    expect(
      screen.queryByText("Loading applicant dossier…")
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Initial evidence")).not.toBeInTheDocument();
  });

  it("shows character absence without starting a job poll", async () => {
    // Break caught: a confirmed absent root could be rendered as a generic
    // dossier 404 only after the page had already started polling a job.
    const fetchMock = vi.fn((input: string) => {
      if (input === dossierPath) {
        return Promise.resolve(
          Response.json(
            {
              error: {
                code: "discovery_not_ready",
                message: "Discovery is still in progress."
              }
            },
            { status: 409 }
          )
        );
      }
      if (input === "/api/dossiers") {
        return Promise.resolve(
          Response.json(
            {
              error: {
                code: "character_not_found",
                message: "The character was not found."
              }
            },
            { status: 404 }
          )
        );
      }
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The character was not found."
    );
    expect(
      fetchMock.mock.calls.some(([input]) =>
        String(input).startsWith("/api/dossiers/jobs/")
      )
    ).toBe(false);
  });

  it("keeps an admission timeout visibly temporary without polling", async () => {
    const fetchMock = vi.fn((input: string) => {
      if (input === dossierPath) {
        return Promise.resolve(
          Response.json(
            {
              error: {
                code: "discovery_not_ready",
                message: "Discovery is still in progress."
              }
            },
            { status: 409 }
          )
        );
      }
      if (input === "/api/dossiers") {
        return Promise.resolve(
          Response.json(
            {
              error: {
                code: "upstream_unavailable",
                message: "Character data is temporarily unavailable."
              }
            },
            { status: 503 }
          )
        );
      }
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Character data is temporarily unavailable."
    );
    expect(
      fetchMock.mock.calls.some(([input]) =>
        String(input).startsWith("/api/dossiers/jobs/")
      )
    ).toBe(false);
  });

  it("shows initial evidence while queued research polls, then replaces it after completion", async () => {
    // Break caught: polling could be skipped as soon as initial evidence exists,
    // leaving a root-only dossier visible after linked-character research finishes.
    vi.useFakeTimers();
    let statusCalls = 0;
    const fetchMock = vi.fn((input: string) => {
      if (input === `${dossierPath}?scope=initial`) {
        return Promise.resolve(Response.json(initial));
      }
      if (input === `/api/dossiers/jobs/${jobId}`) {
        statusCalls += 1;
        return Promise.resolve(
          Response.json({
            status: statusCalls === 1 ? "queued" : "complete",
            error: null
          })
        );
      }
      if (input === dossierPath)
        return Promise.resolve(
          statusCalls < 2 ? discoveryNotReady() : Response.json(expanded)
        );
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Initial evidence")).toBeVisible();
    expect(screen.getByText("Submitted character")).toBeVisible();
    expect(screen.queryByText("Raider.IO declared")).not.toBeInTheDocument();
    expect(
      screen.getByText(initial.research.message).closest("[aria-live]")
    ).toHaveAttribute("aria-live", "polite");
    expect(
      screen
        .getByText(initial.research.message)
        .closest(".dossier-status")
        ?.querySelector('svg[aria-hidden="true"]')
    ).toBeInTheDocument();
    expect(screen.queryByText("Expanded evidence")).not.toBeInTheDocument();
    const navigation = screen.getByRole("navigation", {
      name: "Dossier sections"
    });
    expect(
      within(navigation).getByRole("link", { name: "Raid: Initial evidence" })
    ).toHaveAttribute("href", "#dossier-raid-initial-evidence");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByText("Initial evidence")).not.toBeInTheDocument();
    expect(
      within(navigation).queryByRole("link", { name: "Raid: Initial evidence" })
    ).toBeNull();
    expect(
      within(navigation).getByRole("link", { name: "Raid: Expanded evidence" })
    ).toHaveAttribute("href", "#dossier-raid-expanded-evidence");
    // Each read names what triggered it, so the server's record can tell a
    // first read from the one after research (#863).
    const triggers = (
      fetchMock.mock.calls as unknown as [string, RequestInit][]
    )
      .filter(([input]) => input.startsWith(dossierPath))
      .map(([input, init]) => [input, init.headers]);
    expect(triggers).toContainEqual([
      `${dossierPath}?scope=initial`,
      expect.objectContaining({ "x-dossier-read": "first" })
    ]);
    expect(triggers).toContainEqual([
      dossierPath,
      expect.objectContaining({ "x-dossier-read": "research" })
    ]);
  });

  it("keeps following research through a transient job status failure", async () => {
    // Break caught: one 5xx from the job status left the page on the root-only
    // view for good, with no read ever showing the completed research.
    vi.useFakeTimers();
    let statusCalls = 0;
    const fetchMock = vi.fn((input: string) => {
      if (input === `${dossierPath}?scope=initial`)
        return Promise.resolve(Response.json(initial));
      if (input === `/api/dossiers/jobs/${jobId}`) {
        statusCalls += 1;
        return Promise.resolve(
          statusCalls === 1
            ? Response.json(
                { error: { code: "search_failed", message: "Try again." } },
                { status: 503 }
              )
            : Response.json({ status: "complete", error: null })
        );
      }
      if (input === dossierPath)
        return Promise.resolve(
          statusCalls < 2 ? discoveryNotReady() : Response.json(expanded)
        );
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );
    await flushAsyncWork();
    expect(screen.getByText("Initial evidence")).toBeVisible();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await flushAsyncWork();
    expect(statusCalls).toBe(2);
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reads completed research again after a transient read failure", async () => {
    // Break caught: the read after completion was the only one, so a single
    // 5xx left the stale snapshot on show while the research had finished.
    vi.useFakeTimers();
    let fullReads = 0;
    const fetchMock = vi.fn((input: string) => {
      if (input === `${dossierPath}?scope=initial`)
        return Promise.resolve(Response.json(initial));
      if (input === `/api/dossiers/jobs/${jobId}`)
        return Promise.resolve(
          Response.json({ status: "complete", error: null })
        );
      if (input === dossierPath) {
        fullReads += 1;
        // The first full read is the page's own known-dossier read, which
        // races the job and may fail quietly; the second follows completion.
        return Promise.resolve(
          fullReads <= 2
            ? Response.json(
                { error: { code: "search_failed", message: "Try again." } },
                { status: 500 }
              )
            : Response.json(expanded)
        );
      }
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );
    await flushAsyncWork();
    expect(fullReads).toBe(2);
    expect(screen.queryByText("Expanded evidence")).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await flushAsyncWork();
    expect(fullReads).toBe(3);
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  function refusal(code: string, status: number, headers: HeadersInit = {}) {
    return Response.json(
      { error: { code, message: `Refused: ${code}.` } },
      { status, headers }
    );
  }

  /** A job page whose status answers come from `status`, in call order. */
  function renderJobPage(status: (call: number) => Promise<Response>) {
    let statusCalls = 0;
    const fetchMock = vi.fn((input: string) => {
      if (input === `${dossierPath}?scope=initial`)
        return Promise.resolve(Response.json(initial));
      if (input === `/api/dossiers/jobs/${jobId}`) {
        statusCalls += 1;
        return status(statusCalls);
      }
      if (input === dossierPath)
        return Promise.resolve(
          statusCalls === 0 ? discoveryNotReady() : Response.json(expanded)
        );
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );
    return { statusCalls: () => statusCalls };
  }

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    await flushAsyncWork();
  }

  it("says a lasting server failure on the job, then clears it when research completes", async () => {
    // Break caught: retrying without a bound left the page on "Researching"
    // for as long as the server failed, indistinguishable from slow research.
    vi.useFakeTimers();
    let failing = true;
    const page = renderJobPage(() =>
      Promise.resolve(
        failing
          ? refusal("upstream_unavailable", 503)
          : Response.json({ status: "complete", error: null })
      )
    );
    await flushAsyncWork();

    // Fast asks still wait for both five failures and 15 continuous seconds.
    await advance(7_000);
    expect(page.statusCalls()).toBe(5);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await advance(7_999);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await advance(1);
    expect(page.statusCalls()).toBe(9);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Refused: upstream_unavailable."
    );
    failing = false;
    await advance(2_000);
    expect(page.statusCalls()).toBe(10);
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  function jobVisibility(initialState: DocumentVisibilityState = "visible") {
    const getter = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue(initialState);
    return (state: DocumentVisibilityState) => {
      getter.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    };
  }

  it("keeps job reads within two seconds through the first 90 seconds", async () => {
    vi.useFakeTimers();
    const readTimes: number[] = [];
    const startedAt = performance.now();
    renderJobPage(() => {
      readTimes.push(performance.now() - startedAt);
      return Promise.resolve(Response.json({ status: "running", error: null }));
    });
    await flushAsyncWork();
    await advance(89_000);
    expect(readTimes.slice(0, 4)).toEqual([0, 1_000, 3_000, 5_000]);
    expect(readTimes).toHaveLength(46);
    expect(readTimes.at(-1)).toBe(89_000);
    await advance(2_000);
    await advance(4_000);
    await advance(8_000);
    expect(readTimes.slice(-3)).toEqual([91_000, 95_000, 103_000]);
  });

  it("requires at least five failed asks even after 15 seconds", async () => {
    vi.useFakeTimers();
    const page = renderJobPage(() =>
      Promise.resolve(refusal("rate_limited", 429, { "retry-after": "10" }))
    );
    await flushAsyncWork();
    await advance(30_000);
    expect(page.statusCalls()).toBe(4);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await advance(10_000);
    expect(page.statusCalls()).toBe(5);
    expect(screen.getByRole("alert")).toBeVisible();
  });

  it("resets the continuous failure clock on a successful active answer", async () => {
    vi.useFakeTimers();
    let failing = true;
    renderJobPage(() =>
      Promise.resolve(
        failing
          ? refusal("upstream_unavailable", 503)
          : Response.json({ status: "running", error: null })
      )
    );
    await flushAsyncWork();
    await advance(7_000);
    failing = false;
    await advance(2_000);
    failing = true;
    await advance(16_000);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await advance(2_000);
    expect(screen.getByRole("alert")).toBeVisible();
  });

  it("schedules no job asks while initially hidden and resumes immediately", async () => {
    vi.useFakeTimers();
    const visibility = jobVisibility("hidden");
    const page = renderJobPage(() =>
      Promise.resolve(Response.json({ status: "running", error: null }))
    );
    await flushAsyncWork();
    await advance(60_000);
    expect(page.statusCalls()).toBe(0);
    await act(async () => visibility("visible"));
    await advance(0);
    expect(page.statusCalls()).toBe(1);
  });

  it("cancels a scheduled ask while hidden without restarting the fast window", async () => {
    vi.useFakeTimers();
    const visibility = jobVisibility();
    const page = renderJobPage(() =>
      Promise.resolve(Response.json({ status: "running", error: null }))
    );
    await flushAsyncWork();
    await act(async () => visibility("hidden"));
    await advance(120_000);
    expect(page.statusCalls()).toBe(1);
    await act(async () => visibility("visible"));
    await advance(0);
    expect(page.statusCalls()).toBe(2);
    await advance(3_999);
    expect(page.statusCalls()).toBe(2);
    await advance(1);
    expect(page.statusCalls()).toBe(3);
  });

  it.each(["5", "Tue, 13 Oct 2026 12:00:05 GMT"])(
    "retains Retry-After %s across hidden replies and resume",
    async (retryAfter) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-13T12:00:00Z"));
      const visibility = jobVisibility();
      let resolveStatus!: (response: Response) => void;
      const page = renderJobPage((call) =>
        call === 1
          ? new Promise<Response>((resolve) => {
              resolveStatus = resolve;
            })
          : Promise.resolve(Response.json({ status: "complete", error: null }))
      );
      await flushAsyncWork();
      await act(async () => {
        visibility("hidden");
        resolveStatus(
          refusal("rate_limited", 429, { "retry-after": retryAfter })
        );
      });
      await advance(2_000);
      await act(async () => visibility("visible"));
      await advance(2_999);
      expect(page.statusCalls()).toBe(1);
      await advance(1);
      expect(page.statusCalls()).toBe(2);
      expect(screen.getByText("Expanded evidence")).toBeVisible();
    }
  );

  it("serializes one pending resume and honours a late in-flight Retry-After", async () => {
    vi.useFakeTimers();
    const visibility = jobVisibility();
    let resolveStatus!: (response: Response) => void;
    const page = renderJobPage((call) =>
      call === 1
        ? new Promise<Response>((resolve) => {
            resolveStatus = resolve;
          })
        : Promise.resolve(Response.json({ status: "complete", error: null }))
    );
    await flushAsyncWork();
    await act(async () => {
      visibility("hidden");
      visibility("visible");
      visibility("hidden");
      visibility("visible");
    });
    await advance(2_000);
    expect(page.statusCalls()).toBe(1);
    await act(async () =>
      resolveStatus(refusal("rate_limited", 429, { "retry-after": "5" }))
    );
    await advance(4_999);
    expect(page.statusCalls()).toBe(1);
    await advance(1);
    expect(page.statusCalls()).toBe(2);
    await act(async () => {
      visibility("hidden");
      visibility("visible");
    });
    await advance(30_000);
    expect(page.statusCalls()).toBe(2);
  });

  function renderCompletionJob(
    status: (call: number) => Promise<Response>,
    full: () => Promise<Response>
  ) {
    let statusCalls = 0;
    let fullReads = 0;
    vi.stubGlobal("fetch", (input: string) => {
      if (input === `${dossierPath}?scope=initial`)
        return Promise.resolve(Response.json(initial));
      if (input === `/api/dossiers/jobs/${jobId}`) return status(++statusCalls);
      if (input === dossierPath)
        return ++fullReads === 1
          ? Promise.resolve(discoveryNotReady())
          : full();
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    const page = render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );
    return {
      ...page,
      statusCalls: () => statusCalls,
      fullReads: () => fullReads
    };
  }

  it("defers a hidden completion's full read until visible", async () => {
    vi.useFakeTimers();
    const visibility = jobVisibility();
    let resolveStatus!: (response: Response) => void;
    const page = renderCompletionJob(
      (call) =>
        call === 1
          ? new Promise<Response>((resolve) => {
              resolveStatus = resolve;
            })
          : Promise.resolve(Response.json({ status: "complete", error: null })),
      () => Promise.resolve(Response.json(expanded))
    );
    await flushAsyncWork();
    expect(page.fullReads()).toBe(1);
    await act(async () => {
      visibility("hidden");
      resolveStatus(Response.json({ status: "complete", error: null }));
    });
    await advance(10_000);
    expect(page.fullReads()).toBe(1);
    expect(screen.queryByText("Expanded evidence")).not.toBeInTheDocument();
    await act(async () => visibility("visible"));
    await advance(0);
    expect(page.statusCalls()).toBe(2);
    expect(page.fullReads()).toBe(2);
    expect(screen.getByText("Expanded evidence")).toBeVisible();
  });

  it("does not overlap or restart a completion read on visibility changes", async () => {
    vi.useFakeTimers();
    const visibility = jobVisibility();
    let resolveFull!: (response: Response) => void;
    const page = renderCompletionJob(
      () => Promise.resolve(Response.json({ status: "complete", error: null })),
      () =>
        new Promise<Response>((resolve) => {
          resolveFull = resolve;
        })
    );
    await flushAsyncWork();
    expect(page.fullReads()).toBe(2);
    await act(async () => {
      visibility("hidden");
      visibility("visible");
    });
    await advance(500);
    expect(page.statusCalls()).toBe(1);
    expect(page.fullReads()).toBe(2);
    await act(async () => resolveFull(Response.json(expanded)));
    await advance(10_000);
    await act(async () => {
      visibility("hidden");
      visibility("visible");
    });
    await advance(10_000);
    expect(page.statusCalls()).toBe(1);
    expect(page.fullReads()).toBe(2);
  });

  it("retains a completion-read Retry-After without polling while hidden", async () => {
    vi.useFakeTimers();
    const visibility = jobVisibility();
    let resolveFull!: (response: Response) => void;
    let completionReads = 0;
    const page = renderCompletionJob(
      () => Promise.resolve(Response.json({ status: "complete", error: null })),
      () =>
        ++completionReads === 1
          ? new Promise<Response>((resolve) => {
              resolveFull = resolve;
            })
          : Promise.resolve(Response.json(expanded))
    );
    await flushAsyncWork();
    await act(async () => {
      visibility("hidden");
      resolveFull(refusal("rate_limited", 429, { "retry-after": "5" }));
    });
    await advance(10_000);
    expect(page.statusCalls()).toBe(1);
    await act(async () => visibility("visible"));
    await advance(0);
    expect(page.statusCalls()).toBe(2);
    expect(screen.getByText("Expanded evidence")).toBeVisible();
  });

  it("does not revive a disposed job after a late reply or visibility event", async () => {
    vi.useFakeTimers();
    const visibility = jobVisibility();
    let resolveStatus!: (response: Response) => void;
    const page = renderCompletionJob(
      () =>
        new Promise<Response>((resolve) => {
          resolveStatus = resolve;
        }),
      () => Promise.resolve(Response.json(expanded))
    );
    await flushAsyncWork();
    page.unmount();
    await act(async () => {
      resolveStatus(Response.json({ status: "running", error: null }));
      visibility("hidden");
      visibility("visible");
    });
    await advance(10_000);
    expect(page.statusCalls()).toBe(1);
    expect(page.fullReads()).toBe(1);
  });

  it("follows research through a dropped connection", async () => {
    // Break caught: a rejected fetch ended the job for good, a worse outcome
    // than the 503 this page already waits out.
    vi.useFakeTimers();
    const page = renderJobPage((call) =>
      call === 1
        ? Promise.reject(new TypeError("Failed to fetch"))
        : Promise.resolve(Response.json({ status: "complete", error: null }))
    );
    await flushAsyncWork();
    await advance(1_000);
    expect(page.statusCalls()).toBe(2);
    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("waits as long as a throttled job status asks", async () => {
    vi.useFakeTimers();
    const page = renderJobPage((call) =>
      Promise.resolve(
        call === 1
          ? refusal("rate_limited", 429, { "retry-after": "5" })
          : Response.json({ status: "complete", error: null })
      )
    );
    await flushAsyncWork();
    await advance(4_000);
    expect(page.statusCalls()).toBe(1);
    await advance(1_000);
    expect(page.statusCalls()).toBe(2);
    expect(screen.getByText("Expanded evidence")).toBeVisible();
  });

  it("shows a missing trusted client boundary at once and stops asking", async () => {
    // A 503, but a deployment fault that waiting never clears.
    vi.useFakeTimers();
    const page = renderJobPage(() =>
      Promise.resolve(refusal("trusted_client_ip_unavailable", 503))
    );
    await flushAsyncWork();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Refused: trusted_client_ip_unavailable."
    );
    await advance(30_000);
    expect(page.statusCalls()).toBe(1);
  });

  it("treats a job that is not found as final", async () => {
    vi.useFakeTimers();
    const page = renderJobPage(() =>
      Promise.resolve(refusal("character_not_found", 404))
    );
    await flushAsyncWork();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Refused: character_not_found."
    );
    await advance(30_000);
    expect(page.statusCalls()).toBe(1);
  });

  it("shows a known account's characters while a new root is researched", async () => {
    // Break caught: arriving from search with a job showed only the searched
    // character until its own discovery finished, although a snapshot that
    // already claimed it held the whole account.
    const fetchMock = vi.fn((input: string) => {
      if (input === `${dossierPath}?scope=initial`)
        return Promise.resolve(Response.json(initial));
      if (input === dossierPath)
        return Promise.resolve(Response.json(provisional));
      if (input === `/api/dossiers/jobs/${jobId}`)
        return Promise.resolve(
          Response.json({ status: "running", error: null })
        );
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );

    expect(await screen.findByText("Provisional evidence")).toBeVisible();
    expect(screen.getByText("Ryalts")).toBeVisible();
    expect(screen.getByText(provisional.research.message)).toBeVisible();
    expect(screen.queryByText("Initial evidence")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/dossiers",
      expect.anything()
    );
  });

  it("starts research for a directly visited character shown provisionally", async () => {
    // Break caught: a provisional list roots the dossier at the visited
    // character, so neither the root-only nor the other-root check fired and
    // the character's own discovery never started.
    const fetchMock = vi.fn((input: string) => {
      if (input === dossierPath)
        return Promise.resolve(Response.json(provisional));
      if (input === "/api/dossiers")
        return Promise.resolve(
          Response.json(
            { kind: "job", jobId, status: "queued" },
            { status: 202 }
          )
        );
      if (input === `${dossierPath}?scope=initial`)
        return Promise.resolve(Response.json(initial));
      if (input === `/api/dossiers/jobs/${jobId}`)
        return new Promise<Response>(() => undefined);
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );

    expect(await screen.findByText("Provisional evidence")).toBeVisible();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/dossiers",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            characterUrl: "https://raider.io/characters/eu/silvermoon/ryii"
          })
        })
      )
    );
    expect(screen.getByText("Ryalts")).toBeVisible();
  });

  it("patches step progress without full reads or starting research, and keeps polling after patches", async () => {
    vi.useFakeTimers();
    const runId = "10000000-0000-4000-8000-000000000013";
    const requests: string[] = [];
    let phaseState: "active" | "completed" = "active";
    vi.stubGlobal("fetch", (input: string) => {
      requests.push(input);
      if (input.startsWith("/api/dossiers/evidence-runs"))
        return Promise.resolve(
          Response.json({
            runs: [
              {
                id: runId,
                key: identity,
                state: "running",
                version: phaseState,
                evidenceState: "scanning",
                collectionProgress: [
                  { id: "warcraft_logs_history", state: phaseState }
                ]
              }
            ]
          })
        );
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    const shown = withEvidenceState(expanded, "waiting");
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={{ ...shown, evidenceRunIds: [runId] }}
        jobId={null}
      />
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      screen.getAllByText("Scanning report history", { exact: false })[0]
    ).toBeVisible();
    phaseState = "completed";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(screen.getByText("Finishing", { exact: true })).toBeVisible();
    expect(requests.length).toBeGreaterThan(2);
    expect(
      requests.every((path) => path.startsWith("/api/dossiers/evidence-runs"))
    ).toBe(true);
    expect(screen.getByText("Expanded evidence")).toBeVisible();
  });

  it("coalesces intermediate publishes and reads the final publish without starting research", async () => {
    vi.useFakeTimers();
    const first = "10000000-0000-4000-8000-000000000013";
    const second = "10000000-0000-4000-8000-000000000014";
    let fullReads = 0;
    let final = false;
    const starts: string[] = [];
    const shown: ApplicantDossier = {
      ...withEvidenceState(expanded, "scanning"),
      evidenceRunIds: [first, second]
    };
    vi.stubGlobal("fetch", (input: string) => {
      if (input.startsWith("/api/dossiers/evidence-runs"))
        return Promise.resolve(
          Response.json({
            runs: [
              {
                id: first,
                key: identity,
                state: "settled",
                version: "done",
                evidenceState: "complete",
                collectionProgress: []
              },
              {
                id: second,
                key: identity,
                state: final ? "settled" : "running",
                version: final ? "done" : "active",
                evidenceState: final ? "complete" : "scanning",
                collectionProgress: []
              }
            ]
          })
        );
      if (input === dossierPath) {
        fullReads++;
        return Promise.resolve(
          Response.json(
            final ? expanded : { ...shown, evidenceRunIds: [second] }
          )
        );
      }
      starts.push(input);
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={shown}
        jobId={null}
      />
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_999);
    });
    expect(fullReads).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fullReads).toBe(1);
    final = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(fullReads).toBe(2);
    expect(starts).toEqual([]);
    expect(screen.getByText(expanded.research.message)).toBeVisible();
  });

  it("registers an unsequenced full read when old progress resolves before the render", async () => {
    vi.useFakeTimers();
    const oldRun = "10000000-0000-4000-8000-000000000013";
    const newRun = "10000000-0000-4000-8000-000000000014";
    let resolveOldProgress!: (response: Response) => void;
    let resolveFull!: (response: Response) => void;
    const requests: string[] = [];
    const fresh: ApplicantDossier = {
      ...withEvidenceState(expanded, "scanning"),
      evidenceRunIds: [newRun],
      characters: expanded.characters.map((row) => ({
        ...row,
        evidenceState: "scanning",
        researchState: "gathering",
        collectionProgress: [{ id: "publication", state: "pending" }]
      }))
    };
    vi.stubGlobal("fetch", (input: string) => {
      requests.push(input);
      if (input === `/api/dossiers/evidence-runs?ids=${oldRun}`)
        return new Promise<Response>((resolve) => {
          resolveOldProgress = resolve;
        });
      if (input === dossierPath)
        return new Promise<Response>((resolve) => {
          resolveFull = resolve;
        });
      if (input === `/api/dossiers/evidence-runs?ids=${newRun}`)
        return Promise.resolve(
          Response.json({
            runs: [
              {
                id: newRun,
                key: identity,
                state: "running",
                evidenceState: "scanning",
                version: "fresh",
                collectionProgress: []
              }
            ]
          })
        );
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    const page = render(
      <DossierPageClient
        identity={identity}
        initialDossier={{
          ...withEvidenceState(expanded, "scanning"),
          evidenceRunIds: [oldRun]
        }}
        jobId={null}
      />
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    page.rerender(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );
    await flushAsyncWork();
    await act(async () => {
      resolveFull(Response.json(fresh));
      for (let turn = 0; turn < 12; turn++) await Promise.resolve();
      resolveOldProgress(
        Response.json({
          runs: [
            {
              id: oldRun,
              key: identity,
              state: "running",
              evidenceState: "scanning",
              version: "old",
              collectionProgress: [
                { id: "warcraft_logs_history", state: "active" }
              ]
            }
          ]
        })
      );
      for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    });
    expect(screen.queryAllByText("Scanning report history")).toEqual([]);
    expect(screen.getByText("Waiting to start")).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(requests).toContain(`/api/dossiers/evidence-runs?ids=${newRun}`);
  });

  it("ignores a progress response overtaken by a manual full read", async () => {
    vi.useFakeTimers();
    const runId = "10000000-0000-4000-8000-000000000013";
    const newRun = "10000000-0000-4000-8000-000000000014";
    const progressRequests: string[] = [];
    let progressReads = 0;
    let resolveProgress!: (response: Response) => void;
    vi.stubGlobal("fetch", (input: string) => {
      if (input.startsWith("/api/dossiers/evidence-runs")) {
        progressRequests.push(input);
        if (input.endsWith(newRun))
          return Promise.resolve(
            Response.json({
              runs: [
                {
                  id: newRun,
                  key: identity,
                  state: "running",
                  evidenceState: "scanning",
                  collectionProgress: [],
                  version: "new"
                }
              ]
            })
          );
        if (++progressReads === 1)
          return Promise.resolve(
            Response.json(
              { error: { code: "rate_limited", message: "Wait" } },
              { status: 429, headers: { "retry-after": "1" } }
            )
          );
        return new Promise<Response>((resolve) => {
          resolveProgress = resolve;
        });
      }
      if (input === `${dossierPath}/refresh`)
        return Promise.resolve(
          Response.json({ mode: "full", lastCollectedAt: null })
        );
      if (input === dossierPath)
        return Promise.resolve(
          Response.json({
            ...withEvidenceState(expanded, "scanning"),
            evidenceRunIds: [newRun]
          })
        );
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={{
          ...withEvidenceState(expanded, "scanning"),
          evidenceRunIds: [runId]
        }}
        jobId={null}
      />
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    });
    await act(async () => {
      resolveProgress(
        Response.json({
          runs: [
            {
              id: runId,
              key: identity,
              state: "running",
              version: "old",
              evidenceState: "scanning",
              collectionProgress: [
                { id: "warcraft_logs_history", state: "active" }
              ]
            }
          ]
        })
      );
    });
    expect(screen.queryAllByText("Scanning report history")).toEqual([]);
    expect(screen.getByText(expanded.research.message)).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(progressRequests).toContain(
      `/api/dossiers/evidence-runs?ids=${newRun}`
    );
  });

  it("asks after a gathering dossier's runs, and re-reads it only once one publishes", async () => {
    // #690: the page noticed a publish only at its next full read, up to ten
    // seconds late, and every one of those reads cost the whole dossier.
    vi.useFakeTimers();
    const runId = "10000000-0000-4000-8000-000000000013";
    const progressPath = `/api/dossiers/evidence-runs?ids=${runId}`;
    const progress = [
      {
        id: runId,
        key: identity,
        state: "running",
        version: "running:active:pending",
        evidenceState: "scanning",
        collectionProgress: []
      },
      {
        id: runId,
        key: identity,
        state: "running",
        version: "running:active:pending",
        evidenceState: "scanning",
        collectionProgress: []
      },
      {
        id: runId,
        key: identity,
        state: "settled",
        version: "complete:completed:completed",
        evidenceState: "complete",
        collectionProgress: []
      }
    ];
    const requests: string[] = [];
    const progressInits: (RequestInit | undefined)[] = [];
    const fetchMock = vi.fn((input: string, init?: RequestInit) => {
      // A full read with stored keys first checks the session; only the
      // dossier's own reads are counted here.
      if (input === "/api/account/session")
        return Promise.resolve(Response.json({ account: null }));
      requests.push(input);
      if (input === progressPath) {
        progressInits.push(init);
        return Promise.resolve(Response.json({ runs: [progress.shift()] }));
      }
      if (input === dossierPath)
        return Promise.resolve(Response.json(expanded));
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    writeStoredCredentials({
      blizzardClientId: "id",
      blizzardClientSecret: "secret",
      raiderIoAccessKey: "",
      wclClientId: "",
      wclClientSecret: ""
    });

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={{
          ...withEvidenceState(
            dossier(
              "gathering",
              "Historic mythic evidence is still gathering in the background. Cached results are shown while it completes.",
              "Gathering evidence"
            ),
            "scanning"
          ),
          evidenceRunIds: [runId]
        }}
        jobId={null}
      />
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(requests).toEqual([progressPath]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(requests).toEqual([progressPath, progressPath]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(requests).toEqual([
      progressPath,
      progressPath,
      progressPath,
      dossierPath
    ]);
    expect(screen.getByText(expanded.research.message)).toBeVisible();
    // The progress route reads no provider, so no key travels with it.
    for (const init of progressInits) expect(init?.headers).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(requests).toHaveLength(4);
  });

  describe("while a sweep is still adding characters (#796)", () => {
    const pendingMessage =
      "Linked characters are still being found, so more may be added.";
    const pending = (value: ApplicantDossier): ApplicantDossier => ({
      ...value,
      connectionsPending: true,
      research: { state: "partial", message: pendingMessage }
    });
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });

    it("reads again with no evidence running, until the sweep finishes", async () => {
      // Break caught: with nothing collecting, the page never read again, so
      // characters a later cycle found stayed missing until a reload.
      vi.useFakeTimers();
      const answers = [pending(expanded), expanded];
      const reads: RequestInit[] = [];
      const fetchMock = vi.fn((input: string, init?: RequestInit) => {
        if (input !== dossierPath)
          return Promise.reject(new Error(`Unexpected request: ${input}`));
        reads.push(init!);
        return Promise.resolve(Response.json(answers.shift()));
      });
      vi.stubGlobal("fetch", fetchMock);
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={pending(expanded)}
          jobId={null}
        />
      );
      expect(screen.getByText(pendingMessage)).toBeVisible();

      await advance(999);
      expect(reads).toHaveLength(0);
      await advance(1);
      expect(reads).toHaveLength(1);
      expect(reads[0]!.headers).toMatchObject({
        "x-dossier-connections-pending": "1"
      });
      expect(screen.getByText(pendingMessage)).toBeVisible();

      await advance(2_000);
      expect(reads).toHaveLength(2);
      expect(screen.queryByText(pendingMessage)).toBeNull();
      expect(screen.getByText(expanded.research.message)).toBeVisible();

      await advance(10 * 60_000);
      expect(reads).toHaveLength(2);
    });

    it("keeps one timer when evidence is running too", async () => {
      // Break caught: a second poll beside the evidence watch would double the
      // reads and let two answers race.
      vi.useFakeTimers();
      const runId = "10000000-0000-4000-8000-000000000013";
      const progressPath = `/api/dossiers/evidence-runs?ids=${runId}`;
      const shown: ApplicantDossier = {
        ...pending(withEvidenceState(expanded, "scanning")),
        evidenceRunIds: [runId]
      };
      let inFlight = 0;
      let most = 0;
      const at: { path: string; ms: number }[] = [];
      const start = performance.now();
      const fetchMock = vi.fn(async (input: string) => {
        at.push({ path: input, ms: Math.round(performance.now() - start) });
        most = Math.max(most, (inFlight += 1));
        await new Promise((resolve) => setTimeout(resolve, 50));
        inFlight -= 1;
        return Response.json(
          input === dossierPath
            ? shown
            : {
                runs: [
                  {
                    id: runId,
                    key: identity,
                    state: "running",
                    version: "running",
                    evidenceState: "scanning",
                    collectionProgress: []
                  }
                ]
              }
        );
      });
      vi.stubGlobal("fetch", fetchMock);
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={shown}
          jobId={null}
        />
      );

      await advance(20_000);

      expect(most).toBe(1);
      const full = at.filter((read) => read.path === dossierPath);
      // Due 1, 2, 4 and 8 s after the read before, each a request or so late.
      expect(full).toHaveLength(4);
      for (const [index, delayMs] of [1_000, 2_000, 4_000, 8_000].entries()) {
        const since = index === 0 ? 0 : full[index - 1]!.ms;
        expect(full[index]!.ms - since).toBeGreaterThanOrEqual(delayMs);
        expect(full[index]!.ms - since).toBeLessThan(delayMs + 200);
      }
      // The cheap ask carries on between them, at no more than its own pace.
      const progress = at.filter((read) => read.path === progressPath);
      expect(progress.length).toBeGreaterThan(10);
      expect(progress.length).toBeLessThanOrEqual(40 + full.length);
    });
  });

  it("reads in full when a partial character's retry falls due while another run is watched", async () => {
    // Break caught (#707 review): the resuming character has no active run,
    // so the watch never re-read the dossier that queues its retry. With the
    // watched run deferred, that could wait an hour.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-27T12:00:00.000Z"));
    const runId = "10000000-0000-4000-8000-000000000013";
    const progressPath = `/api/dossiers/evidence-runs?ids=${runId}`;
    const resumesAt = "2026-09-27T12:05:00.000Z";
    const shown: ApplicantDossier = {
      ...withCharacterEvidenceStates(expanded, {
        ryii: "partial",
        ryalts: "waiting"
      }),
      evidenceRunIds: [runId]
    };
    shown.characters[0] = {
      ...shown.characters[0]!,
      evidenceResumesAt: resumesAt
    };
    let progressReads = 0;
    let dossierReads = 0;
    const fetchMock = vi.fn((input: string) => {
      if (input === progressPath) {
        progressReads += 1;
        return Promise.resolve(
          Response.json({
            runs: [
              {
                id: runId,
                key: { ...identity, name: "ryalts" },
                state: "queued",
                version: "running-deferred",
                evidenceState: "scanning",
                collectionProgress: []
              }
            ]
          })
        );
      }
      if (input === dossierPath) {
        dossierReads += 1;
        return Promise.resolve(Response.json(shown));
      }
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={shown}
        jobId={null}
      />
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
    });
    expect(progressReads).toBeGreaterThan(0);
    expect(dossierReads).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(70_000);
    });
    expect(dossierReads).toBe(1);

    // Answered: the same retry time does not force another full read.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(dossierReads).toBe(1);
  });

  it("keeps polling evidence after a transient read failure", async () => {
    // Break caught: a temporary dossier read throttle could strand the page on
    // the gathering message until the reviewer manually refreshed it.
    vi.useFakeTimers();
    let evidenceCalls = 0;
    const fetchMock = vi.fn((input: string) => {
      if (input !== dossierPath)
        return Promise.reject(new Error(`Unexpected request: ${input}`));
      evidenceCalls += 1;
      return evidenceCalls === 1
        ? Promise.resolve(
            Response.json(
              { error: { code: "rate_limited", message: "Try again later." } },
              { status: 429 }
            )
          )
        : Promise.resolve(Response.json(partiallyExpanded));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(
          dossier(
            "gathering",
            "Historic mythic evidence is still gathering in the background. Cached results are shown while it completes.",
            "Gathering evidence"
          ),
          "scanning"
        )}
        jobId={null}
      />
    );

    expect(
      screen.getByText(
        "Historic mythic evidence is still gathering in the background. Cached results are shown while it completes."
      )
    ).toBeVisible();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(evidenceCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(evidenceCalls).toBe(2);
    expect(screen.getByText(partiallyExpanded.research.message)).toBeVisible();
    expect(
      screen.queryByText(
        "Historic mythic evidence is still gathering in the background. Cached results are shown while it completes."
      )
    ).not.toBeInTheDocument();
  });

  it("shows a linked snapshot immediately and starts discovery for its root", async () => {
    const linkedDossier = {
      ...expanded,
      root: {
        region: "eu" as const,
        realm: "silvermoon",
        name: "root"
      }
    };
    const fetchMock = vi.fn((input: string, init?: RequestInit) => {
      if (input === dossierPath)
        return Promise.resolve(Response.json(linkedDossier));
      if (input === "/api/dossiers") {
        expect(JSON.parse(String(init?.body))).toEqual({
          characterUrl: "https://raider.io/characters/eu/silvermoon/root"
        });
        return Promise.resolve(
          Response.json(
            { kind: "job", jobId, status: "running" },
            { status: 202 }
          )
        );
      }
      if (input === `${dossierPath}?scope=initial`)
        return Promise.resolve(Response.json(initial));
      if (input === `/api/dossiers/jobs/${jobId}`)
        return new Promise<Response>(() => undefined);
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );

    expect(await screen.findByText("Expanded evidence")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/dossiers",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          characterUrl: "https://raider.io/characters/eu/silvermoon/root"
        })
      })
    );
  });

  it("keeps initial evidence visible when linked-character research fails", async () => {
    // Break caught: a failed background job could clear valid root-character
    // evidence instead of reporting the research failure separately.
    const fetchMock = vi.fn((input: string) => {
      if (input === `${dossierPath}?scope=initial`) {
        return Promise.resolve(Response.json(initial));
      }
      if (input === `/api/dossiers/jobs/${jobId}`) {
        return Promise.resolve(
          Response.json({
            status: "failed",
            error: { code: "upstream_unavailable", message: "Research failed." }
          })
        );
      }
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );

    expect(await screen.findByText("Initial evidence")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Research failed.");
    expect(
      screen.queryByText(/research is still running/i)
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/research failed;.*only the submitted character/i)
    ).toBeVisible();
  });

  it("discloses failed research when root evidence arrives after the job failure", async () => {
    // Break caught: a late initial response can reintroduce a running disclosure after failure.
    let resolveInitial!: (response: Response) => void;
    const initialResponse = new Promise<Response>((resolve) => {
      resolveInitial = resolve;
    });
    vi.stubGlobal("fetch", (input: string) => {
      if (input === `${dossierPath}?scope=initial`) return initialResponse;
      return Promise.resolve(
        Response.json({
          status: "failed",
          error: { code: "upstream_unavailable", message: "Research failed." }
        })
      );
    });
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Research failed."
    );
    await act(async () => {
      resolveInitial(Response.json(initial));
    });
    expect(screen.getByText("Initial evidence")).toBeVisible();
    expect(
      screen.queryByText(/research is still running/i)
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/research failed;.*only the submitted character/i)
    ).toBeVisible();
  });

  it.each([
    ["HTTP", "before"],
    ["schema", "before"],
    ["network", "before"],
    ["HTTP", "after"],
    ["schema", "after"],
    ["network", "after"]
  ])(
    "discards an initial %s failure %s successful expansion",
    async (failure, timing) => {
      // Break caught: initial errors can survive expansion or arrive after the expanded dossier.
      let resolveInitial!: (response: Response) => void;
      let rejectInitial!: (error: Error) => void;
      let resolveJob!: (response: Response) => void;
      const initialResponse = new Promise<Response>((resolve, reject) => {
        resolveInitial = resolve;
        rejectInitial = reject;
      });
      let jobComplete = false;
      const jobResponse = new Promise<Response>((resolve) => {
        resolveJob = (response) => {
          jobComplete = true;
          resolve(response);
        };
      });
      vi.stubGlobal("fetch", (input: string) => {
        if (input === `${dossierPath}?scope=initial`) return initialResponse;
        if (input === `/api/dossiers/jobs/${jobId}`) return jobResponse;
        if (input === dossierPath)
          return Promise.resolve(
            jobComplete ? Response.json(expanded) : discoveryNotReady()
          );
        throw new Error(`Unexpected request: ${input}`);
      });
      render(
        <DossierPageClient
          identity={identity}
          initialDossier={null}
          jobId={jobId}
        />
      );
      const failInitial = () => {
        if (failure === "network") rejectInitial(new Error("Connection lost"));
        else
          resolveInitial(
            Response.json({}, { status: failure === "HTTP" ? 503 : 200 })
          );
      };
      if (timing === "before") {
        await act(async () => {
          failInitial();
        });
        expect(screen.getByRole("alert")).toBeVisible();
      }
      await act(async () => {
        resolveJob(Response.json({ status: "complete", error: null }));
      });
      expect(screen.getByText("Expanded evidence")).toBeVisible();
      if (timing === "after")
        await act(async () => {
          failInitial();
        });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    }
  );

  it("keeps expanded evidence when the initial response arrives after completion", async () => {
    // Break caught: a slow initial request could overwrite the completed
    // snapshot-backed dossier after polling has already replaced it.
    let resolveInitial: (response: Response) => void;
    const initialResponse = new Promise<Response>((resolve) => {
      resolveInitial = resolve;
    });
    const fetchMock = vi.fn((input: string) => {
      if (input === `${dossierPath}?scope=initial`) return initialResponse;
      if (input === `/api/dossiers/jobs/${jobId}`) {
        return Promise.resolve(
          Response.json({ status: "complete", error: null })
        );
      }
      if (input === dossierPath)
        return Promise.resolve(Response.json(expanded));
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );

    expect(await screen.findByText("Expanded evidence")).toBeVisible();

    await act(async () => {
      resolveInitial!(Response.json(initial));
    });

    expect(screen.getByText("Expanded evidence")).toBeVisible();
    expect(screen.queryByText("Initial evidence")).not.toBeInTheDocument();
  });

  it("attaches stored credential headers to the dossier fetch", async () => {
    writeStoredCredentials({
      blizzardClientId: "id",
      blizzardClientSecret: "secret",
      raiderIoAccessKey: "",
      wclClientId: "",
      wclClientSecret: ""
    });
    const fetchMock = vi.fn((input: string) => {
      if (input === "/api/account/session")
        return Promise.resolve(Response.json({ account: null }));
      if (input === `${dossierPath}?scope=initial`) {
        return Promise.resolve(Response.json(initial));
      }
      if (input === `/api/dossiers/jobs/${jobId}`) {
        return Promise.resolve(
          Response.json({
            status: "complete",
            error: null
          })
        );
      }
      if (input === dossierPath)
        return Promise.resolve(Response.json(expanded));
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
      />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(dossierPath),
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-blizzard-client-id": "id",
          "x-blizzard-client-secret": "secret"
        })
      })
    );
  });
});

describe("DossierPageClient saved credentials", () => {
  const savedCredentials = {
    blizzardClientId: "id",
    blizzardClientSecret: "secret",
    raiderIoAccessKey: "",
    wclClientId: "wcl-id",
    wclClientSecret: "wcl-secret"
  };
  const credentialHeaders = expect.objectContaining({
    "x-blizzard-client-id": "id",
    "x-blizzard-client-secret": "secret",
    "x-wcl-client-id": "wcl-id",
    "x-wcl-client-secret": "wcl-secret"
  });

  it("attaches them to the current read of a direct visit", async () => {
    // Break caught: the read that decides whether research has to start was
    // the one dossier GET sent without them, so it ran on the shared keys.
    writeStoredCredentials(savedCredentials);
    const fetchMock = vi.fn((input: string) => {
      if (input === "/api/account/session")
        return Promise.resolve(Response.json({ account: null }));
      if (input === dossierPath)
        return Promise.resolve(
          Response.json(withEvidenceState(expanded, "complete"))
        );
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );

    expect(await screen.findByText("Expanded evidence")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith(
      dossierPath,
      expect.objectContaining({ headers: credentialHeaders })
    );
  });

  it("attaches them to the refresh request", async () => {
    // Break caught: Refresh posted with no headers, so the evidence run it
    // queued carried the shared Warcraft Logs credentials instead.
    const user = userEvent.setup();
    writeStoredCredentials(savedCredentials);
    const fetchMock = vi.fn((input: string) => {
      if (input === "/api/account/session")
        return Promise.resolve(Response.json({ account: null }));
      if (input === `${dossierPath}/refresh`)
        return Promise.resolve(
          Response.json({ mode: "full", lastCollectedAt: null })
        );
      if (input === dossierPath)
        return Promise.resolve(
          Response.json(withEvidenceState(expanded, "complete"))
        );
      return Promise.reject(new Error(`Unexpected request: ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withEvidenceState(expanded, "complete")}
        jobId={null}
      />
    );

    await user.click(screen.getByRole("button", { name: "Refresh" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(`${dossierPath}/refresh`, {
        method: "POST",
        headers: credentialHeaders
      })
    );
  });
});

describe("DossierPageClient connected-character additions", () => {
  it("refetches the dossier when a character is added", async () => {
    // Break caught: the panel used to call window.location.reload(), which
    // discarded the dialog's progress message and every poll already in
    // flight. The addition has to refresh through the dossier state instead.
    const user = userEvent.setup();
    const fetchMock = vi.fn(
      async (input: URL | RequestInfo, init?: RequestInit) => {
        if (String(input).endsWith("/connected-characters")) {
          void init;
          return new Response(JSON.stringify({ kind: "ready" }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(JSON.stringify(expanded), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={initial}
        jobId={null}
      />
    );

    await user.click(screen.getByRole("button", { name: "Add character" }));
    await user.click(screen.getByRole("textbox", { name: "Character/URL" }));
    await user.paste("https://raider.io/characters/eu/silvermoon/Ryalts");
    await user.click(
      screen.getByRole("button", { name: "Add connected character" })
    );

    expect(
      await screen.findByRole("heading", { name: "Expanded evidence" })
    ).toBeVisible();
    // Break caught: the dialog closes on submit, so the dossier itself has to
    // confirm the addition or nothing tells the reviewer it worked.
    expect(
      await screen.findByText("Ryalts has been added to this dossier.")
    ).toBeVisible();
    expect(
      fetchMock.mock.calls.filter(([input]) => String(input) === dossierPath)
    ).not.toHaveLength(0);
  });
});

describe("DossierPageClient queued connected characters", () => {
  it("announces a queued character as being researched", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo) =>
        String(input).endsWith("/connected-characters")
          ? new Response(
              JSON.stringify({
                kind: "job",
                jobId: "ca3ccfdf-1e8b-49b1-9729-459f42a104c0",
                status: "queued"
              }),
              { status: 202, headers: { "content-type": "application/json" } }
            )
          : new Response(JSON.stringify(expanded), {
              status: 200,
              headers: { "content-type": "application/json" }
            })
      )
    );

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={initial}
        jobId={null}
      />
    );

    await user.click(screen.getByRole("button", { name: "Add character" }));
    await user.click(screen.getByRole("textbox", { name: "Character/URL" }));
    await user.paste("https://raider.io/characters/eu/silvermoon/Ryalts");
    await user.click(
      screen.getByRole("button", { name: "Add connected character" })
    );

    expect(
      await screen.findByText("Ryalts has been added and is being researched.")
    ).toBeVisible();
  });
});

describe("DossierPageClient connected-character exclusions", () => {
  const withManualCharacter = (source: ApplicantDossier): ApplicantDossier => ({
    ...source,
    characters: [
      ...source.characters,
      {
        key: { region: "eu", realm: "silvermoon", name: "manual" },
        displayName: "Manual",
        className: "Warrior",
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/manual",
        source: "manually_added"
      }
    ]
  });

  it("refetches the dossier and says what changed when a character is excluded", async () => {
    // The row greys out only once the refreshed dossier arrives, so nothing
    // else tells the reviewer their exclusion took effect.
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: URL | RequestInfo) =>
      String(input).endsWith("/connected-characters")
        ? new Response(JSON.stringify({ kind: "ready" }), {
            status: 200,
            headers: { "content-type": "application/json" }
          })
        : new Response(JSON.stringify(withManualCharacter(expanded)), {
            status: 200,
            headers: { "content-type": "application/json" }
          })
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withManualCharacter(initial)}
        jobId={null}
      />
    );

    await user.click(
      screen.getByRole("button", { name: "Actions for Manual" })
    );
    await user.click(screen.getByRole("menuitem", { name: "Exclude" }));

    expect(
      await screen.findByText("Manual is excluded from this dossier.")
    ).toBeVisible();
    expect(
      await screen.findByRole("heading", { name: "Expanded evidence" })
    ).toBeVisible();
  });

  it("says a removed character has been unlinked", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo) =>
        String(input).endsWith("/connected-characters")
          ? new Response(JSON.stringify({ kind: "ready" }), {
              status: 200,
              headers: { "content-type": "application/json" }
            })
          : new Response(JSON.stringify(expanded), {
              status: 200,
              headers: { "content-type": "application/json" }
            })
      )
    );

    render(
      <DossierPageClient
        identity={identity}
        initialDossier={withManualCharacter(initial)}
        jobId={null}
      />
    );

    await user.click(
      screen.getByRole("button", { name: "Actions for Manual" })
    );
    await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
    await user.click(screen.getByRole("button", { name: "Remove character" }));

    expect(
      await screen.findByText("Manual has been removed from this dossier.")
    ).toBeVisible();
  });
});

describe("DossierPageClient character visibility", () => {
  const ryalts = linkedCharacters[1]!.key;
  const ryaltsOnly: ApplicantDossier = {
    ...expanded,
    characters: linkedCharacters,
    raids: expanded.raids.map((raid) => ({
      ...raid,
      bosses: raid.bosses.map((boss) =>
        boss.state === "kill"
          ? {
              ...boss,
              firstKills: boss.firstKills.map((kill) => ({
                ...kill,
                characters: [ryalts]
              }))
            }
          : boss
      )
    }))
  };

  afterEach(() => window.localStorage.clear());

  it("hides a character's evidence from the eye, keeps it across a reload, and shows it again", async () => {
    const view = render(
      <DossierPageClient
        canAddCharacters={false}
        identity={identity}
        initialDossier={ryaltsOnly}
        jobId={null}
      />
    );
    const bossEvidence = () =>
      screen.getByRole("group", { name: "Expanded evidence boss evidence" });
    expect(bossEvidence()).toHaveTextContent(/First kill:.*Ryalts/);

    await userEvent.click(
      screen.getByRole("button", { name: "Show Ryalts in the evidence" })
    );

    expect(bossEvidence()).toHaveTextContent(
      "Evidence found only for hidden characters"
    );
    expect(
      screen.getByText("Showing evidence for 1 of 2 characters.")
    ).toBeInTheDocument();

    view.unmount();
    render(
      <DossierPageClient
        canAddCharacters={false}
        identity={identity}
        initialDossier={ryaltsOnly}
        jobId={null}
      />
    );
    expect(bossEvidence()).toHaveTextContent(
      "Evidence found only for hidden characters"
    );

    await userEvent.click(screen.getByRole("button", { name: "Show all" }));

    expect(bossEvidence()).toHaveTextContent(/First kill:.*Ryalts/);
    expect(screen.queryByText(/Showing evidence for/)).not.toBeInTheDocument();
  });

  it("shows only one character from the eye's context menu", async () => {
    render(
      <DossierPageClient
        canAddCharacters={false}
        identity={identity}
        initialDossier={ryaltsOnly}
        jobId={null}
      />
    );

    fireEvent.contextMenu(
      screen.getByRole("button", { name: "Show Ryii in the evidence" })
    );
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Show only Ryii" })
    );

    expect(
      screen.getByRole("button", { name: "Show Ryalts in the evidence" })
    ).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.getByRole("button", { name: "Show Ryii in the evidence" })
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByRole("group", { name: "Expanded evidence boss evidence" })
    ).toHaveTextContent("Evidence found only for hidden characters");
  });
});

describe("DossierPageClient evidence read on demand (#827)", () => {
  const evidencePath = `${dossierPath}/raids/expanded-evidence/bosses/boss`;
  const report = "https://www.warcraftlogs.com/reports/one#fight=1";
  const logged = (publishedVersion: string): ApplicantDossier => ({
    ...expanded,
    publishedVersion,
    raids: expanded.raids.map((raid) => ({
      ...raid,
      bosses: raid.bosses.map((boss) =>
        boss.state === "kill"
          ? {
              ...boss,
              firstKills: boss.firstKills.map((kill) => ({
                ...kill,
                reportUrl: report,
                hasRoster: true
              }))
            }
          : boss
      )
    }))
  });
  const evidence = (publishedVersion: string, uploader: string) => ({
    publishedVersion,
    kills: [
      {
        killedAt: "2025-01-14T20:30:00.000Z",
        reportUrl: report,
        reports: [
          { reportUrl: report, source: "personal_log", uploader, guild: null }
        ],
        roster: { state: "unavailable", reason: "private" }
      }
    ],
    wipes: []
  });
  const stale = () =>
    Response.json(
      { error: { code: "dossier_version_stale", message: "Out of date." } },
      { status: 409 }
    );

  function show(answers: (() => Response | Promise<Response>)[]) {
    const evidenceReads: { url: string; init: RequestInit | undefined }[] = [];
    const dossierReads: RequestInit[] = [];
    let current = logged("g.one");
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (input.startsWith(evidencePath)) {
        evidenceReads.push({ url: input, init });
        return answers[evidenceReads.length - 1]!();
      }
      if (input === dossierPath) {
        dossierReads.push(init!);
        return Response.json(current);
      }
      throw new Error("unexpected request");
    });
    render(
      <DossierPageClient
        canAddCharacters={false}
        identity={identity}
        initialDossier={current}
        jobId={null}
      />
    );
    return {
      evidenceReads,
      dossierReads,
      publish: (next: ApplicantDossier) => {
        current = next;
      }
    };
  }

  it("asks for a boss's evidence under the dossier's version once its panel opens", async () => {
    const { evidenceReads } = show([
      () => Response.json(evidence("g.one", "Dorian"))
    ]);
    expect(evidenceReads).toHaveLength(0);
    fireEvent.click(screen.getByText("View kill evidence"));
    expect(screen.getByText("Loading reports…")).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByText("Loading reports…")).not.toBeInTheDocument()
    );
    expect(evidenceReads.map(({ url }) => url)).toEqual([
      `${evidencePath}?version=g.one`
    ]);
    expect(evidenceReads[0]!.init?.headers).toBeUndefined();
    fireEvent.click(screen.getByText("View roster"));
    expect(
      screen.getByText("The guild has hidden this raid's roster on Raider.IO.")
    ).toBeVisible();
  });

  it("says when the evidence could not be loaded, and tries again on request", async () => {
    const { evidenceReads, dossierReads } = show([
      () => Promise.reject(new TypeError("offline")),
      () => Response.json(evidence("g.one", "Dorian"))
    ]);
    fireEvent.click(screen.getByText("View kill evidence"));
    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(
      screen.getByText("Reports, wipes and roster could not be loaded.")
    ).toBeVisible();
    // A failed read is never shown as a kill with no logs or no roster.
    expect(
      screen.getByText("Reports", { selector: "dt" }).parentElement
    ).toHaveTextContent("There may be other reports.");
    await userEvent.click(retry);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Try again" })
      ).not.toBeInTheDocument()
    );
    await waitFor(() =>
      expect(screen.queryByText("Loading reports…")).not.toBeInTheDocument()
    );
    expect(evidenceReads).toHaveLength(2);
    expect(dossierReads).toHaveLength(0);
  });

  it("reads the dossier again when an open panel finds it out of date", async () => {
    const page = show([
      stale,
      () => Response.json(evidence("g.two", "Dorian"))
    ]);
    page.publish(logged("g.two"));
    fireEvent.click(screen.getByText("View kill evidence"));
    await waitFor(() => expect(page.evidenceReads).toHaveLength(2));
    await waitFor(() =>
      expect(screen.queryByText("Loading reports…")).not.toBeInTheDocument()
    );
    expect(
      screen.queryByRole("button", { name: "Try again" })
    ).not.toBeInTheDocument();
    expect(page.dossierReads).toHaveLength(1);
    expect(page.evidenceReads.map(({ url }) => url)).toEqual([
      `${evidencePath}?version=g.one`,
      `${evidencePath}?version=g.two`
    ]);
  });

  it("offers no roster that was hidden after the dossier was read", async () => {
    // Break caught: the version does not cover rosters, so this panel would
    // otherwise say the roster is loading for ever.
    const answer = evidence("g.one", "Dorian");
    show([
      () =>
        Response.json({
          ...answer,
          kills: answer.kills.map(({ killedAt, reportUrl, reports }) => ({
            killedAt,
            reportUrl,
            reports
          }))
        })
    ]);
    fireEvent.click(screen.getByText("View kill evidence"));
    expect(screen.getByText("View roster")).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByText("View roster")).not.toBeInTheDocument()
    );
  });

  it("stops asking when the dossier it read again is refused too", async () => {
    const page = show([stale, stale]);
    fireEvent.click(screen.getByText("View kill evidence"));
    expect(
      await screen.findByRole("button", { name: "Try again" })
    ).toBeVisible();
    expect(page.dossierReads).toHaveLength(1);
    expect(page.evidenceReads).toHaveLength(2);
  });
});
