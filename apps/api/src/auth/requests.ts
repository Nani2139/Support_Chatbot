import { z } from "zod";

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email());

export const loginRequest = z.object({
  orgSlug: z.string().trim().toLowerCase().min(1).max(48),
  email: emailSchema,
  password: z.string().min(1).max(200),
});

export const staffLoginRequest = z.object({
  orgSlug: z.string().trim().toLowerCase().min(1).max(48).optional(),
  email: emailSchema,
  password: z.string().min(1).max(200),
});

export const publicOrgParams = z.object({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .min(2)
    .max(48),
});

export const createOrgRequest = z.object({
  name: z.string().trim().min(1).max(120),
  adminEmail: emailSchema,
  adminPassword: z.string().min(8).max(200),
});

export const chatSessionRequest = z.object({
  widgetKey: z.string().trim().min(8).max(200),
  email: emailSchema.optional(),
  signature: z.string().trim().min(1).max(500).optional(),
});

export const demoSignRequest = z.object({
  orgSlug: z.string().trim().toLowerCase().min(1).max(48),
  email: emailSchema,
});

export const agentCapabilitiesRequest = z.object({
  search: z.boolean(),
  customer: z.boolean(),
  orders: z.boolean(),
  tickets: z.boolean(),
  handoff: z.boolean(),
});

export const agentDraftRequest = z.object({
  kind: z.enum(["instructions", "starters"]),
  instructions: z.string().trim().max(8000).optional(),
});

export const agentProfileRequest = z.object({
  instructions: z.string().trim().min(1).max(8000),
  capabilities: agentCapabilitiesRequest.optional(),
  name: z.string().trim().max(80).optional(),
  greeting: z.string().trim().max(400).optional(),
  subtitle: z.string().trim().max(160).optional(),
  tone: z.string().trim().max(80).optional(),
  starters: z.array(z.string().trim().min(1).max(120)).max(3).optional(),
});

export const customerParams = z.object({
  customerId: z.uuid(),
});

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const appearanceRequest = z.object({
  mainColor: hexColor,
  highlightColor: hexColor,
  theme: z.enum(["light", "dark"]),
  logoDataUrl: z.string().max(700_000).startsWith("data:image/").nullable(),
});
