-- The last release list GitHub answered with, for when it cannot answer.
CREATE TABLE release_list (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  list TEXT NOT NULL,
  saved_at TEXT NOT NULL
);
-- Releases whose every file is in R2 at the length GitHub states.
CREATE TABLE mirrored (
  tag TEXT PRIMARY KEY,
  completed_at TEXT NOT NULL
);
