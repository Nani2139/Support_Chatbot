ALTER TABLE "message" ADD COLUMN "activity" jsonb DEFAULT '{"tools":[],"orders":[]}'::jsonb NOT NULL;
