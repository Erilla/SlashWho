import type { ResponseCheck } from "@slashwho/contracts/client";

import { credentialStorageKey } from "./api-credentials";
import {
  dossierReadHeaders,
  type DossierReadTrigger
} from "./dossier-read-trigger";
import {
  fetchDossierApi,
  parseDossierResponse,
  type DossierApiResult,
  type DossierRequestInit
} from "./dossier-api";
import { reportEarlyRead } from "./dossier-load-view";

/**
 * Where the shell's script leaves the read it started, for the client. The
 * load profiler watches it to report whether the early read fired.
 */
export const earlyReadSlot = "__slashwhoEarlyDossierRead";

type EarlyRead = Readonly<{ path: string; response: Promise<Response> }>;

/**
 * Unset until the script or the client gets there; `null` once the client has
 * asked, which tells a script that runs later to send nothing.
 */
type EarlyReadSlot = EarlyRead | null | undefined;

/** What the client's own first read sends, so the two log alike (#863). */
const firstReadTrigger: DossierReadTrigger = "first";

/** A value as a script literal that cannot close the `<script>` it is in. */
function scriptLiteral(value: string | Record<string, string>): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/**
 * The shell's inline script, which starts a dossier's first read while the
 * HTML is still parsing rather than after the client has hydrated (#667).
 *
 * It sends exactly the request the client would: `GET` with `no-store`, the
 * visitor's cookies and the first read's own headers (#863). A visitor
 * with credentials saved in this browser is left to the client, whose `credentialHeadersForRequest` checks the account
 * session before attaching them; any saved value is enough to stand aside,
 * so the script never sends a read the client would have sent differently.
 *
 * It runs as an async module (#838), so the client's own code can come first,
 * for instance from a warm cache. The script then finds the slot closed and
 * leaves the read to the client.
 */
export function earlyDossierReadScript(path: string): string {
  return `(function(path,key,slot,headers){if(window[slot]!==undefined)return;try{var raw=window.localStorage.getItem(key);if(raw){var saved=JSON.parse(raw);for(var field in saved){if(typeof saved[field]==="string"&&saved[field])return;}}}catch(e){}try{var response=fetch(path,{cache:"no-store",headers:headers});response.catch(function(){});window[slot]={path:path,response:response};}catch(e){}})(${scriptLiteral(path)},${scriptLiteral(credentialStorageKey)},${scriptLiteral(earlyReadSlot)},${scriptLiteral(dossierReadHeaders(firstReadTrigger))});`;
}

/** Leaves a read made for the page where its first read looks for one. */
export function leaveEarlyDossierRead(
  path: string,
  response: Promise<Response>
): void {
  // A page that never takes it, or that fails first, leaves nothing unhandled.
  response.catch(() => {});
  (window as unknown as Record<string, EarlyReadSlot>)[earlyReadSlot] = {
    path,
    response
  };
}

/**
 * The response to the read the shell started for `path`, at most once. The
 * slot is closed whatever it held, so a later read, or a read of another page
 * reached by client navigation, always goes to the network, and a script that
 * has yet to run sends nothing.
 */
export function takeEarlyDossierRead(path: string): Promise<Response> | null {
  const holder = window as unknown as Record<string, EarlyReadSlot>;
  const early = holder[earlyReadSlot];
  holder[earlyReadSlot] = null;
  return early?.path === path ? early.response : null;
}

/**
 * A page's first full dossier read: the shell's read when it started one,
 * otherwise `fetchDossierApi`. The shell's read cannot be aborted, so a caller
 * checks its own signal once this settles, as it does after any read.
 */
export function fetchFirstDossierRead<T>(
  path: string,
  check: ResponseCheck<T>,
  init: DossierRequestInit = {}
): Promise<DossierApiResult<T>> {
  const early = takeEarlyDossierRead(path);
  reportEarlyRead(early !== null);
  const options = { endpoint: "dossier" } as const;
  return early
    ? parseDossierResponse(early, check, options)
    : fetchDossierApi(path, check, init, options);
}
