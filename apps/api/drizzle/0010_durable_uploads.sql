ALTER TABLE "document_file" ADD COLUMN "content" bytea;
--> statement-breakpoint
ALTER TABLE "document_file" ADD CONSTRAINT "document_file_content_size" CHECK ("content" IS NULL OR octet_length("content") <= 5242880);
--> statement-breakpoint
ALTER TABLE "document_file" DROP CONSTRAINT "document_file_byte_size";
--> statement-breakpoint
ALTER TABLE "document_file" ADD CONSTRAINT "document_file_byte_size" CHECK ("byte_size" >= 0 AND "byte_size" <= 5242880);
--> statement-breakpoint
ALTER TABLE "support_ticket" ADD COLUMN "summary" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "message" ADD COLUMN "prompt_version" text;
--> statement-breakpoint
ALTER TABLE "agent_profile" ADD COLUMN "subtitle" text DEFAULT '' NOT NULL;
