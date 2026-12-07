import { getContainer } from "../../server/container";
import { webLogger } from "../../server/logger";
import {
  createReadinessReporter,
  type ReadinessOutcome
} from "../../server/readiness";

// One per process: the route is only bundled in the app layer.
const reportReadiness = createReadinessReporter(webLogger);

export async function GET(): Promise<Response> {
  const outcome = await getContainer()
    .then((container) => container.ready())
    .then(
      (ready): ReadinessOutcome => ({ ready }),
      // Still a 503, but one the logs can explain (#861), once per change
      // of state rather than on every probe (#865).
      (error: unknown): ReadinessOutcome => ({ ready: false, error })
    );
  reportReadiness(outcome);
  return Response.json(
    { status: outcome.ready ? "ready" : "not_ready" },
    {
      status: outcome.ready ? 200 : 503,
      headers: { "cache-control": "no-store" }
    }
  );
}
