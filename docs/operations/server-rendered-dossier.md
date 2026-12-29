# The server-rendered top of a dossier

On a phone, a dossier's data arrives well before the page's JavaScript can draw
it. With `SERVER_RENDERED_DOSSIER_ENABLED` set to `true` on the web service, the
server reads a finished dossier itself and sends the top of it as HTML (#1068):

1. today's loading page, at once;
2. the heading, characters and Cutting Edge as HTML, when the read has answered;
3. the whole dossier as data, from which the browser draws the guild history and
   raids.

The switch is **off** unless it is exactly `true`. It is read on each visit, so
turning it on or off needs a restart of the web service but no release. With it
off, the page is as it was.

## Who gets it

A visitor who opens the page itself, is not signed in and has no provider keys
saved in the browser. Everyone else gets today's page and the browser's own
read:

- **Signed-in visitors**, known by the session cookie.
- **Visitors with saved keys**, whose read must carry them. The server cannot
  see browser storage, so the cookie `slashwho-browser-keys=1` says that there
  are some, and nothing about them. It is set when keys are saved and, with the
  switch on, renewed on each dossier visit that finds them. It is removed when
  they are cleared. Where the cookie is missing or has expired (Safari keeps one
  set by a script for a week), the visit that finds the keys is rendered by the
  server with the site's own keys, and the next one is not.
- **Anything that does not send `Sec-Fetch-Dest: document`**, such as a crawler,
  a link preview or an old browser, and anything that names a `Sec-Purpose`,
  such as a prefetch. The server starts no read for these.
- **A visit to a job** (`?job=`).

A dossier that is not finished is still read by the server, but shows today's
loading and research flow, which starts from the server's answer.

## What stays the same

- **One read per page load.** It goes through the handler of
  `GET /api/dossiers/{region}/{realm}/{name}`, so its rate limit, removal checks,
  validation and `http_request` record are the route's own.
- **Caching.** The HTML is `Cache-Control: no-store`.
- **The hidden-character filter** never leaves the browser. The eye icons may be
  wrong until the JavaScript runs. The raids are drawn after the filter is read.

## When the connection drops

If the page stops arriving, the browser reads the dossier itself, and shows
today's error message if that fails too. Chromium does not say that a page was
cut off, so the page looks for HTML that has stopped growing: for 3 seconds
behind the top, and for 15 seconds ahead of it, when the server may still be
reading. Such a visit makes a second read, and counts one `dossier_network`
failure if it already had the top.

The page's own code cannot do that if the connection drops before the code can
start, which happens when only the loading view has arrived. A small script sent
ahead of the loading view watches for this. After 15 seconds with no more HTML
and no more files, it loads the page again, once. If the second load is cut off
too, it puts today's error message in place of the loading text. It never loads
the page again once the top has arrived.

## Known costs

- For a second or two on a phone, the dossier can be read but its buttons do
  nothing yet.
- The largest dossier's raids arrive a little later than with the switch off.
- The server does more work for each visit, so several of the largest dossiers
  opened at once hold up other visitors for longer.

## Measuring it

`client_dossier_load` carries `serverRead: true` for these visits and leaves the
field out for the rest. See [dossier page loads](dossier-page-loads.md), whose
script lists the two apart.
