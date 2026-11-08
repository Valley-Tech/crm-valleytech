# CRM ValleyTech v3.4: fallas de los chatbots, visibles en el CRM y analizadas con IA

## v3.4.4 (2026-11-08): carrusel de productos (error #131009)
- **Síntoma:** el carrusel de productos de BlackStationBot ("Quiero 3 salchipapas") llegaba a Meta y volvía con **#131009 "Parameter value is not valid"**.
- **Versión de la API:** los carruseles (`interactive.type = carousel`) salen ahora con la Graph API **v26.0** (`META_CAROUSEL_API_VERSION`), la versión con la que Meta documenta este mensaje. El resto sigue con `META_API_VERSION` (v23.0).
- **Respaldo automático:** si Meta rechaza el carrusel, el CRM manda en ese mismo momento la misma selección como **lista de productos con carrito** (`product_list`). El cliente siempre recibe los platos. Queda un **aviso** en Fallas (IA) con el código de Meta.
- **Bandeja:** los mensajes de productos muestran "🛍️ Carrusel · N productos", "🛍️ Ver producto" o "🛒 N productos".
- **Archivos:**
  - `src/config/env.js`
  - `src/whatsapp/graph.js` (`apiVersion` opcional)
  - `src/whatsapp/messages.js` (`carouselToProductList`)
  - `src/queues/processors/outboundMessage.js`
  - `web/src/components/MessageBubble.jsx`
