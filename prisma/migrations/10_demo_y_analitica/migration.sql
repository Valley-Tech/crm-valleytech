-- v3.1: chatbot demo del SaaS y analítica de negocio (insights de conversaciones).
CREATE TABLE "demo_bots" (
  "id" TEXT PRIMARY KEY,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "subscription_id" TEXT NOT NULL UNIQUE REFERENCES "subscriptions"("id") ON DELETE CASCADE,
  "user_id" TEXT NOT NULL,
  "vertical" TEXT NOT NULL,
  "business_name" TEXT NOT NULL,
  "owner_phone" TEXT NOT NULL,
  "profile" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'active',
  "active_until" TIMESTAMP(3) NOT NULL,
  "last_inbound_at" TIMESTAMP(3),
  "stats" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "demo_bots_tenant_id_owner_phone_idx" ON "demo_bots"("tenant_id", "owner_phone");

CREATE TABLE "conversation_insights" (
  "id" TEXT PRIMARY KEY,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "conversation_id" TEXT NOT NULL UNIQUE,
  "integration_id" TEXT,
  "sentiment" INTEGER,
  "intent" TEXT,
  "outcome" TEXT,
  "topics" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "products" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "unanswered" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "summary" TEXT,
  "messages_seen" INTEGER NOT NULL DEFAULT 0,
  "last_message_at" TIMESTAMP(3),
  "model" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "conversation_insights_tenant_id_integration_id_updated_at_idx" ON "conversation_insights"("tenant_id", "integration_id", "updated_at");
