# CRM ValleyTech v3.5: bandeja de Instagram y etiquetas IA / persona (2026-12-23)

## v3.5.1 (2026-12-23): la IA del CRM para el bot de Instagram
- **IA sin asteriscos en Instagram.** `POST /api/v1/bot/ai/reply` acepta `format: "plain" | "whatsapp"`.
  - Por defecto depende del canal del chatbot: Instagram recibe texto plano y WhatsApp sigue con *negritas*.
  - Las reglas de la IA para Instagram le piden no usar Markdown y mandar al cliente a los botones (Planes, Demo, Asesor).
  - "Probar IA", en IA y conocimiento, también responde en el formato del canal.
- **Una sola base de conocimiento.** El bot de Instagram puede usar la IA y el conocimiento de otro chatbot del CRM, por ejemplo el ValleyTechBot de WhatsApp, si usa la API key de ese chatbot (`CRM_AI_API_KEY` en el bot).
- **Mensajes nativos de Instagram en la bandeja.** El bot ahora envía botones, carrusel y respuestas rápidas con `type: "instagram"`.
  - En la bandeja se ven como en Instagram: tarjetas, botones y chips.
  - La vista previa y el historial de la IA usan su texto.
- **Archivos:**
  - `src/ai/knowledge.js`
  - `src/http/routes/bot.routes.js`
  - `src/services/messaging.js`
  - `web/src/components/MessageBubble.jsx`
  - `web/src/styles.css`
- Sin migración. Redeploy de web y worker.

## Qué trae
- **Instagram en la misma bandeja que WhatsApp.**
  - Pestañas *Todos · WhatsApp · Instagram*, cada una con sus no leídos.
  - Llegan mensajes directos, respuestas rápidas, fotos, videos, audios, menciones y respuestas a historias, publicaciones y reels compartidos, reacciones ❤️, vistos, mensajes editados y eliminados.
  - Se ve la foto de perfil, el @usuario, los seguidores y si el cliente sigue a la cuenta.
- **Comentarios de Instagram.** Entran al chat de la persona como un mensaje "Comentó tu publicación", con dos botones: *Responder en público* y *Responder por DM*. Instagram permite una sola respuesta privada por comentario y hasta 7 días después.
- **Etiquetas de atención, como en Business Suite.** Se ven en la lista, en el hilo y en el panel del contacto:
  - **Respondido por la IA:** el chatbot respondió de último.
  - **Transferido por la IA:** el bot pidió una persona (`/handoff` o el motor nativo). Sale además un aviso naranja en el hilo hasta que alguien responda.
  - **Atendido por una persona:** respondió alguien del equipo, desde el CRM o desde la app (si la cuenta tiene "Responder desde la app pausa el bot").
  - Cada burbuja dice quién respondió: *IA · NombreDelBot*, el nombre de la persona o *Desde la app de Instagram*.
- **Mejoras de bandeja profesional:**
  - **Prioridad (⭐)** y filtro de prioridad.
  - **Esperando respuesta:** cuánto lleva el cliente sin respuesta. Se pone ámbar desde 15 min y rojo desde 1 h.
  - **Marcar como no leído.**
  - **Asignar esta conversación** debajo del nombre.
  - **Más filtros:** asignadas a mí, sin asignar, respondidas por la IA, atendidas por persona, pendientes, bot activo y cerradas.
  - Los contadores de "Transferidas por la IA" y "Prioridad" se actualizan en tiempo real.
- **Página nueva "Cuentas de Instagram"** (SuperAdmin):
  - Botón **Conectar Instagram**, con el inicio de sesión unificado de Meta.
  - Opción **Conectar manualmente**, con el token del panel de Meta.
  - **Diagnosticar** (token, webhooks activos, último evento) y **Reactivar webhooks**.
  - Las URLs para copiar en la app de Meta y los pasos en orden.
- **Chatbots de Instagram por el Bot Gateway.**
  - Al registrar un chatbot se elige el canal *Instagram* y la cuenta que atiende.
  - El bot recibe `message.received` y `comment.received`.
  - Responde con `type: text | interactive | image… | comment_reply | instagram`. Los botones y listas de WhatsApp se convierten solos en respuestas rápidas de Instagram.
  - Nuevo `POST /api/v1/bot/conversations/:id/typing`: muestra "escribiendo…" en Instagram y en WhatsApp desde el CRM.

## Cómo funciona por dentro
- **Webhook:** `POST /webhooks/instagram` y verificación `GET /webhooks/instagram`. También acepta Instagram por `/webhooks/meta` si la URL es la misma.
  - Verifica la firma con `META_APP_SECRET` (o `INSTAGRAM_APP_SECRET`), responde 200 y encola un trabajo por cuenta.
