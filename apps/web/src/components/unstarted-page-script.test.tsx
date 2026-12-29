// @vitest-environment node

import { renderToString } from "react-dom/server";
import { expect, it } from "vitest";

import { UnstartedPageScript } from "./unstarted-page-script";

it("is served as an async module, which no pending stylesheet blocks", () => {
  expect(renderToString(<UnstartedPageScript />)).toMatch(
    /^<script type="module" async="">\(function/
  );
});
