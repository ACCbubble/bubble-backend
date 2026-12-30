import { FastifyRequest, FastifyReply } from "fastify";

// Typed JWT payload — makes request.user available on all routes after jwtVerify()
declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { userId: number; name: string; jti: string; guest?: boolean };
    user: { userId: number; name: string; jti: string; guest?: boolean };
  }
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}
