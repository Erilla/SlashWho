/**
 * How much of the document is here, by its element count and the length of its
 * last script, where the raids' data arrives. Reading all of its text instead
 * held a phone up for a tenth of a second.
 */
function arrived(): string {
  const script = [...document.scripts].at(-1);
  const text = script?.lastChild?.textContent ?? "";
  return [
    document.getElementsByTagName("*").length,
    script?.childNodes.length,
    text.length
  ].join();
}

/**
 * Calls back once if the page's own HTML stops arriving for `ms` (#1068), and
 * returns what stops watching. When the connection drops part way through a
 * page, Chromium leaves the document `loading` for good, with no event and no
 * failure to catch, so standing still is the only sign of it. A slow connection
 * keeps adding to the document, however long it takes in all.
 */
export function onPageStall(ms: number, stalled: () => void): () => void {
  let last = arrived();
  let still = 0;
  const timer = setInterval(() => {
    // All of it is here, so standing still means nothing.
    if (document.readyState !== "loading") {
      clearInterval(timer);
      return;
    }
    const now = arrived();
    still = now === last ? still + 1 : 0;
    last = now;
    if (still < 10) return;
    clearInterval(timer);
    stalled();
  }, ms / 10);
  return () => clearInterval(timer);
}
