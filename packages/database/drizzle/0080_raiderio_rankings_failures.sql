-- Why the attempt's Raider.IO rankings lookups failed (#892): the total, and
-- one count per closed failure class that partitions it (the provider's
-- not-found, 4xx, 5xx, timeout, network, schema, throttled and private
-- answers, and a lookup that threw something else). Counts only, never a
-- request or response. Null on every row recorded before #892, which is not a
-- zero: nothing counted those failures then.
ALTER TABLE character_evidence_run_costs ADD COLUMN raiderio_rankings_failures integer;--> statement-breakpoint
ALTER TABLE character_evidence_run_costs ADD COLUMN raiderio_rankings_failure_not_found integer;--> statement-breakpoint
ALTER TABLE character_evidence_run_costs ADD COLUMN raiderio_rankings_failure_http_4xx integer;--> statement-breakpoint
ALTER TABLE character_evidence_run_costs ADD COLUMN raiderio_rankings_failure_http_5xx integer;--> statement-breakpoint
ALTER TABLE character_evidence_run_costs ADD COLUMN raiderio_rankings_failure_timeout integer;--> statement-breakpoint
ALTER TABLE character_evidence_run_costs ADD COLUMN raiderio_rankings_failure_network integer;--> statement-breakpoint
ALTER TABLE character_evidence_run_costs ADD COLUMN raiderio_rankings_failure_schema integer;--> statement-breakpoint
ALTER TABLE character_evidence_run_costs ADD COLUMN raiderio_rankings_failure_throttled integer;--> statement-breakpoint
ALTER TABLE character_evidence_run_costs ADD COLUMN raiderio_rankings_failure_private integer;--> statement-breakpoint
ALTER TABLE character_evidence_run_costs ADD COLUMN raiderio_rankings_failure_thrown integer;
