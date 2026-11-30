# Agent 2 event review

```text
Public messages -> Agent 1 -> durable affected-event wake
  -> Agent 2 -> bounded public chat + event checklist + similar conversations
       -> reconcile supported conditional RSVP evidence across the event
       -> model selects cited checklist updates and optional actions
       -> validate current event, source, permissions, no newer work, deduplication
       -> transaction -> checklist, Round Table, event details, poll or timeline UI
                                    private reminder -> addressed timeline only
```

The scheduler keeps the existing urgent, quiet, long-chat and stale-review triggers.
Agent 2 can add or reopen checklist items, promote messages or override emojis, hide or
show harmless acknowledgments for a viewer without reordering, choose where to open
chat, update the event name/time, post a grounded poll and send an explicitly requested
private RSVP reminder. The organizer tools remain separately authorized.

A reminder needs organizer approval in the event, a unique group recipient and a
24-hour cooldown. The agent will not post a duplicate poll or invent voting options.
It won't invent a timezone, turn a tentative response into a final decision or use
private chat evidence. Pets are a tested fallback case: absence of a report does
not prove the pet is absent. Preserve the explicit RSVP unless a live condition
actually changes it. A later explicit reply wins. A claim by another participant
can confirm a condition; their retraction can clear it. Broader ambiguous messages
can trigger the other model-chosen actions, subject to validation.

Release health: /health returns agent2-actions. Both new migrations are additive.
The existing feature flag BUBBLE_EVENT_PLANNER=0 disables autonomous reviews.
