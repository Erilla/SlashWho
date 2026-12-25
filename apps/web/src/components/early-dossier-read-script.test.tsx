// @vitest-environment node

import { renderToString } from "react-dom/server";
import { expect, it } from "vitest";

import { earlyDossierReadScript } from "../lib/early-dossier-read";
import { EarlyDossierReadScript } from "./early-dossier-read-script";

const path = "/api/dossiers/eu/silvermoon/ryii";

it("serves the read as an async module, which no pending stylesheet blocks (#838)", () => {
  const html = renderToString(<EarlyDossierReadScript path={path} />);

  expect(html).toBe(
    `<script type="module" async="">${earlyDossierReadScript(path)}</script>`
  );
});
