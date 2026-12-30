# Bubble backend

[Live app](https://bubble-chat.up.railway.app/) · [Frontend](https://github.com/ACCbubble/bubble) · [API health](https://bubble-backend-production-befe.up.railway.app/health)

The Fastify API for Bubble's group chats, event planning and AI-assisted conversation memory.

- Group membership, event chat and private replies
- Polls, voting, attendance and an evidence-backed event checklist
- Event-scoped retrieval with cached embeddings, keyword ranking and bounded history expansion
- PostgreSQL persistence, Prisma migrations and WebSocket updates
- JWT authentication with httpOnly cookies and refresh-token rotation

**Stack:** Node.js, TypeScript, Fastify, Prisma, PostgreSQL and OpenAI.

## Run locally

```sh
npm ci
cp .env.example .env
npx prisma migrate dev
npm run dev
```

Set `DATABASE_URL` and `JWT_SECRET` before running migrations; an `OPENAI_API_KEY` enables model-powered features. Use a dedicated local database for testing. Never reset a production database.

```sh
npm run build
npm test
```

The [encoder experiment](fixtures/CONVERSATION_ENCODER.md) reports a small synthetic benchmark, not production accuracy.
