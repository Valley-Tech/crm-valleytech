-- v3.4 · Fallas de los chatbots: captura, agrupación y análisis con IA.
CREATE TABLE IF NOT EXISTS "failure_groups" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "bot_id" TEXT,
    "integration_id" TEXT,
    "fingerprint" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'error',
    "code" TEXT,
    "title" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'open',
    "resolved_at" TIMESTAMP(3),
    "analysis" JSONB,
    "analyzed_at" TIMESTAMP(3),
    "analyzed_count" INTEGER,
    CONSTRAINT "failure_groups_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "failure_groups_tenant_id_fingerprint_key" ON "failure_groups"("tenant_id", "fingerprint");
CREATE INDEX IF NOT EXISTS "failure_groups_tenant_id_last_seen_at_idx" ON "failure_groups"("tenant_id", "last_seen_at");
CREATE INDEX IF NOT EXISTS "failure_groups_tenant_id_status_idx" ON "failure_groups"("tenant_id", "status");

CREATE TABLE IF NOT EXISTS "failure_events" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "bot_id" TEXT,
    "integration_id" TEXT,
    "conversation_id" TEXT,
    "message_id" TEXT,
    "source" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'error',
    "code" TEXT,
    "title" TEXT NOT NULL,
    "detail" TEXT,
    "context" JSONB,
    "pending_message" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "failure_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "failure_events_conversation_id_created_at_idx" ON "failure_events"("conversation_id", "created_at");
CREATE INDEX IF NOT EXISTS "failure_events_tenant_id_created_at_idx" ON "failure_events"("tenant_id", "created_at");
CREATE INDEX IF NOT EXISTS "failure_events_group_id_created_at_idx" ON "failure_events"("group_id", "created_at");

DO $$ BEGIN
  ALTER TABLE "failure_groups" ADD CONSTRAINT "failure_groups_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "failure_groups" ADD CONSTRAINT "failure_groups_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bot_integrations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "failure_events" ADD CONSTRAINT "failure_events_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "failure_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
