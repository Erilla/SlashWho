"use client";

import type { CharacterKey } from "@slashwho/contracts";
import { Component, useEffect, useState, type ReactNode } from "react";

import { dossierApiPath, dossierFetch } from "../../../../../lib/dossier-api";
import {
  reportDossierRead,
  reportServerRead
} from "../../../../../lib/dossier-load-view";
import { dossierReadHeaders } from "../../../../../lib/dossier-read-trigger";
import { leaveEarlyDossierRead } from "../../../../../lib/early-dossier-read";
import {
  onPageStall,
  pageStartedSlot,
  topStallMs
} from "../../../../../lib/page-stall";
import {
  topShownSlot,
  type DossierTop,
  type ServerRead
} from "../../../../../lib/server-read";
import { DossierPageClient } from "./dossier-page-client";

/**
 * Whether this document's server read has been given to a page. The router can
 * bring the same render back on a later visit, which must read afresh.
 */
let taken = false;

/**
 * The path whose server read has been left for the page. React can drop a
 * render it has not finished and begin again, and each start would otherwise
 * watch for a stall, and read the dossier, on its own.
 */
let leftFor: string | null = null;

/**
 * How long the page may stand still behind the top before the browser reads
 * for itself. The raids' data leaves the server with the top, so it is shorter
 * than `topStallMs`, the wait ahead of the top.
 */
const restStallMs = 3_000;

/** For tests: a new document. */
export function resetServerRead(): void {
  taken = false;
  leftFor = null;
}

/**
 * The server's answer as the response the page expects from its first read. If
 * the connection dropped before all of it arrived, the browser asks instead.
 */
async function serverResponse(
  path: string,
  read: Promise<ServerRead>
): Promise<Response> {
  let answer: ServerRead;
  let stop = () => {};
  try {
    answer = await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        stop = onPageStall(restStallMs, () => reject(new Error("stalled")));
      })
    ]);
  } catch {
    reportDossierRead("dossier").failed("network");
    return dossierFetch(path, {
      cache: "no-store",
      headers: dossierReadHeaders("first")
    });
  } finally {
    stop();
  }
  const { status, body, retryAfter } = answer;
  return new Response(body, {
    status,
    headers: retryAfter ? { "retry-after": retryAfter } : {}
  });
}

/**
 * Notes when the top came on show, which is before the page's own code runs.
 * React streams it in hidden, so its heading has no size until then.
 */
const topShownScript = `new ResizeObserver(function(e,o){o.disconnect();window.${topShownSlot}=performance.now()}).observe(document.getElementById("dossier-characters-heading"))`;

/**
 * The dossier page around a read the server has made (#1068). The read is left
 * where the page looks for its first one, so everything after that, such as
 * starting research or showing an error, is the page's usual path.
 */
export function ServerReadDossier({
  identity,
  read,
  top
}: Readonly<{
  identity: CharacterKey;
  read: Promise<ServerRead>;
  /** What to show until `read` arrives; null when there is nothing yet. */
  top: DossierTop | null;
}>) {
  const [first] = useState(() => {
    if (taken) return false;
    if (typeof window !== "undefined") {
      const path = dossierApiPath(identity);
      if (leftFor !== path) {
        leftFor = path;
        leaveEarlyDossierRead(path, serverResponse(path, read));
      }
    }
    return true;
  });
  useEffect(() => {
    if (!taken) reportServerRead();
    taken = true;
  }, []);
  return (
    <>
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
        top={first ? top : null}
      />
      {top ? (
        <script
          type={typeof window === "undefined" ? "module" : "text/plain"}
          async
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: topShownScript }}
        />
      ) : null}
    </>
  );
}

/**
 * Shows the page that reads for itself if the server's part of it never
 * arrived, as when the connection drops during the read.
 */
export class ServerReadBoundary extends Component<
  Readonly<{ identity: CharacterKey; children: ReactNode }>,
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  stop = () => {};
  override componentDidMount() {
    // From here on this watches, rather than `UnstartedPageScript`.
    (window as unknown as Record<string, unknown>)[pageStartedSlot] = true;
    this.stop = onPageStall(topStallMs, () => {
      if (!taken) this.setState({ failed: true });
    });
  }
  override componentWillUnmount() {
    this.stop();
  }
  override render() {
    return this.state.failed ? (
      <DossierPageClient
        identity={this.props.identity}
        initialDossier={null}
        jobId={null}
      />
    ) : (
      this.props.children
    );
  }
}
