import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";
import { loadStaffUser, type StaffUser } from "./accounts.js";
import { HttpError } from "../http/http-error.js";
import { secretEqual } from "./secret-equal.js";
import { readPrincipal, type CustomerPrincipal, type StaffPrincipal } from "./token.js";

declare module "fastify" {
  interface FastifyRequest {
    principal: StaffPrincipal | CustomerPrincipal | null;
    staffUser: StaffUser | null;
  }
}

export function bindRequestContext(request: FastifyRequest, _reply: FastifyReply): void {
  request.principal = null;
  request.staffUser = null;
}

export function requirePlatformKey(expected: string | undefined): preHandlerHookHandler {
  return async (request) => {
    if (!expected) {
      request.log.error("PLATFORM_API_KEY is not set");
      throw new HttpError(401, "Platform key required");
    }
    const header = request.headers["x-platform-key"];
    const presented = typeof header === "string" ? header : "";
    if (!presented || !secretEqual(presented, expected)) {
      throw new HttpError(401, "Platform key required");
    }
  };
}

export function requireStaff(secret: string | undefined): preHandlerHookHandler {
  return async (request) => {
    const principal = principalFromRequest(request, secret);
    if (!principal || principal.kind !== "staff") {
      throw new HttpError(401, "Authentication required");
    }
    const user = await loadStaffUser(principal.userId, principal.orgId);
    if (!user) throw new HttpError(401, "Authentication required");
    request.principal = {
      kind: "staff",
      userId: user.id,
      orgId: user.orgId,
      role: user.role,
    };
    request.staffUser = user;
    request.log = request.log.child({ orgId: user.orgId, conversationId: null });
  };
}

export function requireAdmin(): preHandlerHookHandler {
  return async (request) => {
    const principal = request.principal;
    if (!principal || principal.kind !== "staff") {
      throw new HttpError(401, "Authentication required");
    }
    if (principal.role !== "admin") {
      throw new HttpError(403, "Admin role required");
    }
  };
}

export function requireCustomer(secret: string | undefined): preHandlerHookHandler {
  return async (request) => {
    const principal = principalFromRequest(request, secret);
    if (!principal || principal.kind !== "customer") {
      throw new HttpError(401, "Authentication required");
    }
    request.principal = principal;
    request.log = request.log.child({ orgId: principal.orgId, conversationId: null });
  };
}

export function customerPrincipal(request: FastifyRequest): CustomerPrincipal {
  const principal = request.principal;
  if (!principal || principal.kind !== "customer") {
    throw new HttpError(401, "Authentication required");
  }
  return principal;
}

export function staffPrincipal(request: FastifyRequest): StaffPrincipal {
  const principal = request.principal;
  if (!principal || principal.kind !== "staff") {
    throw new HttpError(401, "Authentication required");
  }
  return principal;
}

function principalFromRequest(request: FastifyRequest, secret: string | undefined) {
  if (!secret) {
    request.log.error("SESSION_SECRET is not set");
    throw new HttpError(500, "SESSION_SECRET is not set");
  }
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  if (!token) return null;
  return readPrincipal(token, secret);
}
