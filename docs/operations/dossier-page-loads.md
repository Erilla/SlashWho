# Dossier page loads

How long visitors wait for a dossier page, and what goes wrong only in their
browser (#795). `http_request` stops once the response is built. This is the
rest.

Each dossier page view sends one small report as it ends, and the web logs it
as one `client_dossier_load` event. Nothing is written to the database or kept
in the browser. The report is anonymous: it has no address, character, realm,
guild, account, browser name, error text or id, and the route drops any field
it does not know. The names, types and limits are in
`apps/web/src/lib/dossier-load-fields.ts`.

## The event

**An absent field was not measured. It never means 0.** A 0 that is there was
measured, such as a `cls` of 0 on a page that never moved.

| Field                  | Values                              | Meaning                                                                                                                 |
| ---------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `viewStart`            | `load`, `navigation`                | The page was loaded, or reached by a link or search inside the site. Never compare the two: their clocks start apart    |
| `ttfbMs`               | whole ms, 0 to 3,600,000            | Time to First Byte of the page. `load` only                                                                             |
| `lcpMs`                | the same                            | Largest Contentful Paint. `load` only                                                                                   |
| `inpMs`                | the same                            | Interaction to Next Paint, the slowest typical response to a click or key. `load` only, and absent if there was none    |
| `cls`                  | 0 to 100, three decimals            | Cumulative Layout Shift. `load` only                                                                                    |
| `dossierShownMs`       | whole ms, 0 to 3,600,000            | Until the first dossier was on the page, even one with only the searched character                                      |
| `charactersShownMs`    | the same                            | Until the connected-characters panel listed the linked characters. Equal to the one above when no research was followed |
| `firstParseMs`         | the same                            | Parsing the first full dossier's JSON, without its download                                                             |
| `firstValidateMs`      | the same                            | Checking that dossier against its schema                                                                                |
| `parseValidateMs`      | the same                            | Both, added up over every full read of the view                                                                         |
| `earlyRead`            | boolean                             | Whether the first read started before the page's JavaScript: from the HTML (#667), or on the server (see `serverRead`)  |
| `serverRead`           | `true`, or absent                   | The server made the first read, and rendered the top if the dossier was finished (#1068)                                |
| `followedResearch`     | boolean                             | Whether the page followed a discovery job before it could list the linked characters                                    |
| `fullReads`            | count, 0 to 100,000                 | Full dossier reads started                                                                                              |
| `progressReads`        | the same                            | Evidence progress reads started (#690)                                                                                  |
| `unreachable`          | the same                            | Times the page said that the dossier could not be loaded                                                                |
| `pollUnavailable`      | the same                            | Times polling went from working to failing                                                                              |
| `sizeBucket`           | `small`, `medium`, `large`          | The first full dossier's JSON: under 100 KB, under 500 KB, or more                                                      |
| `characterBucket`      | `1`, `2_to_5`, `6_or_more`          | How many characters that page listed                                                                                    |
| `<endpoint>_<outcome>` | count, 0 to 100,000; absent if none | Failed requests, see below                                                                                              |
| `failures`             | their sum                           | Added up by the server                                                                                                  |
| `suppressed`           | count                               | Reports accepted but not logged since the last logged one                                                               |

The endpoints are `dossier`, `dossier_initial` (the read of the searched
character alone, which the server logs as `dossier` with `readKind` `initial`),
`dossier_start`, `dossier_research_status`, `dossier_evidence_runs`,
`dossier_boss_evidence`, `dossier_tier_search` and `dossier_refresh`. The
outcomes are:

- `refused`: a status that is not an answer. A 409 is left out, because it
  tells the page to do something else first.
- `unexpected`: a success whose body the page could not read. The server
  logged a 200. More than a stray one after a deploy is a contract mismatch,
  or pages left open since before it.
- `network`: no answer, or one cut off. A request the page itself cancelled is
  not counted.

## Views the server rendered

With [the server-rendered top](server-rendered-dossier.md) on, `serverRead` is
`true` for the views it served. Their figures compare with the others':

- `dossierShownMs` and `charactersShownMs` are when the top came on show, which
  is before the page's JavaScript runs. The raids follow, and are not timed.
- `sizeBucket`, `firstParseMs` and `firstValidateMs` are of the whole dossier,
  as always.
- `lcpMs` cannot show the gain: the largest text is the character's name, which
  the loading page already has.
- A `dossier_network` failure is a page cut off behind its top. `fullReads` then
  counts the read that was lost and the one the browser made instead.
- A view left before the JavaScript ran sends no report, as before. The visitor
  may by then have read the top.

## What it cannot tell you

- **It is a sample.** Browsers drop some reports, and phones that close a page
  from the background often send none. Do not read the number of events as the
  number of views: `page_view` counts page loads.
- **A view ends once.** A page restored with the back button after reporting
  does not report again, whatever happens on it then.
- **Web vitals belong to the page load.** A dossier reached inside the site has
  none, and neither has one left by a link before the browser finished `cls`
  and `inpMs`.
- **A page that was hidden before its dossier arrived has no `…ShownMs`.** It
  waits until it is looked at, so its time says nothing.
- **Anyone can send one.** The route checks the shape and limits the rate, but
  a script can still post believable figures. Do not alert on it.

## The route

`POST /api/dossier-loads`, endpoint `dossier_load`. It answers 204 with no
body, only to JSON sent by a page of this site. Its allowance is the size of
the public-read one (`PUBLIC_READS_PER_MINUTE`) and apart from it, so a report
never costs a visitor a dossier read. On an `http_request` a refusal is
`limiter` `client_report` or a `reason`: `not_same_origin`,
`invalid_content_type`, `too_large` (over 2 KB), `invalid_json` or
`invalid_payload`.

One web process logs at most 60 reports a minute, and as many `http_request`
lines for them, and each kind of refusal once a minute. `suppressed` counts
the rest. [`web_request_timings`](web-request-timings.md) counts every request,
logged or not.

## Reading it

The middle and the slow end of each figure, by how the view began, whether the
server or the browser made its first read, and how large its dossier was:

```bash
railway logs -e prod -s web --json -n 5000 --since 24h | node -e '
const groups = new Map(), failures = {}; let events = 0, suppressed = 0;
for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (r.event !== "client_dossier_load") continue;
  events++; suppressed += Number(r.suppressed ?? 0);
  for (const [name, value] of Object.entries(r))
    if (/_(refused|unexpected|network)$|^(unreachable|pollUnavailable)$/.test(name))
      failures[name] = (failures[name] ?? 0) + Number(value);
  const key = [r.viewStart, r.followedResearch ? "research" : "ready",
    r.serverRead ? "server" : "browser",
    r.sizeBucket ?? "no dossier"].join(" / ");
  groups.set(key, [...(groups.get(key) ?? []), r]);
}
const names = ["ttfbMs", "lcpMs", "inpMs", "cls", "dossierShownMs",
  "charactersShownMs", "firstParseMs", "firstValidateMs", "parseValidateMs"];
for (const [key, rows] of [...groups].sort()) {
  const early = rows.filter((r) => r.earlyRead !== undefined);
  console.log(`\n${key}: ${rows.length} views, early read used in ` +
    `${early.filter((r) => String(r.earlyRead) === "true").length} of ${early.length}`);
  console.table(Object.fromEntries(names.flatMap((name) => {
    const values = rows.filter((r) => r[name] !== undefined)
      .map((r) => Number(r[name])).sort((a, b) => a - b);
    const at = (p) => values[Math.ceil(p * values.length) - 1];
    return values.length === 0 ? []
      : [[name, { measured: values.length, p50: at(0.5), p75: at(0.75), max: at(1) }]];
  })));
}
console.log({ events, suppressed, failures });'
```

`measured` is how many views carried the figure. Below a few dozen, read the
values as examples.

To see what a change to the browser's schema check does (#830), compare
`firstValidateMs` before and after it within the same `sizeBucket`.
`firstParseMs` beside it should not move, and says whether the two periods had
similar devices.
