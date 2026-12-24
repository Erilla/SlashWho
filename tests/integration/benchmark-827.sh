set -euo pipefail
run() { node --expose-gc --max-semi-space-size=512 --max-old-space-size=4096 --import tsx tests/integration/benchmark-827.mts; }
git fetch --depth 1 https://github.com/Erilla/SlashWho.git main
git worktree add /tmp/before FETCH_HEAD
cp tests/integration/benchmark-827.mts /tmp/before/tests/integration/
(cd /tmp/before && pnpm install --frozen-lockfile >/dev/null)
for round in 1 2; do
  echo "BEFORE $round"; (cd /tmp/before && run)
  echo "AFTER $round"; run
done
