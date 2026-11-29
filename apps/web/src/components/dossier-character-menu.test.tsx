// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { DossierCharacterMenu } from "./dossier-character-menu";

const root = { region: "eu", realm: "silvermoon", name: "ryii" } as const;
const character = {
  key: { region: "eu", realm: "draenor", name: "ryalts" },
  displayName: "Ryalts",
  className: "Priest",
  raiderIoUrl: "https://raider.io/characters/eu/draenor/ryalts",
  source: "manually_added"
} as const;

const connectionsPath = "/api/dossiers/eu/silvermoon/ryii/connected-characters";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubFetch(
  response: { ok?: boolean; status?: number; body?: unknown } = {}
) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: response.ok ?? true,
    status: response.status ?? 200,
    headers: new Headers(),
    json: async () => response.body ?? { kind: "ready" }
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function openMenu() {
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: "Actions for Ryalts" });
  await user.click(trigger);
  return { trigger, user };
}

it("links a historic name and realm from a discovered character's keyboard menu", async () => {
  const fetchMock = stubFetch();
  const onChanged = vi.fn();
  render(
    <DossierCharacterMenu
      character={{ ...character, source: "fingerprint_derived" }}
      root={root}
      onChanged={onChanged}
    />
  );
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: "Actions for Ryalts" });
  trigger.focus();
  await user.keyboard("{Enter}");
  const action = screen.getByRole("menuitem", {
    name: "Link historic alias…"
  });
  await user.keyboard("{ArrowDown}");
  expect(action).toHaveFocus();
  await user.keyboard("{Enter}");
  const dialog = screen.getByRole("dialog", {
    name: "Link historic alias to Ryalts"
  });
  expect(dialog).toBeVisible();
  expect(
    screen.queryByRole("textbox", { name: /url/i })
  ).not.toBeInTheDocument();
  await user.type(
    screen.getByRole("textbox", { name: "Character name" }),
    "Erilla"
  );
  await user.type(screen.getByRole("textbox", { name: "Realm" }), "Neptulon");
  await user.click(screen.getByRole("button", { name: "Link historic alias" }));
  await waitFor(() =>
    expect(onChanged).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "alias_added" })
    )
  );
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/dossiers/eu/silvermoon/ryii/historic-aliases",
    expect.objectContaining({
      body: JSON.stringify({
        character: character.key,
        name: "Erilla",
        realm: "Neptulon"
      })
    })
  );
});

it("focuses the historic alias action on the opened character's menu", async () => {
  render(<DossierCharacterMenu character={character} root={character.key} />);
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: "Actions for Ryalts" });
  trigger.focus();
  await user.keyboard("{Enter}");
  expect(
    screen.queryByRole("menuitem", { name: "Exclude" })
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("menuitem", { name: "Link historic alias…" })
  ).toHaveFocus();
});

it("offers Exclude for a discovered character", async () => {
  const fetchMock = stubFetch();
  render(
    <DossierCharacterMenu
      character={{ ...character, source: "fingerprint_derived" }}
      root={root}
    />
  );
  const { user } = await openMenu();
  await user.click(screen.getByRole("menuitem", { name: "Exclude" }));
  expect(fetchMock).toHaveBeenCalledWith(
    connectionsPath,
    expect.objectContaining({ method: "PATCH" })
  );
});

it("keeps the menu closed until its trigger is used", () => {
  render(<DossierCharacterMenu character={character} root={root} />);

  const trigger = screen.getByRole("button", { name: "Actions for Ryalts" });
  expect(trigger).toHaveAttribute("aria-haspopup", "menu");
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
});

it("excludes the character from the evidence", async () => {
  const fetchMock = stubFetch();
  const onChanged = vi.fn();
  render(
    <DossierCharacterMenu
      character={character}
      onChanged={onChanged}
      root={root}
    />
  );

  const { user } = await openMenu();
  await user.click(screen.getByRole("menuitem", { name: "Exclude" }));

  expect(fetchMock).toHaveBeenCalledWith(connectionsPath, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      characterUrl: "https://raider.io/characters/eu/draenor/ryalts",
      excluded: true
    })
  });
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
});

it("offers the reverse action for a character already excluded", async () => {
  const fetchMock = stubFetch();
  render(
    <DossierCharacterMenu
      character={{ ...character, excluded: true }}
      root={root}
    />
  );

  const { user } = await openMenu();
  expect(
    screen.queryByRole("menuitem", { name: "Exclude" })
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("menuitem", { name: "Include" }));

  expect(fetchMock).toHaveBeenCalledWith(
    connectionsPath,
    expect.objectContaining({
      body: JSON.stringify({
        characterUrl: "https://raider.io/characters/eu/draenor/ryalts",
        excluded: false
      })
    })
  );
});

