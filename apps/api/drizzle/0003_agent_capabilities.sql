ALTER TABLE "agent_profile" ADD COLUMN "capabilities" jsonb DEFAULT '{"search":true,"customer":true,"orders":true,"tickets":true,"handoff":true}'::jsonb NOT NULL;
