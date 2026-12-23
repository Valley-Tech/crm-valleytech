-- v3.5 · Bandeja de Instagram (inicio de sesión unificado) y etiquetas de atención IA / humano.

-- Cuentas de Instagram conectadas (reutilizan meta_integrations con channel = 'instagram').
ALTER TABLE "meta_integrations" ADD COLUMN IF NOT EXISTS "username" TEXT;
ALTER TABLE "meta_integrations" ADD COLUMN IF NOT EXISTS "avatar_url" TEXT;
ALTER TABLE "meta_integrations" ADD COLUMN IF NOT EXISTS "business_id" TEXT;
ALTER TABLE "meta_integrations" ADD COLUMN IF NOT EXISTS "webhook_fields" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Perfil del cliente de Instagram (foto, seguidores, si sigue a la cuenta…).
ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "avatar_url" TEXT;
ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "profile" JSONB;
ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "profile_at" TIMESTAMP(3);

-- Quién atiende el chat (ai | handoff | human) y chats prioritarios.
ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "attention" TEXT;
ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "attention_at" TIMESTAMP(3);
ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "priority" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS "conversations_tenant_id_channel_last_message_at_idx" ON "conversations"("tenant_id", "channel", "last_message_at");

-- Los chats existentes arrancan con la etiqueta de quien respondió de último.
UPDATE "conversations" c SET "attention" = CASE m."source"
    WHEN 'bot' THEN 'ai'
    WHEN 'agent' THEN 'human'
    WHEN 'smb_echo' THEN 'human'
  END,
  "attention_at" = m."created_at"
FROM (
  SELECT DISTINCT ON ("conversation_id") "conversation_id", "source", "created_at"
  FROM "messages"
  WHERE "direction" = 'outbound' AND "source" IN ('bot', 'agent', 'smb_echo')
  ORDER BY "conversation_id", "created_at" DESC
) m
WHERE m."conversation_id" = c."id" AND c."attention" IS NULL;
