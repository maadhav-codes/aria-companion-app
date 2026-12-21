ALTER TABLE messages ADD COLUMN is_proactive INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS proactive_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proactive_type TEXT NOT NULL,
  day_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proactive_log_day_key ON proactive_log(day_key);