- **Procesador:** `src/instagram/inbound.js`.
  - Usa los mismos contactos, conversaciones y mensajes, con `channel = instagram`.
  - El mid de Instagram va en `wa_message_id`, que sirve de idempotencia.
  - Los adjuntos se descargan del CDN al llegar.
- **Envío:** `src/instagram/send.js` y `src/instagram/format.js`.
  - Se envía a `/{IG_ID}/messages` en graph.facebook.com (token del inicio de sesión unificado, no caduca) o en graph.instagram.com (token IGAA…, heredado).
  - Los textos de más de 1000 caracteres se parten.
  - Los adjuntos que sube el equipo salen por un enlace público firmado del CRM (`/api/media-public/:id/:firma`).
  - Instagram no tiene plantillas: fuera de las 24 h el CRM lo explica. Con `IG_HUMAN_AGENT=true` (función Human Agent aprobada), una persona puede responder hasta 7 días.
- **Conexión:** `src/instagram/connect.js`.
  - Flujo: `facebook.com/dialog/oauth` con `config_id` → `{PUBLIC_URL}/integrations/instagram/callback`.
  - Allí se cambia el code por el token (`oauth/access_token`), se leen las cuentas (`/me/assigned_instagram_accounts`) y se activan los webhooks (`/{IG_ID}/subscribed_apps`).
  - Si Meta rechaza `comments` (falta Acceso avanzado), reintenta solo con mensajería y avisa.
- Las cuentas de Instagram viven en `meta_integrations` con `channel = instagram`:
  - `phone_number_id` = ID de la cuenta.
  - `display_phone_number` = @usuario.
  - `waba_id` = `ig-<id>`.
- Números, plantillas, campañas, demos y estadísticas de Meta siguen siendo solo de WhatsApp.

## Migración `14_instagram`
- `meta_integrations`: `username`, `avatar_url`, `business_id`, `webhook_fields`.
- `contacts`: `avatar_url`, `profile`, `profile_at`.
- `conversations`: `attention`, `attention_at`, `priority` y un índice por canal.
- Los chats existentes arrancan con la etiqueta de quien respondió de último (bot → IA, agente → persona).

## Variables nuevas (servicio web y worker)
| Variable | Para qué |
|---|---|
| `META_IG_LOGIN_CONFIG_ID` | ID de la configuración del inicio de sesión unificado (paso 1 en Meta). Activa "Conectar Instagram". |
| `IG_WEBHOOK_VERIFY_TOKEN` | Opcional. Si no se pone, se usa `META_WEBHOOK_VERIFY_TOKEN`. |
| `INSTAGRAM_APP_SECRET` | Solo para cuentas con el inicio de sesión de Instagram (heredado). |
| `IG_API_VERSION` | Por defecto `v25.0`. |
| `IG_HUMAN_AGENT` | `true` cuando Meta apruebe Human Agent. |

## Archivos
- **Nuevos:**
  - `src/instagram/{graph,format,send,inbound,connect,diagnostics}.js`
  - `src/webhooks/instagram.routes.js`
  - `src/http/routes/instagram.routes.js`
  - `web/src/pages/Instagram.jsx`
  - `prisma/migrations/14_instagram`
- **Modificados:**
  - Esquema, `env`, app, rutas (bandeja, bots, media, admin, índice), procesadores de entrada y salida, mensajería, conversaciones, Bot Gateway y media.
  - Web: bandeja, burbujas, ui, iconos, layout, App, Chatbots, Contactos, Números, Plantillas, Campañas y estilos.

## Pruebas
- **Integración con Postgres y Redis reales y Meta simulada: 33 pruebas.**
  - Conexión por el inicio de sesión unificado.
  - Entrantes, perfil y despacho solo al bot de Instagram.
  - Respuestas rápidas.
  - Ecos propios y ajenos.
  - Vistos, reacciones y eliminados.
  - Etiquetas IA, persona y transferido.
  - Descarga de fotos.
  - Comentarios: público, privado y uno por comentario.
  - Webhook firmado.
  - API de la bandeja: filtros y contadores.
  - Cuentas y diagnóstico.
  - Adjuntos con enlace firmado.
- **Regresión de WhatsApp:** entrante, despacho y envío.
- **Punta a punta:** CRM → bot (gateway) → CRM.
- **Interfaz:** Playwright sin errores de JS en escritorio, móvil y modo oscuro.
