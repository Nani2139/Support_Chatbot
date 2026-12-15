ALTER TABLE "agent_profile" ADD COLUMN "starters" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
UPDATE "agent_profile" AS profile
SET "starters" = '["What''s the return window?","Where is my order?","Is my product under warranty?"]'::jsonb
FROM "org"
WHERE profile.org_id = org.id AND org.slug = 'shopsetu';
--> statement-breakpoint
UPDATE "agent_profile" AS profile
SET "starters" = '["What''s the exchange window?","How do I find my size?","How should I care for the fabric?"]'::jsonb
FROM "org"
WHERE profile.org_id = org.id AND org.slug = 'swadesh-threads';
--> statement-breakpoint
UPDATE "agent_profile" AS profile
SET "starters" = jsonb_build_array(
  'What can ' || org.name || ' help me with?',
  'Where is my order?',
  'How do I contact ' || org.name || '?'
)
FROM "org"
WHERE profile.org_id = org.id AND profile.starters = '[]'::jsonb;
