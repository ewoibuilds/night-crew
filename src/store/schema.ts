export const SCHEMA_VERSION = 16;

/** The tables of version 1. A new database gets them and then every migration, so it is the same as a migrated one. */
export const SCHEMA = `
CREATE TABLE meta (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;

CREATE TABLE starts (
  start_id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  pid INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  stop_reason TEXT,
  checkpoints INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE jobs (
  job_key TEXT PRIMARY KEY,
  issue_key TEXT NOT NULL,
  rule TEXT NOT NULL,
  severity TEXT NOT NULL,
  file TEXT NOT NULL,
  line INTEGER NOT NULL,
  message TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  generation INTEGER NOT NULL,
  rank INTEGER NOT NULL DEFAULT 0,
  plan_note TEXT NOT NULL DEFAULT '',
  park_reason TEXT,
  attempt_id TEXT,
  base_sha TEXT,
  candidate_sha TEXT,
  fingerprint TEXT,
  pr_number INTEGER,
  crashes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_key TEXT NOT NULL REFERENCES jobs (job_key),
  from_state TEXT,
  to_state TEXT NOT NULL,
  actor TEXT NOT NULL,
  generation INTEGER NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;

CREATE TABLE attempts (
  attempt_id TEXT PRIMARY KEY,
  job_key TEXT NOT NULL REFERENCES jobs (job_key),
  number INTEGER NOT NULL,
  worktree TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  diff TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (job_key, number)
) STRICT;

CREATE TABLE findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL REFERENCES attempts (attempt_id),
  source TEXT NOT NULL,
  text TEXT NOT NULL
) STRICT;

CREATE TABLE commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL REFERENCES attempts (attempt_id),
  role TEXT NOT NULL,
  step TEXT NOT NULL,
  created_at TEXT NOT NULL,
  pid INTEGER,
  start_time TEXT,
  boot_id TEXT,
  cleared_at TEXT
) STRICT;

CREATE TABLE intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_key TEXT NOT NULL REFERENCES jobs (job_key),
  kind TEXT NOT NULL CHECK (kind IN ('push', 'open_pr', 'merge')),
  sha TEXT NOT NULL,
  main_sha TEXT,
  created_at TEXT NOT NULL,
  result TEXT,
  resolved_at TEXT,
  UNIQUE (job_key, kind, sha)
) STRICT;

CREATE TABLE checkpoints (
  job_key TEXT PRIMARY KEY REFERENCES jobs (job_key),
  step TEXT NOT NULL,
  next_step TEXT NOT NULL,
  workflow_hash TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;

CREATE TABLE deliveries (
  delivery_id TEXT PRIMARY KEY,
  thread TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  step TEXT NOT NULL,
  sender TEXT NOT NULL,
  receiver TEXT NOT NULL,
  created_at TEXT NOT NULL,
  done_at TEXT,
  acked_at TEXT,
  UNIQUE (thread, sequence)
) STRICT;

CREATE TABLE reviews (
  sha TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  approved INTEGER NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (sha, model, prompt_version)
) STRICT;

CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  body TEXT NOT NULL,
  written INTEGER NOT NULL DEFAULT 0
) STRICT;
`;

