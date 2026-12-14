import { z } from "zod";

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email());

export const loginRequest = z.object({
  orgSlug: z.string().trim().toLowerCase().min(1).max(48),
  email: emailSchema,
  password: z.string().min(1).max(200),
});

export const createOrgRequest = z.object({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .min(2)
    .max(48),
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

export const agentProfileRequest = z.object({
  instructions: z.string().trim().min(1).max(8000),
});

export const customerParams = z.object({
  customerId: z.uuid(),
});
