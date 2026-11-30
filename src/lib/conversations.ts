
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

const CONVERSATION_GAP_MINUTES = 10;

export class ConversationError extends Error {}

// Creates a message and assigns its conversation in one database transaction.
export async function createMessageWithConversation(input: {
  eventId: number;
  senderId: number;
  content: string;
  replyToId?: number;
  recipientId?: number;
  afterCreate?: (tx: Prisma.TransactionClient, messageId: number) => Promise<void>;
}) {
  return prisma.$transaction(async (tx) => {
    // Lock this event while assigning conversations.
    // This prevents two messages arriving together from creating separate
    // conversations when they should belong to the same one.
    const events = await tx.$queryRaw<{ id: number }[]>(
      Prisma.sql`SELECT id FROM events WHERE id = ${input.eventId} FOR UPDATE`,
    );

    if (events.length === 0) {
      throw new ConversationError("Event not found");
    }

    let conversationId: number | undefined;

    if (input.replyToId !== undefined) {
      const parentSelect = { eventId: true, conversationId: true, senderId: true, recipientId: true } as const;
      const parent = input.recipientId === undefined
        ? await tx.message.findUnique({ where: { id: input.replyToId }, select: parentSelect })
        : await tx.privateMessage.findUnique({ where: { id: input.replyToId }, select: parentSelect });
      if (!parent || parent.eventId !== input.eventId) throw new ConversationError("Invalid reply");
      const sameVisibility = input.recipientId === undefined
        ? parent.recipientId === null
        : (parent.recipientId === input.recipientId && parent.senderId === input.senderId)
          || (parent.recipientId === input.senderId && parent.senderId === input.recipientId);
      if (!sameVisibility) throw new ConversationError("Invalid reply");
      if (parent.conversationId === null) throw new ConversationError("Original message has not been grouped yet");
      conversationId = parent.conversationId;
    } else if (input.recipientId === undefined) {
      // Private roots never join or move an active public conversation.
      // Replies to older conversations do not change the active conversation.
      const latest = await tx.message.findFirst({
        where: {
          eventId: input.eventId,
          replyToId: null,
          recipientId: null,
          conversationId: { not: null },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { createdAt: true, conversationId: true },
      });

      if (latest && latest.conversationId !== null) {
        const gap = Date.now() - latest.createdAt.getTime();

        if (gap >= 0 && gap <= CONVERSATION_GAP_MINUTES * 60_000) {
          conversationId = latest.conversationId;
        }
      }
    }

    if (conversationId === undefined) {
      const conversation = await tx.conversation.create({
        data: { eventId: input.eventId },
      });

      conversationId = conversation.id;
    }

    const data = {
      eventId: input.eventId,
      senderId: input.senderId,
      content: input.content,
      conversationId,
      replyToId: input.replyToId ?? null,
    };
    const include = { sender: { select: { id: true, name: true } } } as const;
    if (input.recipientId !== undefined) {
      return tx.privateMessage.create({ data: { ...data, recipientId: input.recipientId }, include });
    }
    const message = await tx.message.create({ data, include });
    await input.afterCreate?.(tx, message.id);
    return message;
  });
}
