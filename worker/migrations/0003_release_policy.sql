-- The release policy /check applies, edited on /stats; who saved it last, and when.
CREATE TABLE release_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  policy TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
