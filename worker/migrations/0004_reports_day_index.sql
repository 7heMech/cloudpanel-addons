-- /stats, the roll-up and the pruning select reports by day; the primary key starts with the ID.
CREATE INDEX IF NOT EXISTS idx_reports_day ON reports(day);
