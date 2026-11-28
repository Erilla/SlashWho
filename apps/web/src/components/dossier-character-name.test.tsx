// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";

import type { CharacterKey, DossierCharacter } from "@slashwho/contracts";

import {
  DossierCharacterName,
  DossierCharacterNameByName,
  DossierCharacterNames,
  DossierCharacterProvider
} from "./dossier-character-name";

const classes = [
  ["Death Knight", "death-knight"],
  ["Demon Hunter", "demon-hunter"],
  ["Druid", "druid"],
  ["Evoker", "evoker"],
  ["Hunter", "hunter"],
  ["Mage", "mage"],
  ["Monk", "monk"],
  ["Paladin", "paladin"],
  ["Priest", "priest"],
  ["Rogue", "rogue"],
  ["Shaman", "shaman"],
  ["Warlock", "warlock"],
  ["Warrior", "warrior"]
] as const;

const mage: DossierCharacter = {
  key: { region: "eu", realm: "silvermoon", name: "ryii" },
  displayName: "Ryii",
  className: "Mage",
  raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryii",
  source: "submitted"
};

const sameNamedPriest: DossierCharacter = {
  ...mage,
  key: { region: "us", realm: "stormrage", name: "ryii" },
  className: "Priest",
  raiderIoUrl: "https://raider.io/characters/us/stormrage/ryii"
};

afterEach(cleanup);

const formerAliases = [
  { region: "eu", realm: "neptulon", name: "erilla" },
  { region: "eu", realm: "draenor", name: "former" }
] as const;

