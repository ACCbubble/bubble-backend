BEGIN;

-- One bounded cache row per conversation. Only the vector and its content
-- fingerprint are stored here; the source of truth remains chat messages.
CREATE TABLE "conversation_memory_embeddings" (
    "conversation_id" INTEGER PRIMARY KEY REFERENCES "conversations" ("id") ON DELETE CASCADE,
    "model" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "vector" DOUBLE PRECISION[] NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "conversation_embedding_length" CHECK (cardinality("vector") BETWEEN 1 AND 4096)
);

COMMIT;
