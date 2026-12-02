-- The last release list GitHub answered with, for when it cannot answer.
CREATE TABLE release_list (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  list TEXT NOT NULL,
  saved_at TEXT NOT NULL
);
-- Releases whose every file is in R2, checked against GitHub's length and SHA256SUMS.
CREATE TABLE mirrored (
  tag TEXT PRIMARY KEY,
  completed_at TEXT NOT NULL
);
-- Held by the running mirror cron until it finishes or the lease expires, so overlapping runs skip.
CREATE TABLE mirror_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
-- Yanked releases whose R2 files are still to be deleted, so a failed delete is retried by the next run.
CREATE TABLE withdrawn (
  tag TEXT PRIMARY KEY
);
