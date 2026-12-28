import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  type ClientBundle,
  clientBundleProblems,
  dossierPages,
  dossierScriptLimit,
  excludedModules,
  pageScriptSize
} from "./client-bundle.mts";

const dossierPage = "/dossiers/[region]/[realm]/[name]/page";

function marker(name: string): string {
  const excluded = excludedModules.find((item) => item.name === name);
  if (!excluded) throw new Error(`${name} is not an excluded module`);
  return excluded.marker;
}

/** A build with a shared chunk, a dossier chunk and the given contents. */
function bundle(
  contents: Readonly<{ shared?: string; dossier?: string; unlisted?: string }>,
  overrides: Partial<ClientBundle> = {}
): ClientBundle {
  return {
    chunks: new Map([
      ["shared.js", contents.shared ?? ""],
      ["dossier.js", contents.dossier ?? ""],
      ["unlisted.js", contents.unlisted ?? ""]
    ]),
    pages: new Map<string, readonly string[]>([
      ["/page", ["shared.js"]],
      ...dossierPages.map(
        (page) => [page, ["shared.js", "dossier.js"]] as const
      )
    ]),
    reference: excludedModules.map((item) => item.marker),
    ...overrides
  };
}

describe("clientBundleProblems", () => {
  it("accepts a build with Cutting Edge on the dossier pages alone", () => {
    const dossierData = excludedModules
      .filter((item) => item.allowedPages.includes(dossierPage))
      .map((item) => item.marker)
      .join();
    expect(clientBundleProblems(bundle({ dossier: dossierData }))).toEqual([]);
  });

  it.each([
    "dungeon catalogue",
    "specialisation icon map",
    "Buffer polyfill",
    "raid catalogue",
    "raid content windows",
    "Warcraft Logs zones"
  ])("refuses the %s in any client chunk", (name) => {
    expect(clientBundleProblems(bundle({ dossier: marker(name) }))).toEqual([
      `The ${name} is in client chunk dossier.js.`
    ]);
    // A chunk loaded on demand is on no page's list, and still downloaded.
    expect(clientBundleProblems(bundle({ unlisted: marker(name) }))).toEqual([
      `The ${name} is in client chunk unlisted.js.`
    ]);
  });

  it("refuses the Cutting Edge catalogue on a page that shows none", () => {
    const name = "Cutting Edge catalogue";
    expect(clientBundleProblems(bundle({ shared: marker(name) }))).toEqual([
      `The ${name}, in shared.js, is loaded by: /page.`
    ]);
  });

  it.each(["zod JSON Schema writer", "zod string formats"])(
    "refuses the %s on any page but the collection monitor's",
    (name) => {
      expect(clientBundleProblems(bundle({ dossier: marker(name) }))).toEqual([
        `The ${name}, in dossier.js, is loaded by: ${dossierPages.join(", ")}.`
      ]);
      const operatorBuild = bundle({ unlisted: marker(name) });
      expect(
        clientBundleProblems({
          ...operatorBuild,
          pages: new Map([
            ...operatorBuild.pages,
            ["/operations/collection-monitor/page", ["unlisted.js"]]
          ])
        })
      ).toEqual([]);
    }
  );

  it("refuses a dossier page whose scripts have grown past the limit", () => {
    // Hex of random bytes halves under gzip, so this is about the limit over.
    const grown = randomBytes(dossierScriptLimit * 1.1).toString("hex");
    const problems = clientBundleProblems(bundle({ dossier: grown }));
    expect(problems).toHaveLength(dossierPages.length);
    for (const [index, page] of dossierPages.entries()) {
      expect(problems[index]).toContain(`${page} loads `);
      expect(problems[index]).toContain(
        `over its limit of ${dossierScriptLimit} B`
      );
    }
    // Another page may load it: only a dossier is held to the limit.
    expect(clientBundleProblems(bundle({ unlisted: grown }))).toEqual([]);
  });

  // Break caught: a renamed JSON key would make a marker match nothing, and
  // the check would then pass on a bundle holding the whole catalogue.
  it("fails when a marker no longer identifies its module", () => {
    const problems = clientBundleProblems(bundle({}, { reference: [] }));
    expect(problems).toHaveLength(excludedModules.length);
    expect(problems[0]).toContain("cannot see that module");
  });

  it("fails when the build lists no scripts for a page it must check", () => {
    expect(clientBundleProblems(bundle({}, { pages: new Map() }))).toEqual([
      "The build lists no scripts for /page, so it cannot be checked.",
      "The build lists no scripts for /demo/page, so it cannot be checked.",
      `The build lists no scripts for ${dossierPage}, so it cannot be checked.`
    ]);
  });
});

it("measures each of a page's scripts compressed on its own", () => {
  const size = pageScriptSize(
    bundle({ shared: "a".repeat(1000), dossier: "b".repeat(1000) }),
    dossierPage
  );
  expect(size).toMatchObject({ files: 2, raw: 2000 });
  expect(size.gzip).toBeGreaterThan(0);
  expect(size.gzip).toBeLessThan(200);
});
