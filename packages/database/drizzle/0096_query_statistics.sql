-- Makes the counts `pg_stat_statements` keeps readable, so an operator can see
-- which statements take the database's time (#896). This only adds views and
-- functions. The server collects nothing unless it was started with the
-- library in `shared_preload_libraries`; without that (a local database, CI)
-- the extension still installs and only reading the view fails. The settings
-- that go with it, and what they may never log, are in
-- docs/operations/database-query-statistics.md.
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
