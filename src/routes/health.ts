import type { FastifyPluginAsync } from "fastify";

export const healthRoutes: FastifyPluginAsync = async (app) => {
  app.get("/health", async () => ({
    ok: true,
    release: "planner-decisions",
    plannerConfigured: Boolean(process.env.OPENAI_API_KEY) && process.env.BUBBLE_EVENT_PLANNER !== "0",
  }));
};
