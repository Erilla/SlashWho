/**
 * Where a discovery job stands in the queue (#1036). Someone is waiting on a
 * new search's first cycle, and a continuation only adds to a page already
 * shown, so a search goes first. pg-boss takes the highest priority, then the
 * oldest job.
 */
const discoveryPriorities = {
  search: 10,
  continuation: 0
} as const;

/** The priority of every discovery job that is not a continuation. */
export const SEARCH_PRIORITY = discoveryPriorities.search;

export function discoveryJobPriority(job: {
  continuation?: true | undefined;
}): number {
  return job.continuation === true
    ? discoveryPriorities.continuation
    : SEARCH_PRIORITY;
}

/**
 * How long a waiting continuation lets later searches go before it. Without a
 * limit, searches that keep arriving would hold a sweep chain back for good.
 * After this it takes its turn by age, so only searches queued within this
 * time of it can ever pass it.
 *
 * Long enough that a burst of searches is through first: at about 5 s each on
 * two slots, some 45 of them. Well inside the hour an admitted cycle's request
 * reservation lasts, which runs while its job waits.
 */
export const CONTINUATION_MAX_YIELD_MS = 120_000;
