ALTER TABLE "support_ticket" ADD COLUMN "ticket_number" text;--> statement-breakpoint
WITH numbered AS (
  SELECT id, org_id, row_number() OVER (PARTITION BY org_id ORDER BY created_at, id) AS n
  FROM support_ticket
)
UPDATE support_ticket AS ticket
SET ticket_number = 'TCK-' || lpad(numbered.n::text, 6, '0')
FROM numbered
WHERE ticket.id = numbered.id;--> statement-breakpoint
INSERT INTO org_counter (org_id, name, value)
SELECT org_id, 'ticket', count(*)::bigint
FROM support_ticket
GROUP BY org_id
ON CONFLICT (org_id, name) DO UPDATE
SET value = GREATEST(org_counter.value, EXCLUDED.value);--> statement-breakpoint
ALTER TABLE "support_ticket" ALTER COLUMN "ticket_number" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "support_ticket_org_number" ON "support_ticket" USING btree ("org_id","ticket_number");
