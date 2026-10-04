import prisma from '../lib/prisma.js';
import { badRequest } from '../lib/errors.js';
import { encryptSecret } from '../lib/crypto.js';
import { recordAudit } from './audit.js';
import { exchangeCodeForToken, debugToken, subscribeAppToWaba, getPhoneNumber } from '../whatsapp/embeddedSignup.js';

/**
 * Registro insertado de Meta (Embedded Signup): intercambia el código del
 * diálogo por un token, suscribe la app a la WABA y guarda el número.
 * Lo usan el SuperAdmin (Números de WhatsApp) y el onboarding de los clientes
 * del SaaS (que además quedan asignados automáticamente a su número).
 */
export async function connectEmbeddedSignup({ tenantId, actorUserId, code, wabaId: wabaIdInput, phoneNumberId, coexistence = false }) {
  const tokenResponse = await exchangeCodeForToken(code);
  const accessToken = tokenResponse?.access_token;
  if (!accessToken) throw badRequest('Meta no devolvió un access token para ese código');

  const info = await debugToken(accessToken);
  const wabaId = wabaIdInput ?? info?.granular_scopes?.find((scope) => scope.scope === 'whatsapp_business_management')?.target_ids?.[0];
  if (!wabaId) throw badRequest('No se pudo determinar la WABA del cliente');
  if (!phoneNumberId) throw badRequest('Falta phoneNumberId');

  await subscribeAppToWaba(wabaId, accessToken);
  const phone = await getPhoneNumber(phoneNumberId, accessToken);

  const data = {
    tenantId,
    wabaId,
    accessTokenEnc: encryptSecret(accessToken),
    displayPhoneNumber: phone?.display_phone_number ?? '',
    verifiedName: phone?.verified_name ?? null,
    qualityRating: phone?.quality_rating ?? null,
    messagingTier: phone?.messaging_limit_tier ?? null,
    active: true,
    isCoexistence: coexistence,
    syncStatus: coexistence ? 'pending' : 'not_applicable',
    onboardingMethod: 'embedded_signup',
  };
  const integration = await prisma.metaIntegration.upsert({
    where: { phoneNumberId },
    update: data,
    create: { ...data, phoneNumberId },
  });

  await recordAudit({
    tenantId,
    actorUserId,
    action: 'integration.create',
    entity: 'meta_integration',
    entityId: integration.id,
    metadata: { phoneNumberId, method: 'embedded_signup' },
  });
  return integration;
}
