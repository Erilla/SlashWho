// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  onPageStall,
  pageStartedSlot,
  unstartedPageScript
} from "./page-stall";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
  document.body.innerHTML = "<main></main><script type='text/plain'></script>";
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("calls back once when nothing more arrives", () => {
  const stalled = vi.fn();
  onPageStall(100, stalled);
  vi.advanceTimersByTime(99);
  expect(stalled).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_000);
  expect(stalled).toHaveBeenCalledOnce();
});

it("waits while the last script's text or the page's elements keep coming", () => {
  const stalled = vi.fn();
  onPageStall(100, stalled);
  const text = document.createTextNode("a");
  document.scripts[0]!.append(text);
  vi.advanceTimersByTime(100);
  text.appendData("b");
  vi.advanceTimersByTime(100);
  document.body.append(document.createElement("p"));
  vi.advanceTimersByTime(100);
  expect(stalled).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  expect(stalled).toHaveBeenCalledOnce();
});

it("stops watching when told to", () => {
  const stalled = vi.fn();
  onPageStall(100, stalled)();
  vi.advanceTimersByTime(1_000);
  expect(stalled).not.toHaveBeenCalled();
});

it("says nothing of a page that has finished", () => {
  const stalled = vi.fn();
  onPageStall(100, stalled);
  vi.spyOn(document, "readyState", "get").mockReturnValue("interactive");
  vi.advanceTimersByTime(1_000);
  expect(stalled).not.toHaveBeenCalled();
});

describe("a page whose own code never starts", () => {
  const reload = vi.fn();
  const view = window as unknown as Record<string, unknown>;
  let resources: unknown[];

  /** Runs the script as the page would, on a visit of the given type. */
  function watch(type: "navigate" | "reload") {
    resources = [];
    document.body.innerHTML = `<p class="dossier-status">Loading</p>`;
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the page runs this text as an inline script
    new Function(
      "location",
      "performance",
      unstartedPageScript(100, "Could not </script> load.")
    )(
      { reload },
      {
        getEntriesByType: (kind: string) =>
          kind === "navigation" ? [{ type }] : resources
      }
    );
  }
  const status = () => document.querySelector(".dossier-status")?.textContent;

  beforeEach(() => reload.mockReset());
  afterEach(() => {
    delete view[pageStartedSlot];
  });

  it("loads again once nothing more arrives, and not before", () => {
    watch("navigate");
    vi.advanceTimersByTime(90);
    resources.push({});
    vi.advanceTimersByTime(100);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(reload).toHaveBeenCalledOnce();
    expect(status()).toBe("Loading");
  });

  it("says so when the second load is cut off too", () => {
    watch("reload");
    vi.advanceTimersByTime(1_000);
    expect(reload).not.toHaveBeenCalled();
    expect(status()).toBe("Could not </script> load.");
  });

  it("leaves a page alone that has started or has all arrived", () => {
    watch("navigate");
    view[pageStartedSlot] = true;
    vi.advanceTimersByTime(1_000);
    delete view[pageStartedSlot];
    watch("navigate");
    vi.spyOn(document, "readyState", "get").mockReturnValue("interactive");
    vi.advanceTimersByTime(1_000);
    expect(reload).not.toHaveBeenCalled();
    expect(status()).toBe("Loading");
  });

  it("never takes away a top that has arrived", () => {
    watch("navigate");
    document.body.innerHTML += `<h2 id="dossier-characters-heading"></h2>`;
    vi.advanceTimersByTime(1_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it("cannot close the script element it is in", () => {
    expect(unstartedPageScript(100, "</script>")).not.toContain("</script");
  });
});
