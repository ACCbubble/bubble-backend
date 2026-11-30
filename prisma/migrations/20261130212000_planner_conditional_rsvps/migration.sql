BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE planner_signal_overrides ADD COLUMN automated BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE planner_conditional_rsvps (
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  condition_message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  baseline_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  fact_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  status TEXT CHECK (status IN ('coming','not_coming')),
  fact TEXT NOT NULL CHECK (fact IN ('present','absent','unreported')),
  subject TEXT NOT NULL,
  PRIMARY KEY(event_id,user_id)
);
COMMIT;
