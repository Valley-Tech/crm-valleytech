import 'dotenv/config';
import { z } from 'zod';

/**
 * Validación de entorno que falla rápido y en bloque.
 *
 * El crash que veías en Railway (P1012: Environment variable not found:
 * DATABASE_URL) ocurría porque nadie comprobaba las variables antes de usarlas.
 * Aquí se validan todas de una vez y el proceso muere con la lista completa de
 * lo que falta, en vez de morir una variable a la vez.
 */

const base64Key = (label) =>
  z
    .string()
    .min(1, `${label} es obligatorio (genéralo con: npm run keygen)`)
    .refine((value) => {
      try {
        return Buffer.from(value, 'base64').length === 32;
      } catch {
        return false;
      }
    }, `${label} debe ser una clave de 32 bytes en base64 (npm run keygen)`);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  PUBLIC_URL: z.string().url().default('http://localhost:3000'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL es obligatorio'),
  REDIS_URL: z.string().min(1, 'REDIS_URL es obligatorio').default('redis://localhost:6379'),

  JWT_SECRET: base64Key('JWT_SECRET'),
  JWT_EXPIRES_IN: z.string().default('12h'),
  CREDENTIALS_ENCRYPTION_KEY: base64Key('CREDENTIALS_ENCRYPTION_KEY'),

  META_APP_ID: z.string().min(1, 'META_APP_ID es obligatorio'),
  META_APP_SECRET: z.string().min(1, 'META_APP_SECRET es obligatorio'),
  META_GRAPH_URL: z.string().url().default('https://graph.facebook.com'),
  META_API_VERSION: z.string().default('v23.0'),
  // Carrusel de productos interactivo (interactive.type = carousel): Meta lo documenta con versiones
  // recientes de la Graph API; los carruseles salen con esta versión aunque el resto use META_API_VERSION.
  META_CAROUSEL_API_VERSION: z.string().default('v26.0'),
  META_WEBHOOK_VERIFY_TOKEN: z.string().min(8, 'META_WEBHOOK_VERIFY_TOKEN debe tener al menos 8 caracteres'),
  META_EMBEDDED_SIGNUP_CONFIG_ID: z.string().optional().default(''),

  // --- Instagram (v3.5) --------------------------------------------------------
  // Configuración del "inicio de sesión unificado" (paso 1 de Instagram en la app de Meta).
  META_IG_LOGIN_CONFIG_ID: z.string().optional().default(''),
  // Versión de la Graph API para Instagram (mensajes, comentarios, perfiles).
  IG_API_VERSION: z.string().default('v25.0'),
  // Token de verificación del webhook de Instagram. Vacío = el mismo de WhatsApp (META_WEBHOOK_VERIFY_TOKEN).
  IG_WEBHOOK_VERIFY_TOKEN: z.string().optional().default(''),
  // Solo para cuentas conectadas con el inicio de sesión de Instagram (heredado): Meta firma
  // esos webhooks con la "clave secreta de la app de Instagram".
  INSTAGRAM_APP_SECRET: z.string().optional().default(''),
  // true cuando Meta apruebe la función "Human Agent": un humano puede responder hasta 7 días.
  IG_HUMAN_AGENT: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),

  // --- SaaS: sitio público, planes y cobros con Wompi ------------------------
  // URL del sitio público (valleytech-site en Railway): a ella vuelve Wompi tras el pago.
  SITE_URL: z.string().url().optional().default(''),
  // Tenant que recibe a los clientes del sitio (los nuevos dueños se crean dentro de él).
  SAAS_TENANT_SLUG: z.string().default('valleytech'),
  WOMPI_PUBLIC_KEY: z.string().optional().default(''),
  WOMPI_PRIVATE_KEY: z.string().optional().default(''),
  WOMPI_EVENTS_SECRET: z.string().optional().default(''),
  WOMPI_INTEGRITY_SECRET: z.string().optional().default(''),
  WOMPI_ENV: z.enum(['production', 'sandbox']).optional(),
  // Días de gracia tras un cobro fallido antes de suspender la cuenta.
  SUBSCRIPTION_GRACE_DAYS: z.coerce.number().int().min(0).default(5),
  // Correo transaccional (Brevo, API REST) y a quién avisar de cada nueva suscripción.
  BREVO_API_KEY: z.string().optional().default(''),
  MAIL_FROM_EMAIL: z.string().optional().default(''),
  MAIL_FROM_NAME: z.string().default('ValleyTech'),
  NOTIFY_EMAIL: z.string().optional().default(''),

  // --- Motor nativo (v3.2): Google Sheets para registrar pedidos ---------------
  // Cuenta de servicio de Google (las mismas variables que usan los bots) o el JSON completo.
  GOOGLE_CLIENT_EMAIL: z.string().optional().default(''),
  GOOGLE_PRIVATE_KEY: z.string().optional().default(''),
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().optional().default(''),

  // Almacenamiento de archivos (multimedia de los chats, archivos de conocimiento).
  // "local" solo sirve con UN servicio: en Railway web y worker son servicios
  // distintos con discos distintos, así que en producción usa S3.
  // Acepta las mismas variables que ya usan los bots: AWS_BUCKET_NAME, AWS_REGION,
  // AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (o las S3_* equivalentes). Si hay
  // bucket y STORAGE_DRIVER no está definido, se usa S3 automáticamente.
  STORAGE_DRIVER: z.enum(['local', 's3']).optional(),
  STORAGE_LOCAL_DIR: z.string().default('./storage'),
  S3_BUCKET: z.string().optional().default(''),
  AWS_BUCKET_NAME: z.string().optional().default(''),
  S3_REGION: z.string().optional().default(''),
  AWS_REGION: z.string().optional().default(''),
  S3_ACCESS_KEY_ID: z.string().optional().default(''),
  AWS_ACCESS_KEY_ID: z.string().optional().default(''),
  S3_SECRET_ACCESS_KEY: z.string().optional().default(''),
  AWS_SECRET_ACCESS_KEY: z.string().optional().default(''),
  // Carpeta dentro del bucket para todo lo del CRM (así convive con los comprobantes de los bots).
  S3_PREFIX: z.string().optional().default('crm/'),
  // Para Cloudflare R2, Backblaze B2, MinIO…: URL del endpoint compatible con S3.
  S3_ENDPOINT: z.string().optional().default(''),
  // Convertir notas de voz (ogg/opus) a mp3 si hay ffmpeg. "false" para desactivar.
  MEDIA_TRANSCODE_AUDIO: z.preprocess((v) => (v === undefined || v === '' ? true : String(v) !== 'false'), z.boolean()).default(true),

  // IA de los chatbots (Gemini). Sin clave, la sección "IA y conocimiento" avisa y no funciona.
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().optional().default('gemini-3.8-flash'),
  // Claude (Anthropic) como proveedor alternativo de IA por chatbot.
  ANTHROPIC_API_KEY: z.string().optional().default(''),
  CLAUDE_MODEL: z.string().optional().default('claude-haiku-4-5-20251001'),
  // Solo si la clave de Anthropic es de organización/usuario (sk-ant-usr-…): id del workspace (wrkspc_…) que exige la API.
  ANTHROPIC_WORKSPACE_ID: z.string().optional().default(''),
  // Proveedor por defecto para lo que no es de un chatbot concreto (demos, analítica). Vacío = Gemini si hay clave, si no Claude.
  AI_DEFAULT_PROVIDER: z.enum(['gemini', 'claude']).optional(),

  BOT_PAUSE_MINUTES: z.coerce.number().int().positive().default(30),
  OUTBOUND_RATE_PER_SECOND: z.coerce.number().int().positive().default(20),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((issue) => `  • ${issue.path.join('.') || '(raíz)'}: ${issue.message}`)
    .join('\n');

  console.error(
    [
      '',
      '════════════════════════════════════════════════════════════',
      ' No se puede arrancar: faltan o son inválidas estas variables',
      '════════════════════════════════════════════════════════════',
      issues,
      '',
      ' Copia .env.example a .env y complétalo. Para las claves:',
      '   npm run keygen',
      '',
    ].join('\n')
  );
  process.exit(1);
}

