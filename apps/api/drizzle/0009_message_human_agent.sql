ALTER TABLE "message" DROP CONSTRAINT "message_role";
--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_role" CHECK ("message"."role" in ('user', 'assistant', 'system', 'human-agent'));
