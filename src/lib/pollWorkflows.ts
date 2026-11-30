import { ensureChecklist, writeChecklist } from "./eventPlanner.js";
import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import { createMessageWithConversation } from "./conversations.js";
import { contextBus } from "./contextBroadcast.js";
import { formatPollState } from "./polls.js";

export interface PollOptionInput {
  optionText: string;
  optionValue?: string | null;
}

export interface CreateEventPollInput {
  eventId: number;
  userId: number;
  question: string;
  options: PollOptionInput[];
  allowsMultiple?: boolean;
  allowsSuggestions?: boolean;
  expiresAt?: Date | null;
  setupField?: "name" | "location" | "eventTime" | "description" | null;
  isAutoPoll?: boolean;
}

function normalizeOptionValue(input: string | null | undefined) {
  if (typeof input !== "string") return null;
  const value = input.trim();
  return value.length > 0 ? value : null;
}

export async function writePoll(input: CreateEventPollInput, tx: Prisma.TransactionClient = prisma) {
  return tx.polls.create({
    data: {
      event_id: input.eventId,
      user_id: input.userId,
      question: input.question.trim(),
      created_at: new Date(),
      expires_at: input.expiresAt ?? null,
      is_active: true,
      allows_multiple: input.allowsMultiple ?? false,
      allows_suggestions: input.allowsSuggestions ?? false,
      setup_field: input.setupField ?? null,
      options: {
        create: input.options.map((option) => ({
          option_text: option.optionText.trim(),
          option_value: normalizeOptionValue(option.optionValue ?? option.optionText),
        })),
      },
    },
    include: {
      options: {
        include: {
          votes: true,
        },
      },
    },
  });

}

export async function createPollForEvent(input: CreateEventPollInput) {
  const created = await writePoll(input);
  // Poll announcements are chat messages too, so they need a conversation ID.
  const pollMessage = await createMessageWithConversation({
    eventId: input.eventId,
    senderId: input.userId,
    content: `[AUTO_POLL:${created.id}] ${created.question}`,
  });

  const pollState = formatPollState(created, input.userId);

  contextBus.emit("message_created", {
    eventId: input.eventId,
    message: {
      ...pollMessage,
      poll: pollState,
      isAutoPoll: input.isAutoPoll ?? true,
    },
  });

  contextBus.emit("poll_updated", { eventId: input.eventId, pollId: created.id });

  return {
    pollId: created.id,
    pollState,
  };
}

export async function syncEventFieldFromPollWinner(pollId: number) {
  const poll = await prisma.polls.findUnique({
    where: { id: pollId },
    include: {
      options: {
        include: {
          votes: true,
        },
      },
    },
  });

  if (!poll?.setup_field || !poll.event_id) return null;

  const rankedOptions = poll.options
    .map((option) => ({
      option,
      voteCount: option.votes.length,
    }))
    .sort((left, right) => {
      if (right.voteCount !== left.voteCount) return right.voteCount - left.voteCount;
      return left.option.id - right.option.id;
    });

  const winner = rankedOptions[0];
  if (!winner || winner.voteCount <= 0) return null;

  const optionValue = normalizeOptionValue(winner.option.option_value ?? winner.option.option_text);
  if (!optionValue) return null;

  const eventId = poll.event_id;
  const field = poll.setup_field;
  if (!["name", "location", "description", "eventTime"].includes(field)) return null;
  const value = field === "eventTime" ? new Date(optionValue) : optionValue;
  if (value instanceof Date && Number.isNaN(value.getTime())) return null;
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM events WHERE id=${eventId} FOR UPDATE`;
    const key = field === "eventTime" ? "time" : field === "name" ? "activity" : field;
    await ensureChecklist(eventId, tx);
    await writeChecklist(tx, eventId, {
      key, status: "resolved", value: value instanceof Date ? value.toISOString() : value, evidenceMessageId: null,
    }, key === "location" ? "Location" : key === "description" ? "Description" : undefined);
    return tx.event.update({ where: { id: eventId }, data: { [field]: value } });
  });
}
