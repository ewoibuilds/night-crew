export const SCHEMA_VERSION = 2;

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
};
