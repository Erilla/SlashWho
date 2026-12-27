# Database query statistics

Which database statements take the time, which write temporary files and which
wait on locks (#896). Two parts work together:

- **`pg_stat_statements`** counts every statement: calls, time, rows, blocks
  read, temporary blocks. Migration 0096 creates the extension, so its view can
  be read.
- **The PostgreSQL log** gets a line for each slow statement, each large
  temporary file and each long lock wait, once the settings below are applied.

The settings are applied by hand, per environment. No migration or deployment
changes them. They live in the database's data directory
(`postgresql.auto.conf`), so they survive a restart, but a database restored
into a new service starts without them.

Everything here was checked against the PostgreSQL 18 documentation and, where
it says so, against a running PostgreSQL 18.
`tests/integration/query-statistics.test.ts` runs the SQL blocks marked
"tested" exactly as they are written here.

## Apply

Connect as the superuser, to the database the services use. First run
[the check](#check-that-it-took-effect) and keep its answer, so that an undo can
go back to it. Run each statement
**on its own**: `ALTER SYSTEM` is refused inside a transaction, and several
statements in one `psql -c` are one transaction. All of them take effect at the
reload, without a restart.

<!-- tested: apply -->

```sql
-- Privacy first: nothing below may be set without these four.
ALTER SYSTEM SET log_parameter_max_length = 0;
ALTER SYSTEM SET log_parameter_max_length_on_error = 0;
ALTER SYSTEM SET log_error_verbosity = 'terse';
ALTER SYSTEM SET pg_stat_statements.track_utility = off;
-- Then what is recorded.
ALTER SYSTEM SET log_min_duration_statement = '250ms';
ALTER SYSTEM SET log_temp_files = '8MB';
ALTER SYSTEM SET log_lock_waits = on;
ALTER SYSTEM SET log_autovacuum_min_duration = '10s';
ALTER SYSTEM SET track_io_timing = on;
SELECT pg_reload_conf();
```

Then clear the counters once. The server has been counting since it started
with the library loaded, whether or not the extension existed, so what it holds
was collected with `track_utility` on:

<!-- tested: reset -->

```sql
SELECT pg_stat_statements_reset();
```

## Check that it took effect

In a **new** connection, a second or so after the reload:

<!-- tested: check -->

```sql
SELECT name, current_setting(name) AS value, source, pending_restart
  FROM pg_settings
 WHERE name IN (
   'log_parameter_max_length', 'log_parameter_max_length_on_error',
   'log_error_verbosity', 'pg_stat_statements.track_utility',
   'log_min_duration_statement', 'log_temp_files', 'log_lock_waits',
   'log_autovacuum_min_duration', 'track_io_timing'
 )
 ORDER BY name;
```

| Setting                             | Value   |
| ----------------------------------- | ------- |
| `log_autovacuum_min_duration`       | `10s`   |
| `log_error_verbosity`               | `terse` |
| `log_lock_waits`                    | `on`    |
| `log_min_duration_statement`        | `250ms` |
| `log_parameter_max_length`          | `0`     |
| `log_parameter_max_length_on_error` | `0`     |
| `log_temp_files`                    | `8MB`   |
| `pg_stat_statements.track_utility`  | `off`   |
| `track_io_timing`                   | `on`    |

`source` must be `configuration file` on every row. `command line`, `database`
or `user` means something else sets the value and wins over `ALTER SYSTEM`. If a
privacy row is wrong, undo the logging settings until it is right.

Two more things must hold, because either could log what this page keeps out:

```sql
-- Must be 'none', 'off' and 'none': pgaudit writes statement text and values itself.
SELECT name, setting FROM pg_settings
 WHERE name IN ('pgaudit.log', 'pgaudit.log_parameter', 'log_statement');
-- Must return no row that sets a log_*, pgaudit.* or pg_stat_statements.* value.
SELECT d.datname, r.rolname, s.setconfig
  FROM pg_db_role_setting s
  LEFT JOIN pg_database d ON d.oid = s.setdatabase
  LEFT JOIN pg_roles r ON r.oid = s.setrole;
```

To see a line arrive, run `SELECT pg_sleep(0.3);` and look for
`duration: 30… ms  statement: SELECT pg_sleep(0.3);` in the PostgreSQL
service's log.

## Undo

Each `RESET` removes one setting from `postgresql.auto.conf` and can be used on
its own, followed by the reload. That returns the setting to PostgreSQL's
default, unless the service's own configuration sets it. If the check run
before applying showed a value that is not the default, set that value again
instead. Undo the recording settings before the privacy ones:

<!-- tested: undo -->

```sql
ALTER SYSTEM RESET track_io_timing;
ALTER SYSTEM RESET log_autovacuum_min_duration;
ALTER SYSTEM RESET log_lock_waits;
ALTER SYSTEM RESET log_temp_files;
ALTER SYSTEM RESET log_min_duration_statement;
ALTER SYSTEM RESET pg_stat_statements.track_utility;
ALTER SYSTEM RESET log_error_verbosity;
ALTER SYSTEM RESET log_parameter_max_length_on_error;
ALTER SYSTEM RESET log_parameter_max_length;
SELECT pg_reload_conf();
```

`log_parameter_max_length_on_error` is 0 by default, and the two other log
privacy settings reduce what errors already log today, so there is rarely a
reason to undo those three. The extension can stay: without the view being read
it costs nothing more. `DROP EXTENSION pg_stat_statements` removes the view but
does not stop the counting, and a later migration run will not create it again.

## Which statements take the time

<!-- tested: top -->

```sql
SELECT queryid,
       calls,
       round(total_exec_time) AS total_ms,
       round((100 * total_exec_time / sum(total_exec_time) OVER ())::numeric, 1)
         AS percent,
       round(mean_exec_time::numeric, 1) AS mean_ms,
       round(max_exec_time) AS max_ms,
       rows,
       round(shared_blk_read_time) AS read_ms,
       pg_size_pretty(temp_blks_written * 8192) AS temp_written,
       left(regexp_replace(query, '\s+', ' ', 'g'), 120) AS query
  FROM pg_stat_statements
 WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
 ORDER BY total_exec_time DESC
 LIMIT 20;
```

- Order by `temp_blks_written DESC` for the statements that spill to disk, by
  `mean_exec_time DESC` for the slowest ones, by `calls DESC` for the chattiest.
- `total_ms` is time on the server. It includes waiting for a lock, not waiting
  for a pooled connection.
- `read_ms` is 0 for anything that ran before `track_io_timing` was on. That
  means not measured.
- `shared_blk_read_time` was called `blk_read_time` before PostgreSQL 17, so
  this query fails on a local PostgreSQL 16.
- Only statements that finished are counted. A failed or cancelled one is not.
- For the whole text of one statement:
  `SELECT query FROM pg_stat_statements WHERE queryid = …;`

`COMMIT` is a utility statement, so it is not counted. Time spent waiting for
the disk at commit shows only in the log, as a `COMMIT` of 250 ms or more.

If the view answers `pg_stat_statements must be loaded via
"shared_preload_libraries"`, the server was started without the library. That
is normal locally and in CI.

### Resetting the counters

`SELECT pg_stat_statements_reset();` clears everything, for example just before
measuring a change. To clear one statement, give its id:
`SELECT pg_stat_statements_reset(0, 0, <queryid>);`

### When figures are lost

- **A reset** loses what it clears.
- **A crash or a hard kill** loses everything, including an out-of-memory kill
  and a container stopped before PostgreSQL finished shutting down.
- **A clean restart** keeps them: `pg_stat_statements.save` is on by default,
  and they are written at shutdown. Both were tried on PostgreSQL 18. A
  redeploy may be either, so do not count on them surviving one.
- **A full table** loses the least-used statements: 5,000 distinct statements
  are kept. `dealloc` below counts how often that has happened.

Always read since when the figures count:

```sql
SELECT stats_reset, dealloc FROM pg_stat_statements_info;
```

A crash moves `stats_reset` too, so it is safe to divide by the time since then.

## What the log lines look like

| Looking for      | Search the PostgreSQL log for           |
| ---------------- | --------------------------------------- |
| Slow statements  | `duration:`                             |
| Temporary files  | `temporary file:`, with `size` in bytes |
| Waits on locks   | `still waiting for`, `acquired`         |
| Long autovacuums | `automatic vacuum of table`             |

A `duration:` line carries its statement. A lock wait names the waiting one in
the `STATEMENT:` line after it; it is logged after `deadlock_timeout`, 1
second, and again when the lock is granted. Autovacuum names the table.
Statements span many lines, and a log viewer may show each as an entry of its
own.

**Do not trust the `STATEMENT:` line after a temporary file.** The line is
written when the file is deleted, and for the services' queries that is after
the statement has ended. Outside a transaction there is then no `STATEMENT:`
line, and inside one it names the **next** statement. Both were seen on
PostgreSQL 18. The statement that wrote the file is the last one before it with
the same process number, the `[241]` in the prefix, and has a `duration:` line
if it took 250 ms. To attribute temporary files for certain, order the query
above by `temp_blks_written`.

With `terse` errors, a lock wait does not say who **holds** the lock. While it
lasts, this does:

```sql
SELECT waiting.pid, pg_blocking_pids(waiting.pid) AS held_by,
       waiting.application_name, waiting.wait_event
  FROM pg_stat_activity waiting
 WHERE cardinality(pg_blocking_pids(waiting.pid)) > 0;
```

## Privacy

Nothing recorded may identify a person: no character names, addresses, hashes,
keys or searches. This is how each way in is closed.

### Bound values (`$1`)

Values the services send are bound, so statement text holds only `$1`.
`pg_stat_statements` never sees them. The log would print them after a slow
statement by default: `log_parameter_max_length = 0` stops that, and
`log_parameter_max_length_on_error = 0` does the same for failed ones.

### `DETAIL` and `CONTEXT` of errors

Those two settings do **not** cover error messages. A duplicate key logs
`DETAIL: Key (region, normalized_name)=(…) already exists.`, a failed check
logs the whole row, and invalid JSON is quoted in both `DETAIL` and `CONTEXT`.
All of this happens for bound values too, and was already happening before
#896, because errors are always logged.

So `log_error_verbosity` changes to `terse`, which leaves out `DETAIL`,
`HINT`, `QUERY` and `CONTEXT`. The services still receive them, so nothing in
the application changes. The cost is the holder of a lock, above.

**What remains:** the error's first line can quote a value, such as
`invalid input syntax for type uuid: "…"`. No setting removes that without
hiding errors altogether. It is the same before and after this change, and
needs a value that fails to convert to the type the statement gives it.

### Values written into statement text

`pg_stat_statements` replaces constants with `$n`, but not reliably: its
documentation says they can remain when entries are being evicted. Comments are
kept as written. The log never replaces anything. So a value must never be
written into SQL.

Every template that builds SQL in `packages/`, `apps/` and `scripts/` was
checked on 2026-12-26, with the pg-boss version in use. **None carries a
character name, an address, a hash or a key.** What they do interpolate:

- column lists, table names, aliases and shared conditions such as
  `suppressionActive`, which are given `$n` or column names, never values;
- fixed constants: run states, lock and statement timeouts, `synchronous_commit`,
  the days a connection counts for;
- `$n` numbers worked out in code (`snapshots.ts`, `evidence/rows.ts`);
- a column prefix from a closed set of outcomes
  (`apps/worker/src/applicant-links.ts`);
- in pg-boss, the queue's name, its options and job states. Job data and
  singleton keys, which do name characters, are bound. **pg-boss's `flow()` is
  the exception**: it writes job data into the statement. The services do not
  use it, and must not.

**People are the other source.** SQL typed by hand is logged as typed when it
is slow, fails, waits on a lock or spills to disk. In `psql`, bind instead:

```sql
SELECT id FROM characters WHERE region = $1 AND normalized_name = $2
\bind 'eu' 'examplename' \g
```

### Utility statements

Anything but `SELECT`, `INSERT`, `UPDATE`, `DELETE` and `MERGE` is a utility
statement. On PostgreSQL 18, `pg_stat_statements` stores
`ALTER ROLE … PASSWORD '…'` with the password readable, and `DO` blocks and
comments as written. `pg_stat_statements.track_utility = off` stops it storing
any, and the reset after applying clears what it stored before.

The log is not covered by that. A utility statement that fails or takes 250 ms
is still logged as typed, so set a password with `psql`'s `\password`, which
sends it hashed.

### Left out

- `log_statement`, `auto_explain` and `pgaudit`: each would write far more
  statement text, and `auto_explain` plans quote constants.
- `log_min_error_statement` stays at `error`. Failed statements were already
  logged with their text, which holds `$n`.
- `log_error_verbosity = verbose`: it adds nothing needed and keeps `DETAIL`.

None of the settings in the issue had to be left out, given the first four.

## What it costs

- **Memory: none new.** `pg_stat_statements` reserves its memory when the
  library is loaded, which it already is on `prod`: about 2 MB for 5,000
  statements, measured on PostgreSQL 18 as the difference in
  `shared_memory_size`. Statement texts are kept in a file on disk, not in
  memory. The longest statement in the code is about 9 kB and most are under
  1 kB, so expect a few MB at most.
- **`track_io_timing`: two clock readings for each block read from or written
  to disk.** A block already in memory costs nothing. A reading took about 33 ns
  on a development container, so a million block reads add well under a tenth of
  a second. That depends on the host's clock. Run `pg_test_timing -d 3` in the
  database's container if there is a shell: under 100 ns a loop is fine. If it
  is in the microseconds, leave `track_io_timing` off; nothing else needs it.
- **Log volume at 250 ms: small, but not measured on `prod`.** One connection
  can log at most four such statements a second, so a dossier read's database
  time bounds it: 3 seconds of it is at most 12 entries, and 1 second at most 4.
  Most entries are under 1 kB and 20 lines, the
  longest about 9 kB and 143 lines. Background work, such as the hourly
  cleanup, adds its own. After a day, count the `duration:` lines. If they crowd
  out other lines, raise the limit to `'500ms'` rather than turning it off.
- **The other three** write a line only when the event happens.

To guess the number of lines before enabling the log, count the calls of
statements that are slow on average. It is rough and can err either way: it
misses the odd slow call of a fast statement, and counts the fast calls of a
slow one.

```sql
SELECT sum(calls) AS calls, min(stats_since) AS since
  FROM pg_stat_statements WHERE mean_exec_time >= 250;
```
