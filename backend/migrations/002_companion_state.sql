CREATE TABLE IF NOT EXISTS companion_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  first_met_at INTEGER NOT NULL,
  total_sessions INTEGER NOT NULL DEFAULT 0,
  total_turns INTEGER NOT NULL DEFAULT 0,
  last_topics TEXT NOT NULL DEFAULT '[]'
);
