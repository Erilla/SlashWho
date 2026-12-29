import { scriptLiteral } from "./script-literal";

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

/**
 * How long the page may stand still ahead of the server's part of it. The
 * server may still be reading, so this is a long wait.
 */
export const topStallMs = 15_000;

/** Where the page says that its own code has started and watches from here. */
export const pageStartedSlot = "__slashwhoPageStarted";

/**
 * An inline script for a page cut off so early that its own code can never
 * start, which leaves the loading view up with nothing behind it to call
 * `onPageStall`. It loads the page again, once: if that load is cut off too,
 * it says so in the loading view.
 *
 * It stands aside once the top has arrived. All that the page's code needs to
 * start is ahead of the top, and loading again with no signal would put the
 * browser's own error in place of a top that can be read.
 *
 * A file that finishes downloading counts as the page still arriving, because
 * on a slow connection the page's code can take longer than its HTML.
 */
export function unstartedPageScript(ms: number, message: string): string {
  return `(function(ms,slot,message){var last,still=0,timer=setInterval(function(){if(window[slot]||document.readyState!=="loading"||document.getElementById("dossier-characters-heading")){clearInterval(timer);return}var scripts=document.scripts,script=scripts[scripts.length-1],now=[document.getElementsByTagName("*").length,script?script.textContent.length:0,performance.getEntriesByType("resource").length].join();still=now===last?still+1:0;last=now;if(still<10)return;clearInterval(timer);var visit=performance.getEntriesByType("navigation")[0];if(visit&&visit.type!=="reload"){location.reload();return}var status=document.querySelector(".dossier-status");if(status)status.textContent=message},ms/10)})(${ms},${scriptLiteral(pageStartedSlot)},${scriptLiteral(message)});`;
}
