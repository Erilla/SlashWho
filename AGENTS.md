## Agent skills

### Implementation workflow

Every piece of work gets its own worktree, branched from `origin/main`. See
`docs/agents/implementation-workflow.md`.

### Issue tracker

Issues and PRDs are tracked in GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage uses the five standard Matt Pocock skill labels. See `docs/agents/triage-labels.md`.

### Domain docs

Domain documentation uses the single-context layout. See `docs/agents/domain.md`.

### Issue pickup and PR management

`issue-pickup` takes an issue to a green, reviewed pull request; it never
enables auto-merge. `manager` reviews and merges pull requests. Run only one
manager at a time.

Both skills work in Claude Code and Codex. Each lives as identical copies in
`.claude/skills/` and `.agents/skills/`, including the manager's
`references/`. A unit test keeps the copies in step, so edit one and copy it
over the other.

In Claude Code the manager watches PRs with background monitors and messages
sessions directly. In Codex it uses whatever the runtime offers: a heartbeat
for checking PRs, collaboration subagents for reviews, and new threads for
sessions. Where those are missing, it checks PRs when prompted and does
reviews itself. In Codex it reaches sessions through PR comments and the user. Sessions reach a manager
the same way in either tool: by opening a PR (a draft PR for a plan) or
pushing to one.

## Working in this repository

- `pnpm` is reached through Corepack. Always run `corepack pnpm <script>`; a bare `pnpm` is not on `PATH`.
- Contribution and branch conventions are in [`docs/contributing.md`](docs/contributing.md).

## Review criteria

When reviewing a change, treat these as the standards for this repository:

- Successful refreshes are immutable, and PostgreSQL publishes a new snapshot only after its full membership is committed. A change that lets a partial snapshot become visible is a bug.
- The service never stores BattleTags, Discord handles, raw client IPs, plaintext API keys, guess strings, raw Raider.IO responses, or raw request URLs. Provider keys saved to an account, and a visitor's Warcraft Logs key while its evidence job is queued, are persisted only encrypted. Flag anything that would log or persist any of them otherwise.
- Evidence states are distinct: an available numeric `0` is a legitimate provider result, `unavailable` means the value could not safely be obtained, and `not_applicable` is reserved for established role inapplicability. None of them may be rendered as, or collapsed into, numeric zero.
- A partial parse result never removes verified kill evidence.
- Assembled dossier responses are always `Cache-Control: no-store`.
- Live Raider.IO or Warcraft Logs traffic never belongs in the pull-request gate; tests use sanitized recorded or local fixtures.
