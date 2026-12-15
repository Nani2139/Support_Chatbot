ALTER TABLE "agent_profile" ADD COLUMN "assistant_name" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_profile" ADD COLUMN "greeting" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_profile" ADD COLUMN "tone" text DEFAULT '' NOT NULL;
