-- v3.3 · Nombres de usuario de WhatsApp y BSUID (ID de usuario con alcance de negocio).
-- Un cliente con @usuario puede escribir sin mostrar su número: Meta manda su BSUID.
ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "bsuid" TEXT;
ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "username" TEXT;
CREATE INDEX IF NOT EXISTS "contacts_tenant_id_bsuid_idx" ON "contacts"("tenant_id", "bsuid");

ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "bsuid" TEXT;
CREATE INDEX IF NOT EXISTS "conversations_bsuid_idx" ON "conversations"("bsuid");