/** Each migration only adds, and runs in the same transaction as the new version number. */
export const MIGRATIONS: Readonly<Record<number, string>> = {
  2: `
CREATE TABLE rounds (
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  number INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  next_at TEXT,
  PRIMARY KEY (run_id, number)
) STRICT;

CREATE TABLE token_use (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  round INTEGER NOT NULL,
  job_key TEXT NOT NULL REFERENCES jobs (job_key),
  attempt_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('fixer', 'reviewer')),
  tokens INTEGER CHECK (tokens IS NULL OR tokens >= 0),
  at TEXT NOT NULL
) STRICT;

ALTER TABLE jobs ADD COLUMN planned_run TEXT;
ALTER TABLE jobs ADD COLUMN planned_round INTEGER;
`,
  3: `
CREATE TABLE slack_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  route TEXT NOT NULL,
  message_key TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  claimed_by TEXT,
  tries INTEGER NOT NULL DEFAULT 0 CHECK (tries >= 0),
  next_at TEXT NOT NULL,
  sent_at TEXT,
  last_error TEXT
) STRICT;
CREATE INDEX slack_messages_by_key ON slack_messages (message_key, created_at);
CREATE INDEX slack_messages_due ON slack_messages (sent_at, next_at);

CREATE TABLE slack_tries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX slack_tries_at ON slack_tries (at);
`,
  4: `
CREATE TABLE night_holds (
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  what TEXT NOT NULL CHECK (what IN ('fixerRuns')),
  at TEXT NOT NULL,
  note TEXT NOT NULL,
  PRIMARY KEY (run_id, what)
) STRICT;

ALTER TABLE jobs ADD COLUMN behaviour TEXT CHECK (behaviour IS NULL OR behaviour IN ('held', 'broken', 'not_covered', 'not_run'));
`,
  5: `
ALTER TABLE token_use ADD COLUMN usd_micros INTEGER CHECK (usd_micros IS NULL OR usd_micros >= 0);
`,
  // SQLite cannot change a CHECK, so the table is copied whole into one that also allows an update of a branch.
  6: `
CREATE TABLE intents_6 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_key TEXT NOT NULL REFERENCES jobs (job_key),
  kind TEXT NOT NULL CHECK (kind IN ('push', 'open_pr', 'merge', 'update_branch')),
  sha TEXT NOT NULL,
  main_sha TEXT,
  created_at TEXT NOT NULL,
  result TEXT,
  resolved_at TEXT,
  UNIQUE (job_key, kind, sha)
) STRICT;
INSERT INTO intents_6 (id, job_key, kind, sha, main_sha, created_at, result, resolved_at)
  SELECT id, job_key, kind, sha, main_sha, created_at, result, resolved_at FROM intents;
DROP TABLE intents;
ALTER TABLE intents_6 RENAME TO intents;
`,
  7: `
ALTER TABLE jobs ADD COLUMN checks_since TEXT;
`,
  8: `
ALTER TABLE jobs ADD COLUMN change_kind TEXT CHECK (change_kind IS NULL OR change_kind IN ('tests', 'docs', 'library', 'other'));
ALTER TABLE jobs ADD COLUMN autonomy_mode TEXT CHECK (autonomy_mode IS NULL OR autonomy_mode IN ('automerge', 'pr-only', 'skip'));
ALTER TABLE jobs ADD COLUMN held_by TEXT CHECK (held_by IS NULL OR held_by IN ('policy', 'switch'));
`,
  9: `
CREATE TABLE model_outages (
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (run_id, started_at)
) STRICT;
`,
  10: `
ALTER TABLE model_outages ADD COLUMN failed_probes INTEGER NOT NULL DEFAULT 0 CHECK (failed_probes >= 0);
`,
  11: `
ALTER TABLE jobs ADD COLUMN diff_lines INTEGER CHECK (diff_lines IS NULL OR diff_lines >= 0);
`,
  12: `
CREATE TABLE round_rankings (
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  round INTEGER NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('model', 'rules_only')),
  picks TEXT NOT NULL,
  model TEXT,
  prompt_version TEXT,
  spend TEXT NOT NULL,
  reason TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, round)
) STRICT;
`,
  13: `
CREATE TABLE base_test_runs (
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  base_sha TEXT NOT NULL,
  passed TEXT NOT NULL,
  failed TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, base_sha)
) STRICT;
`,
  14: `
CREATE TABLE slack_message_keys (
  message_id INTEGER NOT NULL REFERENCES slack_messages (id),
  message_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (message_id, message_key)
) STRICT;
CREATE INDEX slack_message_keys_by_key ON slack_message_keys (message_key, created_at);
`,
  15: `
CREATE TABLE service_outages (
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  service TEXT NOT NULL CHECK (service IN ('SonarQube', 'GitHub')),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  probes INTEGER NOT NULL DEFAULT 0 CHECK (probes >= 0),
  job_key TEXT,
  PRIMARY KEY (run_id, service, started_at)
) STRICT;
CREATE TABLE merge_holds (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  kind TEXT NOT NULL CHECK (kind IN ('unread', 'red')),
  text TEXT NOT NULL,
  pr INTEGER,
  at TEXT NOT NULL,
  released_at TEXT
) STRICT;
`,
  16: `
ALTER TABLE service_outages ADD COLUMN resume_at TEXT;
`,
};
