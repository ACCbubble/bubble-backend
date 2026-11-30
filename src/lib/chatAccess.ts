import type { FastifyRequest } from "fastify";
import { prisma } from "./prisma.js";
import { isRevoked } from "./tokenRevocation.js";

export async function getOptionalViewer(request: FastifyRequest): Promise<number | undefined> {
  try {
    const user = await request.jwtVerify<{userId:number; jti?:string}>();
    if (user.jti && isRevoked(user.jti)) return undefined;
    return Number.isInteger(user.userId) && user.userId > 0 ? user.userId : undefined;
  } catch {
    return undefined;
  }
}

export const demoOwnerPhone = process.env.DEMO_OWNER_PHONE ?? "6199802813";

export async function getDemoGroupId(): Promise<number | undefined> {
  const configured = Number(process.env.DEMO_GROUP_ID);
  if (Number.isInteger(configured) && configured > 0) return configured;
  return (await prisma.group.findFirst({
    where: { name: "Demo", creator: { phone: demoOwnerPhone } }, orderBy: { id: "asc" }, select: { id: true },
  }))?.id;
}

export async function isGroupMember(groupId: number, userId: number): Promise<boolean> {
  return !!await prisma.groupMember.findUnique({
    where: { userId_groupId: { userId, groupId } }, select: { id: true },
  });
}
