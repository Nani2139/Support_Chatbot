ALTER TABLE "message" ADD COLUMN "citations" jsonb DEFAULT '[]'::jsonb NOT NULL;
