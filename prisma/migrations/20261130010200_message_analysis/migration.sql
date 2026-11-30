BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE message_analysis_jobs (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_token UUID,
  lease_until TIMESTAMPTZ,
  analyzed_at TIMESTAMPTZ,
  must_resolve BOOLEAN NOT NULL DEFAULT false,
  planner_sent_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ
);
CREATE INDEX message_analysis_pending_idx
  ON message_analysis_jobs(next_attempt_at, message_id)
  WHERE completed_at IS NULL AND failed_at IS NULL;

CREATE TABLE conversation_user_state (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slot TEXT NOT NULL,
  emoji_type_id INTEGER NOT NULL REFERENCES emoji_types(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  confidence DOUBLE PRECISION NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  display_quote VARCHAR(120) NOT NULL,
  PRIMARY KEY (conversation_id, user_id, slot)
);
CREATE INDEX conversation_user_state_event_idx ON conversation_user_state(event_id, user_id);
COMMIT;
