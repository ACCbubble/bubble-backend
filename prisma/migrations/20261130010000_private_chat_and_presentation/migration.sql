BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Distinct storage prevents old API versions from returning private messages after any rollback.
-- The shared ID sequence gives clients unique timeline keys without putting a private row in messages.
ALTER TABLE messages ADD COLUMN recipient_id INTEGER;
ALTER TABLE messages ADD CONSTRAINT messages_recipient_reserved CHECK (recipient_id IS NULL);
CREATE INDEX messages_recipient_id_idx ON messages(recipient_id);
CREATE INDEX messages_event_id_created_at_id_idx ON messages(event_id, created_at, id);

CREATE TABLE private_messages (
  id INTEGER PRIMARY KEY DEFAULT nextval('messages_id_seq'::regclass),
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE ON UPDATE CASCADE,
  sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  reply_to_id INTEGER REFERENCES private_messages(id) ON DELETE SET NULL ON UPDATE CASCADE,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT private_messages_distinct_participants CHECK (sender_id <> recipient_id)
);
CREATE INDEX private_messages_event_id_sender_id_idx ON private_messages(event_id,sender_id);
CREATE INDEX private_messages_event_id_recipient_id_idx ON private_messages(event_id,recipient_id);
CREATE INDEX private_messages_reply_to_id_idx ON private_messages(reply_to_id);

CREATE TABLE message_presentation (
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  viewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hidden BOOLEAN NOT NULL DEFAULT FALSE,
  hidden_summary TEXT,
  PRIMARY KEY (message_id, viewer_id)
);
CREATE INDEX message_presentation_event_viewer_idx ON message_presentation (event_id, viewer_id);

COMMIT;
