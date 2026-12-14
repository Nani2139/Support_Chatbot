ALTER TABLE "conversation" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "conversation" ADD COLUMN "summary_until_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation" ADD CONSTRAINT "conversation_summary_until_seq" CHECK ("conversation"."summary_until_seq" >= 0);