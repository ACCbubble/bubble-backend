# Offline conversation grouping experiment

Run from the backend repo after installing its normal dependencies:

```sh
node --import tsx src/scripts/tuneConversationEncoder.ts
node --import tsx src/scripts/tuneConversationEncoder.ts path/to/human-labelled.json
```

The only runtime conversation assignment remains the ten-minute/reply rule.
The experiment fits a 192-feature diagonal projection over hashed token counts
and a pair classifier on earlier messages from the same event. This is a
lightweight shared text encoder with supervised adaptation, not a pretrained
language model. A development-only search fixes the decision threshold, then
the test reports pairwise F1, precision, recall and explicit reply violations.
The comparison variant uses the unfitted encoder with its own threshold chosen
on the same development set. The test set is never used for fitting or calibration.

## Label format and protocol

Use the JSON shape of `conversation-encoder.synthetic.json`. `train`, `dev` and
`test` are arrays of `id`, `eventId`, `createdAt` (ISO), optional event-local
`speaker` pseudonym, `text`, optional `replyToId`, and `gold` topic label scoped
to the event. Use only authorized, suitably redacted public chat. Never label
private messages. Keep complete events disjoint across splits; if events share
replayed or copied dialogue, keep all such copies in one split. Mark a new
label when a message advances an independent decision; use the same label for
a resumed decision, even after interruptions. Explicit replies inherit the
label of their parent. If annotation is ambiguous, record the uncertainty,
ask a second annotator, and adjudicate before freezing the holdout. Freeze test
events and labels before tuning. Never report post-hoc fixture iteration as an
unseen evaluation.

## Synthetic result

Four training events (96 pairs), two development events, five test events
(40 messages), no overlapping event IDs:

| Approach | Pairwise precision | Recall | F1 | Broken replies |
| --- | ---: | ---: | ---: | ---: |
| Ten-minute and reply rules | .333 | .714 | .455 | 0/5 |
| Frozen hashed encoder | .639 | .657 | .648 | 0/5 |
| Fitted hashed encoder | .920 | .657 | .767 | 0/5 |

The fitted model reduced unrelated merges (50 to 2 false-positive pairs
against the time rule) but missed 12 of 35 real links, two more than the time
rule. The fixture is small and synthetic; it does not justify enabling the
encoder. Next gate is a blinded, annotated, representative public-chat
holdout with overlapping topics, paraphrases and resumed discussions.
