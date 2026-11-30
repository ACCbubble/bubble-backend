BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "planner_checklist" (
  event_id INTEGER NOT NULL REFERENCES "events"(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  value TEXT,
  evidence_message_id INTEGER REFERENCES "messages"(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (event_id, key)
);

CREATE TABLE "planner_dependencies" (
  event_id INTEGER NOT NULL,
  prerequisite TEXT NOT NULL,
  dependent TEXT NOT NULL,
  CHECK(prerequisite <> dependent),
  FOREIGN KEY(event_id, prerequisite) REFERENCES planner_checklist(event_id, key) ON DELETE CASCADE,
  FOREIGN KEY(event_id, dependent) REFERENCES planner_checklist(event_id, key) ON DELETE CASCADE,
  PRIMARY KEY(event_id, prerequisite, dependent)
);

CREATE TABLE "planner_wake_signals" (
  event_id INTEGER NOT NULL REFERENCES "events"(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES "messages"(id) ON DELETE CASCADE,
  urgency TEXT NOT NULL CHECK (urgency IN ('ordinary', 'must_resolve')),
  PRIMARY KEY(event_id, message_id, urgency)
);

CREATE TABLE "planner_queue" (
  event_id INTEGER PRIMARY KEY REFERENCES "events"(id) ON DELETE CASCADE,
  conversation_id INTEGER REFERENCES "conversations"(id) ON DELETE CASCADE,
  last_message_id INTEGER REFERENCES "messages"(id) ON DELETE CASCADE,
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reason TEXT NOT NULL CHECK (reason IN ('quiet', 'message_limit', 'must_resolve', 'stale')),
  due_at TIMESTAMPTZ,
  generation INTEGER NOT NULL DEFAULT 1,
  message_count INTEGER NOT NULL DEFAULT 1,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until TIMESTAMPTZ
);
CREATE INDEX planner_queue_due_at_idx ON "planner_queue"(due_at) WHERE due_at IS NOT NULL;

CREATE TABLE "planner_message_state" (
  event_id INTEGER NOT NULL REFERENCES "events"(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES "messages"(id) ON DELETE CASCADE,
  promoted BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY(event_id, message_id)
);

CREATE TABLE "planner_opening_position" (
  event_id INTEGER PRIMARY KEY REFERENCES "events"(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES "messages"(id) ON DELETE CASCADE
);
CREATE TABLE "planner_signal_overrides" (
  "event_id" INTEGER NOT NULL REFERENCES "events"("id") ON DELETE CASCADE,
  "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "slot" TEXT NOT NULL,
  "emoji_type_id" INTEGER NOT NULL REFERENCES "emoji_types"("id") ON DELETE CASCADE,
  "message_id" INTEGER NOT NULL REFERENCES "messages"("id") ON DELETE CASCADE,
  "assigned_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("event_id", "user_id", "slot")
);

COMMIT;
