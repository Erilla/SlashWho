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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CollectionMonitorResponse } from "@slashwho/contracts";

import {
  CollectionMonitorClient,
  CollectionMonitorView
} from "./collection-monitor-client";

const inFlightMonitor: CollectionMonitorResponse = {
  generatedAt: "2026-09-20T12:00:00.000Z",
  hasActiveRuns: true,
  inFlight: [
    {
      character: { region: "eu", realm: "silvermoon", name: "ryii" },
      status: "running",
      origin: "dossier_initial",
      root: null,
      attempt: 1,
      startedAt: "2026-09-20T11:45:00.000Z",
      elapsedSeconds: 900,
      retryAfterAt: null
    },
    {
      character: { region: "us", realm: "illidan", name: "blocked" },
      status: "running",
      origin: "dossier_read",
      root: { region: "eu", realm: "draenor", name: "searcher" },
      attempt: 1,
      startedAt: "2026-09-20T11:50:00.000Z",
      elapsedSeconds: 600,
      retryAfterAt: null
    }
  ],
  completed: [
    {
      character: { region: "us", realm: "area-52", name: "unrelated" },
      state: "complete",
      origin: "dossier_read",
      root: null,
      limitationCode: null,
      parseLimitationCode: null,
      completedAt: "2026-09-20T11:00:00.000Z",
      evidenceVersion: 13
    }
  ],
  hasMoreCompleted: false,
  failed: [],
  hasMoreFailed: false,
  discoveryRuns: []
};

const partialMonitor: CollectionMonitorResponse = {
  generatedAt: "2026-09-20T12:01:00.000Z",
  hasActiveRuns: true,
  inFlight: [],
  completed: [
    {
      character: { region: "eu", realm: "silvermoon", name: "ryii" },
      state: "partial",
      origin: "dossier_read",
      root: null,
      limitationCode: "request_cap",
      parseLimitationCode: null,
      completedAt: "2026-09-20T12:01:00.000Z",
      evidenceVersion: 14
    },
    ...inFlightMonitor.completed
  ],
  hasMoreCompleted: false,
  failed: [],
  hasMoreFailed: false,
  discoveryRuns: []
};

const completeMonitor: CollectionMonitorResponse = {
  ...partialMonitor,
  generatedAt: "2026-09-20T12:03:00.000Z",
  hasActiveRuns: false,
  completed: [
    {
      ...partialMonitor.completed[0]!,
      state: "complete",
      limitationCode: null,
      completedAt: "2026-09-20T12:03:00.000Z",
      evidenceVersion: 15
    },
    ...inFlightMonitor.completed
  ]
};

const multipleTerminalMonitor: CollectionMonitorResponse = {
  ...completeMonitor,
  failed: [
    {
      character: { region: "us", realm: "illidan", name: "blocked" },
      origin: "fingerprint_admission",
      root: { region: "eu", realm: "draenor", name: "searcher" },
      errorCode: "warcraft_logs_unavailable",
      stoppedAt: "2026-09-20T12:03:00.000Z"
    }
  ]
};