it("puts the alias list on an icon beside the name, not on the name", () => {
  render(
    <DossierCharacterName
      character={{ ...mage, historicAliases: [...formerAliases] }}
      showGuild
    />
  );
  const icon = screen.getByRole("button", { name: "Also known as" });
  const tooltip = screen.getByRole("tooltip");
  expect(icon).toHaveAttribute("aria-describedby", tooltip.id);
  expect(tooltip).toHaveTextContent(
    "Also known as: Erilla-Neptulon, Former-Draenor"
  );
  // The icon follows the name in the document, so it reads as beside it.
  const name = screen.getByRole("link", { name: "Ryii" });
  expect(
    name.compareDocumentPosition(icon) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
});

it("leaves the name a plain link with no tooltip attached", () => {
  render(
    <DossierCharacterName
      character={{ ...mage, historicAliases: [...formerAliases] }}
      showGuild
    />
  );
  const name = screen.getByRole("link", { name: "Ryii" });
  expect(name).not.toHaveAttribute("aria-describedby");
  expect(name).not.toHaveAttribute("tabindex");
  expect(name).toHaveAttribute("href", "/dossiers/eu/silvermoon/ryii");
  expect(name.parentElement).not.toHaveClass("dossier-character-alias-anchor");
});

it("keeps the current character's name out of the tab order", () => {
  render(
    <DossierCharacterProvider characters={[mage]} current={mage.key}>
      <DossierCharacterName
        character={{ ...mage, historicAliases: [...formerAliases] }}
        showGuild
      />
    </DossierCharacterProvider>
  );
  const name = screen.getByText("Ryii");
  expect(name).not.toHaveAttribute("tabindex");
  expect(name).not.toHaveAttribute("aria-describedby");
  expect(screen.getByRole("button", { name: "Also known as" })).toBeVisible();
});

it("names Warcraft Logs-verified aliases alongside declared ones, once each", () => {
  render(
    <DossierCharacterName
      character={{
        ...mage,
        historicAliases: [{ region: "eu", realm: "neptulon", name: "erilla" }],
        warcraftLogsAliases: [
          { region: "eu", realm: "Neptulon", name: "Erilla" },
          { region: "eu", realm: "silvermoon", name: "ryun" }
        ]
      }}
      showGuild
    />
  );
  expect(screen.getByRole("tooltip")).toHaveTextContent(
    "Also known as: Erilla-Neptulon, Ryun-Silvermoon"
  );
});

it("shows no icon when no aliases exist", () => {
  render(<DossierCharacterName character={mage} showGuild />);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  expect(screen.getByText("Ryii")).not.toHaveAttribute("tabindex");
});

it("shows no icon for inline mentions, which do not ask for the guild", () => {
  render(
    <DossierCharacterName
      character={{ ...mage, historicAliases: [...formerAliases] }}
    />
  );
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("opens the tooltip on a tap and closes it on Escape or a tap elsewhere", async () => {
  const user = userEvent.setup();
  render(
    <DossierCharacterName
      character={{ ...mage, historicAliases: [...formerAliases] }}
      showGuild
    />
  );
  const icon = screen.getByRole("button", { name: "Also known as" });
  expect(icon).toHaveAttribute("aria-expanded", "false");

  fireEvent.click(icon);
  expect(icon).toHaveAttribute("aria-expanded", "true");

  await user.keyboard("{Escape}");
  expect(icon).toHaveAttribute("aria-expanded", "false");

  fireEvent.click(icon);
  await user.pointer({ keys: "[TouchA]", target: document.body });
  expect(icon).toHaveAttribute("aria-expanded", "false");
});

it("opens on a mouse hover and closes on Escape while still hovered", async () => {
  const user = userEvent.setup();
  render(
    <DossierCharacterName
      character={{ ...mage, historicAliases: [...formerAliases] }}
      showGuild
    />
  );
  const icon = screen.getByRole("button", { name: "Also known as" });
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip).toHaveAttribute("data-open", "false");
  await user.hover(icon);
  expect(tooltip).toHaveAttribute("data-open", "true");
  await user.keyboard("{Escape}");
  expect(tooltip).toHaveAttribute("data-open", "false");
});

it("says which name a parse was logged under, only when one is given", () => {
  const former = { region: "eu", realm: "neptulon", name: "erilla" } as const;
  const { rerender } = render(
    <DossierCharacterProvider characters={[mage]}>
      <DossierCharacterNameByName loggedAs={former} name="Ryii" />
    </DossierCharacterProvider>
  );
  expect(
    screen.getByRole("button", { name: "Logged under a former name" })
  ).toBeInTheDocument();
  expect(screen.getByRole("tooltip")).toHaveTextContent(
    "Logged as Erilla-Neptulon"
  );

  rerender(
    <DossierCharacterProvider characters={[mage]}>
      <DossierCharacterNameByName name="Ryii" />
    </DossierCharacterProvider>
  );
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

function dossierCharacter(
  className: DossierCharacter["className"],
  name = "Ryii"
): DossierCharacter {
  return {
    ...mage,
    key: { ...mage.key, name: name.toLowerCase() },
    displayName: name,
    className
  };
}

it.each(classes)(
  "renders %s with the shared %s modifier",
  (className, modifier) => {
    const character = dossierCharacter(className);

    render(<DossierCharacterName character={character} />);

    expect(screen.getByText("Ryii")).toHaveClass(
      `dossier-character-name--${modifier}`
    );
  }
);

it("resolves same-named characters by their complete canonical key", () => {
  render(
    <DossierCharacterProvider characters={[mage, sameNamedPriest]}>
      <DossierCharacterName character={sameNamedPriest.key} />
    </DossierCharacterProvider>
  );

  expect(screen.getByText("Ryii")).toHaveClass(
    "dossier-character-name--priest"
  );
});

it.each([null, "Unknown class"])(
  "uses a neutral name for a %s class",
  (className) => {
    render(<DossierCharacterName character={dossierCharacter(className)} />);

    const name = screen.getByText("Ryii");
    expect(name).toHaveClass("dossier-character-name");
    expect(name.className).toBe("dossier-character-name");
  }
);

it("uses a neutral visible fallback for an unresolved key", () => {
  const unresolved: CharacterKey = {
    region: "eu",
    realm: "argent-dawn",
    name: "missing"
  };

  render(
    <DossierCharacterProvider characters={[mage]}>
      <DossierCharacterName character={unresolved} />
    </DossierCharacterProvider>
  );

  const name = screen.getByText("Missing");
  expect(name).toHaveClass("dossier-character-name");
  expect(name.className).toBe("dossier-character-name");
});

it("renders keyed character lists as individually styled names", () => {
  render(
    <DossierCharacterProvider characters={[mage, sameNamedPriest]}>
      <DossierCharacterNames characters={[mage.key, sameNamedPriest.key]} />
    </DossierCharacterProvider>
  );

  const names = screen.getAllByText("Ryii");
  expect(names[0]).toHaveClass("dossier-character-name--mage");
  expect(names[1]).toHaveClass("dossier-character-name--priest");
});

// Outside a raid section, names carry no raid context, and their profile links
// must stay byte-for-byte the bare profiles (#925).
it("keeps bare profile links when no raid context is given", () => {
  render(
    <DossierCharacterProvider characters={[mage]}>
      <DossierCharacterNames characters={[mage.key]} />
    </DossierCharacterProvider>
  );

  expect(
    screen.getByRole("link", {
      name: "View Ryii on Warcraft Logs (opens in a new tab)"
    })
  ).toHaveAttribute(
    "href",
    "https://www.warcraftlogs.com/character/eu/silvermoon/ryii"
  );
  expect(
    screen.getByRole("link", {
      name: "View Ryii on Raider.IO (opens in a new tab)"
    })
  ).toHaveAttribute("href", "https://raider.io/characters/eu/silvermoon/ryii");
});

const guilded: DossierCharacter = {
  ...mage,
  guild: { name: "Rancour", region: "eu", realm: "draenor" }
};

it("shows a character's guild only where the caller asks for it", () => {
  render(<DossierCharacterName character={guilded} showGuild />);

  expect(screen.getByText("<Rancour>")).toBeInTheDocument();
});

it("omits the guild by default, so inline names stay unchanged", () => {
  // The same component renders names inside parse, kill and wipe rows, where a
  // guild on every mention would bury the evidence it sits next to.
  render(<DossierCharacterName character={guilded} />);

  expect(screen.queryByText("<Rancour>")).not.toBeInTheDocument();
});

it("renders nothing extra for a guildless character", () => {
  render(<DossierCharacterName character={mage} showGuild />);

  expect(screen.getByText("Ryii")).toBeInTheDocument();
  expect(screen.queryByText(/</)).not.toBeInTheDocument();
});

it("links a character's name to its dossier", () => {
  render(<DossierCharacterName character={mage} />);

  expect(screen.getByRole("link", { name: "Ryii" })).toHaveAttribute(
    "href",
    "/dossiers/eu/silvermoon/ryii"
  );
});

it("links a bare key to its dossier even when the dossier has not resolved it", () => {
  render(
    <DossierCharacterProvider characters={[mage]}>
      <DossierCharacterName
        character={{ region: "eu", realm: "argent-dawn", name: "missing" }}
      />
    </DossierCharacterProvider>
  );

  expect(screen.getByRole("link", { name: "Missing" })).toHaveAttribute(
    "href",
    "/dossiers/eu/argent-dawn/missing"
  );
});

it("does not link the dossier's own character back to the page it is on", () => {
  render(
    <DossierCharacterProvider
      characters={[mage, sameNamedPriest]}
      current={mage.key}
    >
      <DossierCharacterName character={mage} showGuild />
      <DossierCharacterNames characters={[mage.key, sameNamedPriest.key]} />
    </DossierCharacterProvider>
  );

  const links = screen.getAllByRole("link", { name: "Ryii" });
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAttribute("href", "/dossiers/us/stormrage/ryii");
  expect(screen.getAllByText("Ryii")).toHaveLength(3);
});

it("matches the current character case-insensitively", () => {
  render(
    <DossierCharacterProvider
      characters={[mage]}
      current={{ region: "eu", realm: "Silvermoon", name: "Ryii" }}
    >
      <DossierCharacterName character={mage} />
    </DossierCharacterProvider>
  );

  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});

it("links a parse's character name only when it resolves to one character", () => {
  render(
    <DossierCharacterProvider characters={[mage, sameNamedPriest]}>
      <DossierCharacterNameByName name="Ryii" />
    </DossierCharacterProvider>
  );

  // Two characters share the name and a parse carries no realm, so there is
  // no single dossier to link to.
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
  expect(screen.getByText("Ryii")).toBeInTheDocument();
});

it("links a parse's character name that resolves to a single character", () => {
  render(
    <DossierCharacterProvider characters={[mage]}>
      <DossierCharacterNameByName name="ryii" />
    </DossierCharacterProvider>
  );

  expect(screen.getByRole("link", { name: "Ryii" })).toHaveAttribute(
    "href",
    "/dossiers/eu/silvermoon/ryii"
  );
});