- Sin migración. Redeploy de **web y worker**. Opcional: `META_CAROUSEL_API_VERSION` en Railway.
- **Pruebas:**
  - Carrusel rechazado (#131009) → sale como lista, el mensaje queda "enviado" con su contenido nuevo y el aviso se registra.
  - Carrusel aceptado → sale con v26.0.
  - Los demás mensajes siguen con v23.0.

## v3.4.1 (2026-11-06): Fallas solo para Administrador y SuperAdmin
- **Analítica → Fallas (IA)** ya no aparece para Dueño, Agente ni Lector. Los clientes del SaaS se registran como Dueño, así que no ven fallas técnicas.
- **Tarjetas de falla en la Bandeja:** también solo para Administrador y SuperAdmin.
- **API:** `/api/failures/*` y `/api/conversations/:id/failures` exigen Administrador (403 para los demás). Un Administrador con números asignados sigue viendo solo los suyos.
- **Tiempo real:** el evento `bot:failure` solo se envía a Administrador y SuperAdmin (salas `…:admin` en `src/realtime/io.js`, eventos con `adminOnly`).
- **Archivos:**
  - `src/http/routes/failures.routes.js`
  - `src/realtime/io.js`
  - `src/services/failures.js`
  - `web/src/pages/Analytics.jsx`
  - `web/src/pages/Inbox.jsx`
  - `README.md`
- Sin migración. Redeploy de **web y worker**.


Fecha: 2026-11-06

## El problema
Cuando un chatbot fallaba por algo distinto a un Flow o una plantilla, el error solo quedaba en el log de Railway y nadie en el CRM se enteraba de que un cliente se quedó sin respuesta.

Caso real, Samuelito:
- Un cliente llenó el **Flow de reserva** fuera del horario de atención.
- El bot se cayó con `TypeError: Cannot read properties of undefined (reading 'body')` en `messageHandler.js:133`.
- La **confirmación de la reserva** y la **ubicación** (`sendLocation`) nunca salieron.
- En la bandeja no apareció nada.

## La solución

### 1. Captura de fallas (5 orígenes)
| Origen | Cuándo | Dónde se captura |
|---|---|---|
| **Error en el código del chatbot** | Excepción del bot (TypeError, Loggro caído, Flow que no descifra…) | El bot la reporta con `POST /api/v1/bot/errors` (módulo `reportarFallas.js`) |
| **Meta no entregó el mensaje** | Meta rechazó el envío o lo marcó `failed` (24 h, plantilla, parámetros…) | `outboundMessage` (markFailed) y el webhook de estados |
| **El CRM rechazó el mensaje del chatbot** | Envío del bot con datos inválidos, sin conversación o con la ventana cerrada | `POST /api/v1/bot/messages` |
| **El chatbot no recibió el mensaje** | El servidor del bot está caído o responde 401/404/5xx/timeout, tras agotar los reintentos | `botDispatch` |
| **Error del motor nativo** | ValleyTechBot (dentro del CRM) falló atendiendo | `agent/orchestrator` |

Cada falla guarda:
- el **log/stack**;
- el **fragmento de código** donde falló (línea marcada con `>`);
- el **contexto**: qué paso hacía el bot y qué mensaje del cliente estaba atendiendo;
- el **mensaje que se debía enviar**, cuando lo hay.

Antes de guardarse, se ocultan tokens y claves (EAA…, Bearer, sk-ant, AIza, claves privadas).

**Agrupación:** las fallas repetidas se agrupan por una huella (mismo bot, origen, código, mensaje normalizado y línea del código). Una falla que pasa 30 veces es **un problema con 30 ocurrencias**. Si marcas una falla como resuelta y vuelve a pasar, **se reabre sola**.

### 2. En la bandeja
Dentro del chat del cliente aparece una **tarjeta roja**, en orden cronológico con los mensajes y en tiempo real. Muestra:
- chatbot, tipo y código, y archivo:línea;
- "Mensaje que no le llegó al cliente";
- **Ver log del error**;
- **Ver causa y solución (IA)**.

Los avisos (p. ej. ventana de 24 h) salen en ámbar.

### 3. Analítica → Fallas (IA)
Pestaña solo para Administrador y SuperAdmin (v3.4.1). Un Administrador con números asignados ve solo los suyos.

- **KPIs:** fallas, problemas abiertos, mensajes sin entregar, clientes afectados y chatbots con fallas.
- **Gráficas:** fallas por día, dónde fallan y por chatbot. Filtros de 24 h, 7 días o 30 días, y por chatbot.
- **Problemas detectados:** abiertos, resueltos, ignorados o todos.
- **Diagnóstico con IA** (Gemini; Claude cuando tenga clave):
  - Qué pasó, en lenguaje sencillo.
  - Causa raíz: archivo, línea y qué valor venía vacío.
  - Impacto.
  - **Cómo solucionarlo**, paso a paso.
  - **Código corregido**, con botón Copiar.
  - Para que no vuelva a pasar.
  - Gravedad (baja, media, alta o crítica) y responsable.
- El diagnóstico se genera solo al abrir la falla la primera vez y se guarda, para no gastar IA en cada visita. "Volver a analizar" lo regenera.
- **Sin IA o si la IA falla:** diagnóstico automático por reglas (códigos de Meta conocidos, servidor caído, error de código).
- **Acciones:** Ya lo resolví, Ignorar y Reabrir. Desde cada ocurrencia, "Abrir conversación".

### 4. Avisos y limpieza
- **Correo a ValleyTech** cuando aparece una falla **nueva**, máximo uno cada 10 min por chatbot.
- **Limpieza diaria:** se borran las fallas de más de 60 días.
- **Freno:** máximo 60 reportes por minuto por bot, para que un bucle de errores no llene la base de datos.

## Cambios en los chatbots (módulo `reportarFallas.js`)
Archivo nuevo `src/services/reportarFallas.js`, el mismo en todos los bots y también en `examples/reportarFallas.js`:
- Sin dependencias nuevas: usa axios.
- Usa las mismas variables `CRM_BASE_URL` y `CRM_API_KEY`. `CRM_REPORTAR_FALLAS=false` lo apaga.
- Nunca lanza ni frena al bot. El mismo error en ráfaga se reporta una vez cada 30 s.
- No duplica lo que el CRM ya registró (envíos que el CRM rechazó).

Puntos donde se conecta:
1. `app.js` → `instalarCapturaGlobal()`: promesas sin `catch` y excepciones no atrapadas. En una excepción no atrapada el bot se reinicia igual que antes, pero primero la reporta.
2. `webhookController.dispatch` → `catch`: el error de atender el mensaje, con el cliente, el wamid y lo que escribió.
3. `httpRequest/sendToWhatsApp.js` (modo espejo) → cuando **Meta rechaza un envío**, se reporta con el código de Meta y **el mensaje que no salió**.
4. Flow con endpoint (descifrar o armar pantalla) y evento de Wompi, donde existen.

**Samuelito, además:** la línea 133 de `messageHandler.js` ahora es `message?.text?.body?.toLowerCase().trim() ?? ''`. Con eso las respuestas de Flows, botones e imágenes fuera del horario ya no tumban el bot, y la confirmación de la reserva y la ubicación vuelven a salir.

**Mishabella y MerkCentro** (repos que no tengo):
1. Copia `examples/reportarFallas.js` en `src/services/`.
2. Agrega los puntos 1 a 3 de arriba con las mismas líneas (ver el parche de Samuelito).

## Archivos
- **Nuevos:**
  - `src/services/failures.js`
  - `src/analytics/failures.js`
  - `src/http/routes/failures.routes.js`
  - `web/src/components/Failures.jsx`
  - `prisma/migrations/13_fallas_chatbots/migration.sql`
  - `examples/reportarFallas.js`
- **Backend:**
  - `prisma/schema.prisma` (modelos `FailureGroup` y `FailureEvent`)
  - `src/http/routes/bot.routes.js` (`/errors` y la captura de rechazos)
  - `src/http/routes/index.js`
  - `src/queues/processors/outboundMessage.js`, `inboundEvent.js`, `botDispatch.js` y `maintenance.js`
  - `src/queues/index.js` (limpieza diaria)
  - `src/agent/orchestrator.js`
- **Frontend:**
  - `web/src/pages/Inbox.jsx`
  - `web/src/pages/Analytics.jsx`
  - `web/src/router.jsx` (los enlaces con `?tab=` ya funcionan)
  - `web/src/styles.css`
- **Con migración** (solo crea tablas, no toca las existentes): `npm run release`, que Railway corre en el deploy. Redeploy de **web y worker**.

## Pruebas
- **Esquema y migración:** Prisma (wasm) OK. La migración 13 se aplicó en Postgres 16 dos veces (es idempotente), con sus llaves foráneas.
- **Núcleo (13):**
  - huella y agrupación (números distintos, mismo grupo; otra línea, otro grupo);
  - reapertura de fallas resueltas;
  - ocultar tokens;
  - correo solo para fallas nuevas;
  - `recordFailure` nunca lanza;
  - análisis con IA (JSON en ```, caché);
  - análisis con reglas si la IA falla y sin IA;
  - limpieza de fallas viejas.
- **HTTP (12):**
  - `/bot/errors`: conversación por `to` y por wamid, 400 y 401, freno 429;
  - envío inválido → `send_rejected` con el mensaje pendiente;
  - 422 → aviso; `bot_paused` no es falla;
  - bandeja `/conversations/:id/failures`;
  - `/failures` exige Dueño;
  - el Dueño del número 1 no ve las fallas del número 2;
  - detalle, analizar y cambiar estado.
- **Reportero de punta a punta (5):**
  - el crash real de la línea 133 llega al CRM con el fragmento de código, el Flow del cliente y la conversación;
  - deduplicación en ráfaga;
  - error 131047 de Meta (modo espejo) con la ubicación que no salió;
  - no duplica rechazos del CRM;
  - con el CRM caído no lanza.
- **Bots:** LuxeNuit 19 + 3 OK y BlackStation 12 + variantes OK, tras el parche.
- **Frontend:** `vite build` OK. Capturas en escritorio y móvil de la bandeja (tarjetas de falla) y de Analítica → Fallas (KPIs, gráficas, lista y diagnóstico).
- `node verificar.mjs` OK.