function mockFetchMonitor(...responses: CollectionMonitorResponse[]) {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
    const response = responses.shift();
    if (!response) throw new Error("unexpected_monitor_read");
    return Response.json(response, {
      headers: { "cache-control": "no-store" }
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function advance(milliseconds: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}

describe("CollectionMonitorClient", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("shows each in-flight run's current step without announcing it", () => {
    render(
      <CollectionMonitorClient
        initialMonitor={{
          ...inFlightMonitor,
          hasActiveRuns: false,
          inFlight: [
            {
              ...inFlightMonitor.inFlight[0]!,
              collectionProgress: [
                { id: "warcraft_logs_history", state: "completed" },
                { id: "warcraft_logs_fight_parses", state: "active" },
                { id: "publication", state: "pending" }
              ]
            },
            inFlightMonitor.inFlight[1]!
          ]
        }}
      />
    );

    const rowOf = (name: string) =>
      screen
        .getByRole("rowheader", { name: new RegExp(name, "i") })
        .closest("tr");
    const withSteps = rowOf("ryii");
    const withoutSteps = rowOf("blocked");
    expect(
      withSteps?.querySelector(".collection-progress-summary")
    ).toHaveTextContent("Reading per-fight parses");
    expect(
      withoutSteps?.querySelector(".collection-progress")
    ).not.toBeInTheDocument();
    // A table of runs polling together would otherwise read every one aloud.
    expect(withSteps?.querySelector('[role="status"]')).not.toBeInTheDocument();
  });

  it("lists discovery runs in the order served, newest first", () => {
    render(
      <CollectionMonitorClient
        initialMonitor={{
          ...completeMonitor,
          discoveryRuns: [
            {
              character: { region: "eu", realm: "draenor", name: "newest" },
              startedFrom: "applicant_sheet",
              status: "running",
              attempt: 1,
              requestedAt: "2026-09-20T12:02:00.000Z",
              startedAt: "2026-09-20T12:02:01.000Z",
              completedAt: null,
              errorCode: null,
              fingerprintReleaseReason: null,
              sweep: {
                state: "not_started",
                since: null,
                retryAt: null,
                sealedAt: null,
                publishedCycles: 0,
                chargedRequests: null
              }
            },
            {
              character: { region: "us", realm: "illidan", name: "oldest" },
              startedFrom: null,
              status: "failed",
              attempt: 3,
              requestedAt: "2026-09-20T11:00:00.000Z",
              startedAt: "2026-09-20T11:00:02.000Z",
              completedAt: "2026-09-20T11:04:00.000Z",
              errorCode: "upstream_unavailable",
              fingerprintReleaseReason: "lifetime_exceeded",
              sweep: {
                state: "failed",
                since: null,
                retryAt: null,
                sealedAt: null,
                publishedCycles: 0,
                chargedRequests: 40
              }
            }
          ]
        }}
      />
    );

    const table = screen.getByRole("table", { name: "Discovery runs" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).getByRole("rowheader"))).toEqual([
      within(table).getByRole("rowheader", {
        name: "newest — draenor (EU)"
      }),
      within(table).getByRole("rowheader", { name: "oldest — illidan (US)" })
    ]);
    expect(rows[0]).toHaveTextContent("running");
    expect(rows[0]).toHaveTextContent("20 Sept 2026, 12:02:00");
    expect(rows[1]).toHaveTextContent("upstream_unavailable");
    // #881: what started the run, or that nothing recorded it.
    expect(
      within(table).getByRole("columnheader", { name: "Started from" })
    ).toBeInTheDocument();
    expect(rows[0]).toHaveTextContent("applicant_sheet");
    expect(rows[1]).toHaveTextContent("Not recorded");
    // #882: why the run's sweep reservation was released.
    expect(
      within(table).getByRole("columnheader", { name: "Sweep released" })
    ).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent("lifetime_exceeded");
    expect(
      within(table).getByRole("link", { name: /newest — draenor/i })
    ).toHaveAttribute("href", "/dossiers/eu/draenor/newest");
  });

  it("says where each discovery run's sweep chain stands (#884)", () => {
    type Sweep = CollectionMonitorResponse["discoveryRuns"][number]["sweep"];
    const chain = (
      name: string,
      sweep: Partial<Sweep> & Pick<Sweep, "state">
    ): CollectionMonitorResponse["discoveryRuns"][number] => ({
      character: { region: "eu", realm: "draenor", name },
      startedFrom: null,
      status: "complete",
      attempt: 1,
      requestedAt: "2026-09-20T12:00:00.000Z",
      startedAt: "2026-09-20T12:00:01.000Z",
      completedAt: "2026-09-20T12:00:25.000Z",
      errorCode: null,
      fingerprintReleaseReason: null,
      sweep: {
        since: null,
        retryAt: null,
        sealedAt: null,
        publishedCycles: 2,
        chargedRequests: 600,
        ...sweep
      }
    });
    render(
      <CollectionMonitorClient
        initialMonitor={{
          ...completeMonitor,
          discoveryRuns: [
            chain("sealed", {
              state: "sealed",
              sealedAt: "2026-09-20T12:05:00.000Z"
            }),
            chain("sweeping", {
              state: "sweeping",
              since: "2026-09-20T12:01:00.000Z"
            }),
            chain("budget", {
              state: "waiting_budget",
              since: "2026-09-20T12:02:00.000Z"
            }),
            chain("retrying", {
              state: "retrying",
              retryAt: "2026-09-20T12:20:00.000Z"
            }),
            chain("unknown", { state: "sealed_time_unknown" }),
            chain("nosweep", {
              state: "none",
              publishedCycles: 0,
              chargedRequests: null
            })
          ]
        }}
      />
    );

    const table = screen.getByRole("table", { name: "Discovery runs" });
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((header) => header.textContent);
    // The first result is not when the chain finished.
    expect(headers).toContain("First result");
    expect(headers).not.toContain("Finished");
    const cells = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((row) => {
        const values = within(row)
          .getAllByRole("cell")
          .map((cell) => cell.textContent);
        // The character is a row header, so cells start one column later.
        return ["Sweep", "Sealed", "Cycles", "Requests charged"].map(
          (name) => values[headers.indexOf(name) - 1]
        );
      });
    expect(cells).toEqual([
      ["Sealed", "20 Sept 2026, 12:05:00", "2", "600"],
      ["Sweeping, cycle 3 since 20 Sept 2026, 12:01:00", "—", "2", "600"],
      [
        "Waiting for the hourly budget since 20 Sept 2026, 12:02:00",
        "—",
        "2",
        "600"
      ],
      ["Retrying at 20 Sept 2026, 12:20:00", "—", "2", "600"],
      ["Sealed", "Time not recorded", "2", "600"],
      ["No sweep", "—", "—", "—"]
    ]);
  });

  it("says why each evidence run was queued", () => {
    // Break caught: a backed-up queue could only be explained by inferring
    // each run's origin from indirect clues (#708).
    render(
      <CollectionMonitorClient
        initialMonitor={{
          ...inFlightMonitor,
          failed: multipleTerminalMonitor.failed
        }}
      />
    );

    const inFlight = screen.getByRole("table", {
      name: "In flight and pending"
    });
    expect(
      within(inFlight).getByRole("columnheader", { name: "Origin" })
    ).toBeVisible();
    expect(within(inFlight).getAllByRole("row")[1]).toHaveTextContent(
      "dossier_initial"
    );
    expect(
      within(screen.getByRole("table", { name: "Completed" })).getByText(
        "dossier_read"
      )
    ).toBeVisible();
    expect(
      within(screen.getByRole("table", { name: "Failed" })).getByText(
        "fingerprint_admission"
      )
    ).toBeVisible();
  });

  it("links each evidence run to the character whose search started it", () => {
    // Break caught: an alt's run named only the alt, so a queue full of alts
    // could not be traced back to the searches that queued them.
    render(
      <CollectionMonitorClient
        initialMonitor={{
          ...inFlightMonitor,
          failed: multipleTerminalMonitor.failed
        }}
      />
    );

    for (const name of ["In flight and pending", "Completed", "Failed"]) {
      const table = screen.getByRole("table", { name });
      expect(
        within(table).getByRole("columnheader", { name: "Started by" })
      ).toBeVisible();
    }
    const inFlight = screen.getByRole("table", {
      name: "In flight and pending"
    });
    const [, unrooted, rooted] = within(inFlight).getAllByRole("row");
    expect(
      within(rooted!).getByRole("link", { name: /searcher — draenor/i })
    ).toHaveAttribute("href", "/dossiers/eu/draenor/searcher");
    // No root is said as such, never shown as the run's own character.
    expect(within(unrooted!).getByText("No root recorded")).toBeInTheDocument();
    expect(
      within(unrooted!)
        .getAllByRole("link")
        .map((link) => link.textContent)
    ).toEqual(["ryii — silvermoon (EU)"]);
    expect(
      within(screen.getByRole("table", { name: "Failed" })).getByRole("link", {
        name: /searcher — draenor/i
      })
    ).toHaveAttribute("href", "/dossiers/eu/draenor/searcher");
  });

  it("says when no discovery runs have been requested", () => {
    render(<CollectionMonitorClient initialMonitor={completeMonitor} />);

    expect(
      within(screen.getByRole("table", { name: "Discovery runs" })).getByText(
        "No discovery runs have been requested."
      )
    ).toBeVisible();
  });

  it("links each run's character to its dossier", () => {
    render(<CollectionMonitorClient initialMonitor={inFlightMonitor} />);

    expect(
      screen.getByRole("link", { name: /searcher — draenor/i })
    ).toHaveAttribute("href", "/dossiers/eu/draenor/searcher");
    expect(
      screen.getByRole("link", { name: /unrelated — area-52/i })
    ).toHaveAttribute("href", "/dossiers/us/area-52/unrelated");
  });

  it("moves the matching in-flight run into completed after a complete publication", async () => {
    // Break caught: an authoritative publication could leave the visible monitor stale.
    const fetchMock = mockFetchMonitor(completeMonitor);

    render(<CollectionMonitorClient initialMonitor={inFlightMonitor} />);
    await advance(1_000);

    expect(screen.getAllByText("complete")).not.toHaveLength(0);
    expect(screen.getByText("unrelated — area-52 (US)")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/operations/collection-monitor?completedLimit=50&failedLimit=50",
      expect.objectContaining({ cache: "no-store" })
    );
  });

  it("shows a partial run's limitation and keeps polling through its continuation", async () => {
    // Break caught: partial evidence could be treated as terminal and never receive its completion.
    mockFetchMonitor(partialMonitor, completeMonitor);

    render(<CollectionMonitorClient initialMonitor={inFlightMonitor} />);
    await advance(1_000);
    expect(screen.getByText("request_cap")).toBeVisible();

    await advance(2_000);
    expect(screen.getAllByText("complete")).not.toHaveLength(0);
  });

  it("does not read an initially terminal monitor", async () => {
    // Break caught: a settled collection could continue making unauthorised background requests.
    const fetchMock = mockFetchMonitor(completeMonitor);

    render(<CollectionMonitorClient initialMonitor={completeMonitor} />);
    await advance(20_000);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("announces a newly terminal matching run once", async () => {
    // Break caught: assistive technology could miss a meaningful publication or hear it repeatedly.
    mockFetchMonitor(partialMonitor, completeMonitor);

    render(<CollectionMonitorClient initialMonitor={inFlightMonitor} />);
    await advance(1_000);
    expect(screen.getByRole("status")).toHaveTextContent(
      "ryii collection is partial."
    );

    await advance(2_000);
    expect(screen.getByRole("status")).toHaveTextContent(
      "ryii collection is complete."
    );
  });

  it("announces every terminal transition published in one snapshot", async () => {
    // Break caught: a single authoritative publication could hide later terminal transitions from assistive technology.
    mockFetchMonitor(multipleTerminalMonitor);

    render(<CollectionMonitorClient initialMonitor={inFlightMonitor} />);
    await advance(1_000);

    expect(screen.getByRole("status")).toHaveTextContent(
      "ryii collection is complete. blocked collection is failed."
    );
  });

  it("does not announce an identical snapshot", async () => {
    // Break caught: unchanged data could create noisy repeated announcements.
    mockFetchMonitor(inFlightMonitor);

    render(<CollectionMonitorClient initialMonitor={inFlightMonitor} />);
    await advance(0);

    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("does not announce a generated-at-only change", async () => {
    // Break caught: timestamp-only updates could create noisy repeated announcements.
    mockFetchMonitor({
      ...inFlightMonitor,
      generatedAt: "2026-09-20T12:00:01.000Z"
    });

    render(<CollectionMonitorClient initialMonitor={inFlightMonitor} />);
    await advance(0);

    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("retains the last monitor snapshot after an unauthorized poll response", async () => {
    // Break caught: an expired session could clear the monitor or retry indefinitely.
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    render(<CollectionMonitorClient initialMonitor={inFlightMonitor} />);
    await advance(1_000);
    await advance(20_000);

    expect(screen.getByText("ryii — silvermoon (EU)")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Your operator session is no longer authorized."
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  describe("completed runs", () => {
    function completedRuns(
      count: number,
      from = 0
    ): CollectionMonitorResponse["completed"] {
      return Array.from({ length: count }, (_, index) => ({
        character: {
          region: "eu",
          realm: "silvermoon",
          name: `run${from + index}`
        },
        state: "complete",
        origin: "dossier_read",
        root: null,
        limitationCode: null,
        parseLimitationCode: null,
        completedAt: new Date(
          Date.UTC(2026, 8, 20, 12, 0, 0) - (from + index) * 60_000
        ).toISOString(),
        evidenceVersion: 13
      }));
    }

    const firstPage: CollectionMonitorResponse = {
      generatedAt: "2026-09-20T12:00:00.000Z",
      hasActiveRuns: false,
      inFlight: [],
      completed: completedRuns(50),
      hasMoreCompleted: true,
      failed: [],
      hasMoreFailed: false,
      discoveryRuns: []
    };

    const secondPage: CollectionMonitorResponse = {
      ...firstPage,
      completed: completedRuns(60),
      hasMoreCompleted: false
    };

    function stubIntersectionObserver() {
      const observers: {
        callback: (entries: IntersectionObserverEntry[]) => void;
        root: Element | Document | null | undefined;
        disconnected: boolean;
      }[] = [];
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          private readonly record;
          constructor(
            callback: (entries: IntersectionObserverEntry[]) => void,
            options?: IntersectionObserverInit
          ) {
            this.record = {
              callback,
              root: options?.root,
              disconnected: false
            };
            observers.push(this.record);
          }
          observe() {}
          disconnect() {
            this.record.disconnected = true;
          }
        }
      );
      const intersect = async () => {
        const live = observers.filter((observer) => !observer.disconnected);
        await act(async () => {
          for (const observer of live) {
            observer.callback([
              { isIntersecting: true } as IntersectionObserverEntry
            ]);
          }
        });
        await advance(0);
      };
      return { observers, intersect };
    }

    it.each(["In flight and pending", "Completed", "Failed", "Discovery runs"])(
      "scrolls %s within a capped region rather than growing the page",
      (name) => {
        // Break caught: an uncapped table grows with its rows, so a burst of
        // failures pushed every table below it off the page.
        render(<CollectionMonitorClient initialMonitor={firstPage} />);

        const region = screen.getByRole("region", { name });
        expect(region).toHaveClass("collection-monitor-table-scroll--capped");
        // Scrollable regions must be reachable without a pointer.
        expect(region).toHaveAttribute("tabindex", "0");
      }
    );

    it("loads the next page of older runs when asked", async () => {
      // Break caught: without paging, older completed runs past the first page
      // would be unreachable from the monitor.
      const fetchMock = mockFetchMonitor(secondPage);
      render(<CollectionMonitorClient initialMonitor={firstPage} />);
      expect(screen.queryByText(/run55 —/)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
      await advance(0);

      expect(fetchMock).toHaveBeenCalledWith(
        "/api/operations/collection-monitor?completedLimit=100&failedLimit=50",
        expect.objectContaining({ cache: "no-store" })
      );
      expect(screen.getByText(/run55 —/)).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Load older runs" })
      ).not.toBeInTheDocument();
      // Runs paged in had already finished, so none is announced as news.
      expect(screen.getByRole("status")).toBeEmptyDOMElement();
    });

    it("loads older runs as the end of the capped table scrolls into view", async () => {
      const fetchMock = mockFetchMonitor(secondPage);
      const { observers, intersect } = stubIntersectionObserver();
      render(<CollectionMonitorClient initialMonitor={firstPage} />);

      expect(observers[0]?.root).toBe(
        screen.getByRole("region", { name: "Completed" })
      );
      await intersect();

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(screen.getByText(/run55 —/)).toBeInTheDocument();
    });

    it("keeps polling at the loaded depth", async () => {
      // Break caught: a poll at the first page's limit would snap the table
      // back to fifty rows while the operator is reading older ones.
      const fetchMock = mockFetchMonitor(
        { ...secondPage, hasMoreCompleted: true, hasActiveRuns: true },
        secondPage
      );
      render(<CollectionMonitorClient initialMonitor={firstPage} />);

      fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
      await advance(0);
      await advance(1_000);

      expect(fetchMock).toHaveBeenLastCalledWith(
        "/api/operations/collection-monitor?completedLimit=100&failedLimit=50",
        expect.anything()
      );
    });

    it("drops a poll read at a shallower depth that resolves after a load", async () => {
      // Break caught: a poll already in flight at fifty rows when "Load older
      // runs" landed replaced the deeper snapshot, snapping the table back.
      let resolvePoll: ((response: Response) => void) | undefined;
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              resolvePoll = resolve;
            })
        )
        .mockResolvedValueOnce(
          Response.json({
            ...secondPage,
            hasActiveRuns: true,
            hasMoreCompleted: true
          })
        );
      vi.stubGlobal("fetch", fetchMock);
      render(
        <CollectionMonitorClient
          initialMonitor={{ ...firstPage, hasActiveRuns: true }}
        />
      );

      await advance(1_000);
      expect(fetchMock).toHaveBeenLastCalledWith(
        "/api/operations/collection-monitor?completedLimit=50&failedLimit=50",
        expect.anything()
      );

      fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
      await advance(0);
      expect(screen.getByText(/run55 —/)).toBeInTheDocument();

      await act(async () => {
        resolvePoll?.(Response.json({ ...firstPage, hasActiveRuns: true }));
      });
      await advance(0);

      expect(screen.getByText(/run55 —/)).toBeInTheDocument();
    });

    it("stops loading on scroll after a failed page until pressed again", async () => {
      // Break caught: the still-visible button re-arms the observer, so a
      // failing page would be re-requested in a tight loop.
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(Response.json(secondPage));
      vi.stubGlobal("fetch", fetchMock);
      const { intersect } = stubIntersectionObserver();
      render(<CollectionMonitorClient initialMonitor={firstPage} />);

      await intersect();
      await intersect();
      expect(fetchMock).toHaveBeenCalledOnce();

      fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
      await advance(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/run55 —/)).toBeInTheDocument();
    });

    it("stops offering more once a read returns as many runs as it may", async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementation(async (input) => {
          const limit = Number(
            new URL(String(input), "https://slashwho.example").searchParams.get(
              "completedLimit"
            )
          );
          // Only the last read needs its full depth; rendering every
          // intermediate page in full makes the test crawl.
          return Response.json({
            ...firstPage,
            completed: completedRuns(limit === 1_000 ? limit : 50)
          });
        });
      vi.stubGlobal("fetch", fetchMock);
      render(<CollectionMonitorClient initialMonitor={firstPage} />);

      for (let page = 2; page <= 20; page += 1) {
        fireEvent.click(
          screen.getByRole("button", { name: "Load older runs" })
        );
        await advance(0);
      }

      expect(fetchMock).toHaveBeenLastCalledWith(
        "/api/operations/collection-monitor?completedLimit=1000&failedLimit=50",
        expect.anything()
      );
      expect(
        screen.queryByRole("button", { name: "Load older runs" })
      ).not.toBeInTheDocument();
      expect(
        screen.getByText("Showing the latest 1,000 completed runs.")
      ).toBeVisible();
    });
  });

  describe("failed runs", () => {
    const base = Date.UTC(2026, 8, 20, 12, 0, 0);

    /** Newest first; a higher `minutesAgo` is an older failure. */
    function failedRun(
      name: string,
      minutesAgo: number
    ): CollectionMonitorResponse["failed"][number] {
      return {
        character: { region: "eu", realm: "silvermoon", name },
        origin: "dossier_read",
        root: null,
        errorCode: "abandoned",
        stoppedAt: new Date(base - minutesAgo * 60_000).toISOString()
      };
    }

    function failedRuns(count: number, from = 0) {
      return Array.from({ length: count }, (_, index) =>
        failedRun(`fail${from + index}`, from + index)
      );
    }

    const firstPage: CollectionMonitorResponse = {
      generatedAt: "2026-09-20T12:00:00.000Z",
      hasActiveRuns: true,
      inFlight: [],
      completed: [],
      hasMoreCompleted: false,
      failed: failedRuns(50),
      hasMoreFailed: true,
      discoveryRuns: []
    };

    it("loads the next page of older failed runs, silently, and polls at that depth", async () => {
      // Break caught: older failures would be unreachable, or each one paged in
      // would be announced as though it had just failed.
      const deeper = {
        ...firstPage,
        failed: failedRuns(60),
        hasMoreFailed: false
      };
      const fetchMock = mockFetchMonitor(deeper, deeper);
      render(<CollectionMonitorClient initialMonitor={firstPage} />);

      fireEvent.click(
        screen.getByRole("button", { name: "Load older failed runs" })
      );
      await advance(0);

      expect(screen.getByText(/fail55 —/)).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Load older failed runs" })
      ).not.toBeInTheDocument();
      expect(screen.getByRole("status")).toBeEmptyDOMElement();

      await advance(1_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenLastCalledWith(
        "/api/operations/collection-monitor?completedLimit=50&failedLimit=100",
        expect.anything()
      );
      expect(screen.getByRole("status")).toBeEmptyDOMElement();
    });

    it("reads one page at a time when both tables could load more", async () => {
      // Break caught: two overlapping loads each carry the other table's old
      // depth, so whichever landed last would undo the first.
      let resolveLoad: ((response: Response) => void) | undefined;
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveLoad = resolve;
          })
      );
      vi.stubGlobal("fetch", fetchMock);
      const both = {
        ...firstPage,
        hasActiveRuns: false,
        completed: completeMonitor.completed,
        hasMoreCompleted: true
      };
      render(<CollectionMonitorClient initialMonitor={both} />);

      const completed = screen.getByRole("button", { name: "Load older runs" });
      const failed = screen.getByRole("button", {
        name: "Load older failed runs"
      });
      act(() => {
        completed.click();
        failed.click();
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(failed).toBeDisabled();

      await act(async () => resolveLoad?.(Response.json(both)));
      await advance(0);
      expect(failed).toBeEnabled();
      fireEvent.click(failed);
      expect(fetchMock).toHaveBeenLastCalledWith(
        "/api/operations/collection-monitor?completedLimit=100&failedLimit=100",
        expect.anything()
      );
    });

    it("says how many are shown when no more can be loaded", () => {
      render(
        <CollectionMonitorView
          monitor={{ ...firstPage, failed: failedRuns(3) }}
        />
      );
      expect(
        screen.getByText("Showing the latest 3 failed runs.")
      ).toBeVisible();
    });

    it("announces a new failure and not the run it pushes off the list", async () => {
      // Break caught: bounding the list must not hide a fresh failure, nor turn
      // the row it displaced into a terminal transition.
      mockFetchMonitor({
        ...firstPage,
        failed: [failedRun("fresh", -1), ...failedRuns(49)]
      });
      render(<CollectionMonitorClient initialMonitor={firstPage} />);
      await advance(1_000);

      expect(screen.getByRole("status").textContent).toBe(
        "fresh collection is failed."
      );
    });

    it("does not announce an older completion when a failure drops off the list", async () => {
      // Break caught: a character completed, then failed. Once the failure is
      // displaced only the completion is listed, which read as a change from
      // failed to complete although nothing had happened to that character.
      const completed: CollectionMonitorResponse["completed"] = [
        {
          ...completeMonitor.completed[0]!,
          character: { region: "eu", realm: "silvermoon", name: "fail49" },
          completedAt: new Date(base - 300 * 60_000).toISOString()
        }
      ];
      mockFetchMonitor({
        ...firstPage,
        completed,
        failed: [failedRun("fresh", -1), ...failedRuns(49)]
      });
      render(
        <CollectionMonitorClient initialMonitor={{ ...firstPage, completed }} />
      );
      await advance(1_000);

      expect(screen.getByRole("status").textContent).toBe(
        "fresh collection is failed."
      );
    });

    it("does not announce a failure that slides back into the list", async () => {
      // Break caught: a displaced row is unknown to the previous snapshot, so
      // seeing it again must not read as a new failure. A bulk cancellation
      // stamps many runs with one time, so an equal time is not newer either.
      mockFetchMonitor({
        ...firstPage,
        failed: [...failedRuns(48), failedRun("older", 49)]
      });
      render(<CollectionMonitorClient initialMonitor={firstPage} />);
      await advance(1_000);

      expect(screen.getByRole("status")).toBeEmptyDOMElement();
    });

    it("announces a completion that follows a failure still on the list", async () => {
      // Break caught: a listed failure outranked every later publication of the
      // same character, so its recovery was never announced.
      mockFetchMonitor({
        ...firstPage,
        completed: [
          {
            ...completeMonitor.completed[0]!,
            character: { region: "eu", realm: "silvermoon", name: "fail3" },
            completedAt: new Date(base + 60_000).toISOString()
          }
        ]
      });
      render(<CollectionMonitorClient initialMonitor={firstPage} />);
      await advance(1_000);

      expect(screen.getByRole("status").textContent).toBe(
        "fail3 collection is complete."
      );
    });
  });
});
