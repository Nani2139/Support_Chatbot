import { createHmac } from "node:crypto";
import { z } from "zod";
import { secretEqual } from "./secret-equal.js";

const STAFF_TTL_SECONDS = 12 * 60 * 60;
const CUSTOMER_TTL_SECONDS = 24 * 60 * 60;

const uuidSchema = z.uuid();

const staffClaims = z.object({
  v: z.literal(1),
  kind: z.literal("staff"),
  sub: uuidSchema,
  orgId: uuidSchema,
  role: z.enum(["admin", "member"]),
  exp: z.number().int(),
});

const customerClaims = z.object({
  v: z.literal(1),
  kind: z.literal("customer"),
  sub: uuidSchema,
  orgId: uuidSchema,
  guest: z.boolean(),
  exp: z.number().int(),
});

export interface StaffPrincipal {
  kind: "staff";
  userId: string;
  orgId: string;
  role: "admin" | "member";
}

export interface CustomerPrincipal {
  kind: "customer";
  customerId: string;
  orgId: string;
  guest: boolean;
}

export type Principal = StaffPrincipal | CustomerPrincipal;

export function signStaffToken(
  input: { userId: string; orgId: string; role: StaffPrincipal["role"] },
  secret: string,
  nowMs = Date.now(),
): string {
  return sign(
    {
      v: 1,
      kind: "staff",
      sub: input.userId,
      orgId: input.orgId,
      role: input.role,
      exp: expiry(nowMs, STAFF_TTL_SECONDS),
    },
    secret,
  );
}

export function signCustomerToken(
  input: { customerId: string; orgId: string; guest: boolean },
  secret: string,
  nowMs = Date.now(),
): string {
  return sign(
    {
      v: 1,
      kind: "customer",
      sub: input.customerId,
      orgId: input.orgId,
      guest: input.guest,
      exp: expiry(nowMs, CUSTOMER_TTL_SECONDS),
    },
    secret,
  );
}

export function readPrincipal(token: string, secret: string, nowMs = Date.now()): Principal | null {
  const payload = verifiedPayload(token, secret);
  if (payload === null) return null;
  const nowSeconds = Math.floor(nowMs / 1000);
  const staff = staffClaims.safeParse(payload);
  if (staff.success) {
    if (staff.data.exp <= nowSeconds) return null;
    return {
      kind: "staff",
      userId: staff.data.sub,
      orgId: staff.data.orgId,
      role: staff.data.role,
    };
  }
  const customer = customerClaims.safeParse(payload);
  if (customer.success) {
    if (customer.data.exp <= nowSeconds) return null;
    return {
      kind: "customer",
      customerId: customer.data.sub,
      orgId: customer.data.orgId,
      guest: customer.data.guest,
    };
  }
  return null;
}

function sign(claims: unknown, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `v1.${payload}.${signature}`;
}

function verifiedPayload(token: string, secret: string): unknown {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const payload = parts[1];
  const signature = parts[2];
  if (!payload || !signature) return null;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  if (!secretEqual(signature, expected)) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

function expiry(nowMs: number, ttlSeconds: number): number {
  return Math.floor(nowMs / 1000) + ttlSeconds;
}