it("still offers Remove for a link from an application", async () => {
  stubFetch();
  render(
    <DossierCharacterMenu
      character={{ ...character, origin: "application" }}
      root={root}
    />
  );

  await openMenu();
  expect(screen.getByRole("menuitem", { name: "Remove…" })).toBeVisible();
});

it("confirms a removal by naming the exact character", async () => {
  stubFetch();
  render(<DossierCharacterMenu character={character} root={root} />);

  const { user } = await openMenu();
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));

  const dialog = screen.getByRole("dialog", {
    name: "Remove the manual connection to Ryalts"
  });
  expect(dialog).toBeVisible();
  expect(dialog).toHaveTextContent("Ryalts");
  expect(dialog).toHaveTextContent("EU · draenor");
});

it("unlinks the character once the removal is confirmed", async () => {
  const fetchMock = stubFetch();
  const onChanged = vi.fn();
  render(
    <DossierCharacterMenu
      character={character}
      onChanged={onChanged}
      root={root}
    />
  );

  const { user } = await openMenu();
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Remove character" }));

  expect(fetchMock).toHaveBeenCalledWith(connectionsPath, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      characterUrl: "https://raider.io/characters/eu/draenor/ryalts"
    })
  });
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
});

it("changes nothing when the removal is cancelled", async () => {
  const fetchMock = stubFetch();
  const onChanged = vi.fn();
  render(
    <DossierCharacterMenu
      character={character}
      onChanged={onChanged}
      root={root}
    />
  );

  const { trigger, user } = await openMenu();
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));

  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onChanged).not.toHaveBeenCalled();
  expect(trigger).toHaveFocus();
});

it("reports a link another reviewer has already removed", async () => {
  // Two reviewers can hold the same dossier, so a stale row must say what
  // happened instead of reporting a change it did not make.
  stubFetch({
    ok: false,
    status: 404,
    body: {
      error: {
        code: "connection_not_found",
        message: "The character is no longer linked to this dossier."
      }
    }
  });
  const onChanged = vi.fn();
  render(
    <DossierCharacterMenu
      character={character}
      onChanged={onChanged}
      root={root}
    />
  );

  const { user } = await openMenu();
  await user.click(screen.getByRole("menuitem", { name: "Exclude" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The character is no longer linked to this dossier."
  );
  expect(onChanged).not.toHaveBeenCalled();
});

it("reports an unreachable request without claiming the change was made", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const onChanged = vi.fn();
  render(
    <DossierCharacterMenu
      character={character}
      onChanged={onChanged}
      root={root}
    />
  );

  const { user } = await openMenu();
  await user.click(screen.getByRole("menuitem", { name: "Exclude" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The character could not be updated. Please check your connection."
  );
  expect(onChanged).not.toHaveBeenCalled();
});

it("closes the menu on Escape and returns focus to its trigger", async () => {
  render(<DossierCharacterMenu character={character} root={root} />);

  const { trigger, user } = await openMenu();
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  await user.keyboard("{Escape}");

  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
});

it("hides Remove on the opened character even with a manual connection", async () => {
  render(
    <DossierCharacterMenu
      character={{ ...character, hasManualConnection: true }}
      root={character.key}
    />
  );
  await openMenu();
  expect(
    screen.queryByRole("menuitem", { name: "Remove…" })
  ).not.toBeInTheDocument();
});

it("does not infer a manual connection from source when the group explicitly denies one", async () => {
  render(
    <DossierCharacterMenu
      character={{ ...character, hasManualConnection: false }}
      root={root}
    />
  );
  await openMenu();
  expect(
    screen.queryByRole("menuitem", { name: "Remove…" })
  ).not.toBeInTheDocument();
});

it("separates a character as not the same person once confirmed (#903)", async () => {
  const fetchMock = stubFetch();
  const onChanged = vi.fn();
  render(
    <DossierCharacterMenu
      character={{ ...character, source: "fingerprint_derived" }}
      onChanged={onChanged}
      root={root}
    />
  );

  const { user } = await openMenu();
  await user.click(
    screen.getByRole("menuitem", { name: "Not the same person…" })
  );
  const dialog = screen.getByRole("dialog", {
    name: "Ryalts is not the same person"
  });
  expect(dialog).toHaveTextContent("Characters linked only through Ryalts");
  await user.click(screen.getByRole("button", { name: "Not the same person" }));

  expect(fetchMock).toHaveBeenCalledWith(`${connectionsPath}/rejections`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      characterUrl: "https://raider.io/characters/eu/draenor/ryalts"
    })
  });
  await waitFor(() =>
    expect(onChanged).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "rejected" })
    )
  );
});

it("never offers Not the same person on the page's own character", async () => {
  render(<DossierCharacterMenu character={character} root={character.key} />);
  await openMenu();
  expect(
    screen.queryByRole("menuitem", { name: "Not the same person…" })
  ).not.toBeInTheDocument();
});
