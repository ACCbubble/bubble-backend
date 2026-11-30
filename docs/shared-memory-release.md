# Shared conversation memory and event planning

```text
Public message -> conversation assignment -> message analysis job
  -> event-scoped current and similar conversation text
  -> attribute and conversation signals, Round Table, viewer-specific collapse
  -> durable event planner review -> evidence-backed checklist
Organizer action -> validated write -> public presentation or private delivery
Private message -> separate table -> sender and recipient timeline only
```

The planner reviews new evidence after quiet periods, long exchanges, stale decisions, and priority messages. It may update the checklist with quoted evidence. Posting a poll or a private mention, changing event fields, promoting a message or an emoji, and setting visibility or opening position use the organizer-authorized actions endpoint. The model does not invoke those outward actions on its own.

For Railway, deploy the backend and confirm `/health` returns `"release":"shared-memory"` before deploying the frontend. The OpenAI key and existing model access stay on the backend; the planner can be disabled with `BUBBLE_EVENT_PLANNER=0`. Embedding failure falls back to bounded keyword retrieval. No production historical backfill is part of this deployment. Existing ungrouped messages are still readable. Private content is not written into the old public messages table, including if the backend is rolled back. Revert application commits if needed; do not drop columns or erase stored messages to roll back.

Use `npm run build` and `npm test`. PostgreSQL tests use an explicitly opted-in disposable local `bubble_test` database and model fixtures. Since earlier migrations are baseline entries, bootstrapping a new test database requires the pre-conversation schema before applying the additive migrations. The optional encoder evaluation under `fixtures/` is not used at runtime.