const env = parsed.data;

// Unifica S3_* y AWS_* (los bots ya usan AWS_*): gana la S3_* si están las dos.
if (!env.WOMPI_ENV) env.WOMPI_ENV = env.WOMPI_PUBLIC_KEY.startsWith('pub_test') ? 'sandbox' : 'production';
if (!env.SITE_URL) env.SITE_URL = env.PUBLIC_URL;
env.S3_BUCKET = env.S3_BUCKET || env.AWS_BUCKET_NAME;
env.S3_REGION = env.S3_REGION || env.AWS_REGION;
env.S3_ACCESS_KEY_ID = env.S3_ACCESS_KEY_ID || env.AWS_ACCESS_KEY_ID;
env.S3_SECRET_ACCESS_KEY = env.S3_SECRET_ACCESS_KEY || env.AWS_SECRET_ACCESS_KEY;
if (!env.STORAGE_DRIVER) env.STORAGE_DRIVER = env.S3_BUCKET ? 's3' : 'local';
env.S3_PREFIX = String(env.S3_PREFIX ?? '').replace(/^\/+/, '');
if (env.S3_PREFIX && !env.S3_PREFIX.endsWith('/')) env.S3_PREFIX += '/';

if (env.STORAGE_DRIVER === 's3' && !env.S3_BUCKET) {
  console.error('STORAGE_DRIVER=s3 requiere el bucket (S3_BUCKET o AWS_BUCKET_NAME), la región y las credenciales.');
  process.exit(1);
}

export const isProduction = env.NODE_ENV === 'production';

export default env;
