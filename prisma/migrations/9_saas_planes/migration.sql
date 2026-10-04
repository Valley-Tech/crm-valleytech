-- v3.0: SaaS — planes, checkouts (intención de compra desde el sitio), suscripciones por dueño y pagos (Wompi).
CREATE TABLE "plans" (
  "code" TEXT PRIMARY KEY,
  "name" TEXT NOT NULL,
  "tagline" TEXT,
  "price_cop" INTEGER NOT NULL,
  "setup_fee_cop" INTEGER NOT NULL DEFAULT 0,
  "trial_days" INTEGER NOT NULL DEFAULT 3,
  "limits" JSONB NOT NULL,
  "features" JSONB,
  "highlight" BOOLEAN NOT NULL DEFAULT false,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "checkouts" (
  "id" TEXT PRIMARY KEY,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "plan_code" TEXT NOT NULL REFERENCES "plans"("code"),
  "mode" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "reference" TEXT NOT NULL UNIQUE,
  "registration_token" TEXT NOT NULL UNIQUE,
  "business_name" TEXT NOT NULL,
  "contact_name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "phone" TEXT,
  "city" TEXT,
  "amount_cents" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'COP',
  "wompi_transaction_id" TEXT,
  "payment_source_id" INTEGER,
  "card_brand" TEXT,
  "card_last4" TEXT,
  "user_id" TEXT,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "checkouts_tenant_id_status_idx" ON "checkouts"("tenant_id", "status");
CREATE INDEX "checkouts_email_idx" ON "checkouts"("email");

CREATE TABLE "subscriptions" (
  "id" TEXT PRIMARY KEY,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "user_id" TEXT NOT NULL UNIQUE REFERENCES "users"("id") ON DELETE CASCADE,
  "plan_code" TEXT NOT NULL REFERENCES "plans"("code"),
  "status" TEXT NOT NULL DEFAULT 'trialing',
  "business_name" TEXT NOT NULL,
  "customer_email" TEXT NOT NULL,
  "customer_phone" TEXT,
  "trial_ends_at" TIMESTAMP(3),
  "current_period_start" TIMESTAMP(3) NOT NULL,
  "current_period_end" TIMESTAMP(3) NOT NULL,
  "grace_until" TIMESTAMP(3),
  "payment_source_id" INTEGER,
  "card_brand" TEXT,
  "card_last4" TEXT,
  "setup_fee_paid" BOOLEAN NOT NULL DEFAULT false,
  "cancel_at_period_end" BOOLEAN NOT NULL DEFAULT false,
  "last_charge_at" TIMESTAMP(3),
  "last_charge_error" TEXT,
  "charge_attempts" INTEGER NOT NULL DEFAULT 0,
  "onboarding" JSONB,
  "notes" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "subscriptions_tenant_id_status_idx" ON "subscriptions"("tenant_id", "status");
CREATE INDEX "subscriptions_current_period_end_idx" ON "subscriptions"("current_period_end");

CREATE TABLE "payments" (
  "id" TEXT PRIMARY KEY,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "subscription_id" TEXT REFERENCES "subscriptions"("id") ON DELETE SET NULL,
  "checkout_id" TEXT REFERENCES "checkouts"("id") ON DELETE SET NULL,
  "kind" TEXT NOT NULL,
  "reference" TEXT NOT NULL UNIQUE,
  "wompi_transaction_id" TEXT UNIQUE,
  "amount_cents" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'COP',
  "status" TEXT NOT NULL DEFAULT 'pending',
  "method" TEXT,
  "description" TEXT,
  "paid_at" TIMESTAMP(3),
  "raw" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "payments_tenant_id_created_at_idx" ON "payments"("tenant_id", "created_at");
CREATE INDEX "payments_subscription_id_idx" ON "payments"("subscription_id");

-- Planes iniciales (BMC ValleyTech, cobrados en COP; editables desde Configuración → Suscripciones).
INSERT INTO "plans" ("code","name","tagline","price_cop","setup_fee_cop","trial_days","limits","features","highlight","sort_order") VALUES
('starter','Starter','Para empezar a vender por WhatsApp sin perder pedidos',149000,249000,3,
 '{"numbers":1,"users":2,"bots":1,"contacts":2000,"conversationsPerMonth":1500,"ai":false,"campaigns":false,"channels":["whatsapp"]}',
 '["1 número de WhatsApp Business","1 chatbot con menús y catálogo","Bandeja compartida para 2 asesores","Hasta 2.000 contactos","Plantillas y respuestas rápidas","Onboarding personalizado (setup único)","Soporte por WhatsApp"]',
 false,1),
('growth','Growth','El plan de los negocios que ya venden todos los días',249000,249000,3,
 '{"numbers":2,"users":5,"bots":2,"contacts":10000,"conversationsPerMonth":6000,"ai":true,"campaigns":true,"channels":["whatsapp"]}',
 '["Hasta 2 números de WhatsApp","2 chatbots con IA entrenada con tu información","Bandeja para 5 asesores","Hasta 10.000 contactos","Campañas masivas con plantillas","Reporte mensual de pedidos y respuesta","Soporte prioritario"]',
 true,2),
('pro','Pro','Para equipos y varias sedes o marcas',449000,0,3,
 '{"numbers":5,"users":15,"bots":5,"contacts":50000,"conversationsPerMonth":25000,"ai":true,"campaigns":true,"channels":["whatsapp","instagram","messenger"]}',
 '["Hasta 5 números o marcas","5 chatbots con IA (Gemini o Claude)","Bandeja para 15 asesores","Hasta 50.000 contactos","Campañas, etiquetas y embudo","Instagram y Messenger (próximamente)","Gerente de cuenta y onboarding sin costo"]',
 false,3);
