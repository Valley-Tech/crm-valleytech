-- v3.2: motor nativo del CRM con IA vigilante (agente con herramientas), pedidos y trazas.
ALTER TABLE "bot_integrations"
  ADD COLUMN "engine" TEXT NOT NULL DEFAULT 'external',
  ADD COLUMN "agent_config" JSONB,
  ADD COLUMN "flow_private_key_enc" TEXT,
  ADD COLUMN "flow_passphrase_enc" TEXT;

CREATE TABLE "agent_orders" (
  "id" TEXT PRIMARY KEY,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "bot_id" TEXT NOT NULL REFERENCES "bot_integrations"("id") ON DELETE CASCADE,
  "conversation_id" TEXT NOT NULL,
  "contact_id" TEXT,
  "code" TEXT NOT NULL,
  "reference" TEXT NOT NULL UNIQUE,
  "source" TEXT NOT NULL DEFAULT 'catalog',
  "items" JSONB NOT NULL,
  "items_text" TEXT NOT NULL,
  "subtotal" INTEGER NOT NULL DEFAULT 0,
  "delivery" INTEGER NOT NULL DEFAULT 0,
  "total" INTEGER NOT NULL DEFAULT 0,
  "customer" JSONB,
  "payment_method" TEXT,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "payment_url" TEXT,
  "wompi_transaction_id" TEXT,
  "sheet" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "agent_orders_tenant_id_bot_id_created_at_idx" ON "agent_orders"("tenant_id", "bot_id", "created_at");
CREATE INDEX "agent_orders_conversation_id_created_at_idx" ON "agent_orders"("conversation_id", "created_at");

CREATE TABLE "agent_traces" (
  "id" TEXT PRIMARY KEY,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "bot_id" TEXT NOT NULL REFERENCES "bot_integrations"("id") ON DELETE CASCADE,
  "conversation_id" TEXT NOT NULL,
  "message_id" TEXT,
  "kind" TEXT NOT NULL,
  "input" TEXT,
  "decision" TEXT NOT NULL,
  "tools" JSONB,
  "replies" INTEGER NOT NULL DEFAULT 0,
  "model" TEXT,
  "tokens_in" INTEGER,
  "tokens_out" INTEGER,
  "ms" INTEGER,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "agent_traces_conversation_id_created_at_idx" ON "agent_traces"("conversation_id", "created_at");
CREATE INDEX "agent_traces_tenant_id_bot_id_created_at_idx" ON "agent_traces"("tenant_id", "bot_id", "created_at");
