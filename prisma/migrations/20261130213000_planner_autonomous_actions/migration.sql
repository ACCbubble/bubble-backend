BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE planner_signal_overrides ADD COLUMN suppressed BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE planner_autonomous_receipts (
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  action_key TEXT NOT NULL,
  evidence_message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, action_key)
);
COMMIT;
