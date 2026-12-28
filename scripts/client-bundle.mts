import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";

/**
 * What the browser downloads from a production build of the web app, and what
 * it must never download (#835).
 *
 * `@slashwho/domain`'s barrel reaches every generated catalogue, so one careless
 * import in a client component adds all of them to the page, or, through the
 * header's search form, to every page. Nothing breaks when that happens, so
 * only the build output can show it.
 */

/** The only pages that place Cutting Edge in the browser. */
export const dossierPages: readonly string[] = [
  "/demo/page",
  "/dossiers/[region]/[realm]/[name]/page"
];

/** Read by operators alone, and the only page that runs a full schema. */
const operatorPages: readonly string[] = [
  "/operations/collection-monitor/page"
];

/**
 * The most JavaScript a dossier page may load before it is shown, in bytes of
 * gzip (#1030). On a phone the page waits for all of it, at about 5 ms a
 * kilobyte, so growth past this should be a decision rather than an accident:
 * find what was added, and raise it only if the page needs that at once.
 */
export const dossierScriptLimit = 191_000;

type ExcludedModule = Readonly<{
  name: string;
  /**
   * Text the module cannot be bundled without. A marker that stops matching
   * would make the check pass on anything, so each is also looked for where it
   * must exist: see `blindMarkers`.
   */
  marker: string;
  /** Pages that may load it. None means no client chunk may hold it at all. */
  allowedPages: readonly string[];
}>;

export const excludedModules: readonly ExcludedModule[] = [
  {
    name: "dungeon catalogue",
    marker: "journalDungeonId",
    allowedPages: []
  },
  {
    name: "specialisation icon map",
    marker: "spell_deathknight_bloodpresence",
    allowedPages: []
  },
  {
    name: "Buffer polyfill",
    marker: "INSPECT_MAX_BYTES",
    allowedPages: []
  },
  {
    name: "raid catalogue",
    marker: "journalRaidId",
    allowedPages: []
  },
  {
    name: "raid content windows",
    marker: "raiderio-raiding-static-data",
    allowedPages: []
  },
  {
    name: "Warcraft Logs zones",
    marker: "warcraftlogs-world-data-zones",
    allowedPages: []
  },
  {
    name: "Cutting Edge catalogue",
    marker: "blizzard-achievement-category",
    allowedPages: dossierPages
  },
  // zod's classic entry (#830), by two of the parts no page here uses. Client
  // modules check responses with @slashwho/contracts/client instead.
  {
    name: "zod JSON Schema writer",
    marker: "toJSONSchema",
    allowedPages: operatorPages
  },
  {
    name: "zod string formats",
    marker: "cuid2",
    allowedPages: operatorPages
  }
];

export type ClientBundle = Readonly<{
  /** Every JavaScript file the build can serve, by its path under `.next`. */
  chunks: ReadonlyMap<string, string>;
  /** Each page's scripts, by its route, such as `/page` for the homepage. */
  pages: ReadonlyMap<string, readonly string[]>;
  /**
   * Text that must hold every marker: the server's own bundles, which carry
   * all the catalogues, and the polyfill as Next ships it.
   */
  reference: readonly string[];
}>;

function filesUnder(directory: string, suffix: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(suffix))
    .map((path) => path.replaceAll("\\", "/"));
}

type ClientReferenceManifest = Readonly<{
  entryJSFiles: Readonly<Record<string, readonly string[]>>;
}>;

export function readClientBundle(webRoot: string): ClientBundle {
  const output = join(webRoot, ".next");
  const chunks = new Map(
    filesUnder(join(output, "static"), ".js").map((path) => [
      `static/${path}`,
      readFileSync(join(output, "static", path), "utf8")
    ])
  );

  const { rootMainFiles } = JSON.parse(
    readFileSync(join(output, "build-manifest.json"), "utf8")
  ) as Readonly<{ rootMainFiles: readonly string[] }>;

  const pages = new Map<string, readonly string[]>();
  const manifestSuffix = "page_client-reference-manifest.js";
  for (const path of filesUnder(join(output, "server/app"), manifestSuffix)) {
    // The manifest is a script that assigns to a global, not JSON.
    const context: {
      __RSC_MANIFEST?: Record<string, ClientReferenceManifest>;
    } = {};
    runInNewContext(
      readFileSync(join(output, "server/app", path), "utf8"),
      context
    );
    for (const [route, manifest] of Object.entries(
      context.__RSC_MANIFEST ?? {}
    )) {
      // Every entry, the error pages' included: the HTML of any page asks for
      // their scripts too, whether or not they are ever shown.
      const files = Object.values(manifest.entryJSFiles).flat();
      pages.set(route, [...new Set([...rootMainFiles, ...files])].sort());
    }
  }

  const reference = [
    ...filesUnder(join(output, "server"), ".js").map((path) =>
      readFileSync(join(output, "server", path), "utf8")
    ),
    readFileSync(
      join(webRoot, "node_modules/next/dist/compiled/buffer/index.js"),
      "utf8"
    )
  ];
  return { chunks, pages, reference };
}

/** Markers found nowhere they must exist, so whose absence proves nothing. */
export function blindMarkers(bundle: ClientBundle): readonly string[] {
  return excludedModules
    .filter(({ marker }) =>
      bundle.reference.every((text) => !text.includes(marker))
    )
    .map(
      ({ name, marker }) =>
        `The marker for the ${name}, "${marker}", is no longer in the server build. Update it in scripts/client-bundle.mts, or this check cannot see that module.`
    );
}

export function clientBundleProblems(bundle: ClientBundle): readonly string[] {
  const problems = [...blindMarkers(bundle)];
  for (const page of ["/page", ...dossierPages]) {
    if (!bundle.pages.get(page)?.length)
      problems.push(
        `The build lists no scripts for ${page}, so it cannot be checked.`
      );
  }
  for (const page of dossierPages) {
    const { gzip } = pageScriptSize(bundle, page);
    if (gzip > dossierScriptLimit)
      problems.push(
        `${page} loads ${gzip} B of gzipped scripts, over its limit of ${dossierScriptLimit} B. Load what is not needed at once on demand, or raise dossierScriptLimit in scripts/client-bundle.mts and say why.`
      );
  }
  for (const { name, marker, allowedPages } of excludedModules) {
    const holding = [...bundle.chunks]
      .filter(([, text]) => text.includes(marker))
      .map(([path]) => path);
    if (allowedPages.length === 0) {
      for (const path of holding)
        problems.push(`The ${name} is in client chunk ${path}.`);
      continue;
    }
    const pages = [...bundle.pages]
      .filter(
        ([page, files]) =>
          !allowedPages.includes(page) &&
          files.some((file) => holding.includes(file))
      )
      .map(([page]) => page);
    if (pages.length > 0)
      problems.push(
        `The ${name}, in ${holding.join(", ")}, is loaded by: ${pages.join(", ")}.`
      );
  }
  return problems;
}

/** The gzip size of the scripts a page loads, each compressed on its own. */
export function pageScriptSize(
  bundle: ClientBundle,
  page: string
): Readonly<{ files: number; raw: number; gzip: number }> {
  const files = bundle.pages.get(page) ?? [];
  let raw = 0;
  let gzip = 0;
  for (const file of files) {
    const text = bundle.chunks.get(file);
    if (text === undefined) throw new Error(`${page} loads missing ${file}`);
    raw += Buffer.byteLength(text);
    gzip += gzipSync(text).length;
  }
  return { files: files.length, raw, gzip };
}
