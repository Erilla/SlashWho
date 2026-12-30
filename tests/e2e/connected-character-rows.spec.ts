import type { ApplicantDossier } from "@slashwho/contracts";
import { expect, test, type Page } from "playwright/test";

/**
 * How a connected character's row shares its width between the name and the
 * icons, badges and menu beside it, against a dossier served by the test.
 */
type Character = ApplicantDossier["characters"][number];

const guild = {
  name: "Echoes of Eternity",
  region: "eu",
  realm: "silvermoon"
} as const;

function character(name: string, extra: Partial<Character> = {}): Character {
  return {
    key: { region: "eu", realm: "silvermoon", name: name.toLowerCase() },
    displayName: name,
    className: "Mage",
    source: "raiderio_declared",
    raiderIoUrl: `https://raider.io/characters/eu/silvermoon/${name.toLowerCase()}`,
    evidenceState: "complete",
    researchState: "complete",
    ...extra
  };
}

const formerName = { region: "eu", realm: "silvermoon", name: "oldname" };

/** Twelve letters is the longest name the game allows. */
const ordinary: Character[] = [
  character("Rowanthistle"),
  character("Thornmantled", { guild }),
  character("Galewhisperd", { source: "fingerprint_derived", guild }),
  character("Mossybramble", { evidenceState: "scanning" }),
  character("Duskwanderer", { evidenceState: "waiting", guild }),
  character("Emberhollows", {
    source: "manually_added",
    hasManualConnection: true,
    excluded: true
  }),
  character("Frostmeadows", {
    guild,
    excluded: true,
    evidenceState: "scanning",
    historicAliases: [formerName] as Character["historicAliases"]
  })
];
/** A guild no row can show whole, whatever font the machine measures it in. */
const guildHeavy = character("Fern", {
  guild: { ...guild, name: "Echoes of Eternity ".repeat(8).trim() }
});
const endless = character("Q".repeat(80), {
  guild,
  historicAliases: [formerName] as Character["historicAliases"]
});

async function openDossier(page: Page) {
  const root = character("Rowroot", { source: "submitted" });
  const dossier: ApplicantDossier = {
    root: root.key,
    publishedVersion: "g.test",
    research: { state: "complete", message: "Research is complete." },
    characters: [root, guildHeavy, ...ordinary, endless],
    raids: [],
    cuttingEdges: [],
    limitations: []
  };
  await page.route("**/api/dossiers**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/dossiers/eu/silvermoon/rowroot") {
      await route.fulfill({ json: dossier });
    } else await route.fulfill({ status: 404, json: {} });
  });
  await page.goto("/dossiers/eu/silvermoon/rowroot");
  await expect(page.locator(".dossier-character-row")).toHaveCount(
    dossier.characters.length
  );
}

function rowLayouts(page: Page) {
  return page.locator(".dossier-character-row").evaluateAll((rows) =>
    rows.map((row) => {
      const name = row.querySelector(".dossier-character-name")!;
      const text = document.createRange();
      text.selectNodeContents(name);
      const rowBounds = row.getBoundingClientRect();
      const lead = row
        .querySelector(".dossier-character-lead")!
        .getBoundingClientRect();
      const actions = row.querySelector(".dossier-character-actions")!;
      const actionsBounds = actions.getBoundingClientRect();
      return {
        name: name.textContent,
        nameLines: new Set(
          [...text.getClientRects()].map((rect) => Math.round(rect.top))
        ).size,
        overflow: row.scrollWidth - row.clientWidth,
        // Nothing beside or below the name may be hidden or leave the row.
        actionsInside: [...actions.children].every((child) => {
          const bounds = child.getBoundingClientRect();
          return (
            bounds.width > 0 &&
            bounds.left >= rowBounds.left - 1 &&
            bounds.right <= rowBounds.right + 1
          );
        }),
        besideName:
          actionsBounds.left >= lead.right && actionsBounds.top < lead.bottom
      };
    })
  );
}

for (const width of [320, 360, 390]) {
  test(`keeps a 12-letter name on one line beside icons and badges at ${width}px`, async ({
    page
  }) => {
    // Break caught: the icons, badges and menu kept their width on a phone, so
    // the name was squeezed until it broke mid-word across three lines.
    await page.setViewportSize({ width, height: 844 });
    await openDossier(page);

    const layouts = await rowLayouts(page);
    for (const { displayName } of ordinary) {
      expect(layouts.find((row) => row.name === displayName)).toMatchObject({
        nameLines: 1
      });
    }
    // Even a name wider than the whole row breaks rather than widening it.
    for (const row of layouts) {
      expect(row).toMatchObject({ overflow: 0, actionsInside: true });
    }
    expect(layouts.at(-1)!.nameLines).toBeGreaterThan(1);
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      )
    ).toBeLessThanOrEqual(0);
  });
}

test("truncates the guild before moving the actions below the name", async ({
  page
}) => {
  await page.setViewportSize({ width: 768, height: 844 });
  await openDossier(page);

  const row = page
    .locator(".dossier-character-row")
    .filter({ hasText: guildHeavy.displayName });
  expect(
    await row
      .locator(".dossier-character-guild")
      .evaluate((element) => element.scrollWidth > element.clientWidth)
  ).toBe(true);
  expect(
    (await rowLayouts(page)).find(({ name }) => name === guildHeavy.displayName)
  ).toMatchObject({ nameLines: 1, besideName: true });
});
