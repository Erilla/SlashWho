// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { onPageStall } from "./page-stall";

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
