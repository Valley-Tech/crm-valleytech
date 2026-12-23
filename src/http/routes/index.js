import { Router } from 'express';
import publicRoutes from './public.routes.js';
import authRoutes from './auth.routes.js';
import mediaRoutes from './media.routes.js';
import botRoutes from './bot.routes.js';
import conversationRoutes from './conversations.routes.js';
import templateRoutes from './templates.routes.js';
import quickReplyRoutes from './quickReplies.routes.js';
import metricsRoutes from './metrics.routes.js';
import campaignRoutes from './campaigns.routes.js';
import adminRoutes from './admin.routes.js';
import usersRoutes from './users.routes.js';
import knowledgeRoutes from './knowledge.routes.js';
import saasRoutes from './saas.routes.js';
import billingRoutes from './billing.routes.js';
import demoRoutes from './demo.routes.js';
import analyticsRoutes from './analytics.routes.js';
import agentRoutes from './agent.routes.js';
import failuresRoutes from './failures.routes.js';
import instagramRoutes from './instagram.routes.js';

const router = Router();

/**
 * El orden importa: los routers con router.use(requireAuth) aplican su
 * autenticación a TODO lo que pase por /api, así que las rutas públicas y las
 * que se autentican de otra forma (bots por X-Bot-Key, media por ?token=)
 * van primero.
 */
router.use(publicRoutes);
// SaaS (sitio público): planes, checkouts, registro tras el pago y webhook de Wompi. Sin login.
router.use(saasRoutes);
router.use('/api/v1/bot', botRoutes);
router.use('/api', authRoutes);
router.use('/api', mediaRoutes);
router.use('/api', conversationRoutes);
router.use('/api', templateRoutes);
router.use('/api', quickReplyRoutes);
router.use('/api', metricsRoutes);
router.use('/api', campaignRoutes);
router.use('/api', usersRoutes);
// Suscripción del cliente y Suscripciones del SuperAdmin. Va bajo /api: su requireAuth solo aplica a la API.
router.use('/api', billingRoutes);
router.use('/api', demoRoutes);
router.use('/api', analyticsRoutes);
// Fallas de los chatbots (v3.4): bandeja + Analítica → Fallas.
router.use('/api', failuresRoutes);
// Motor nativo / Agente IA (v3.2): su gate de /bots es el mismo que el de conocimiento.
router.use('/api', agentRoutes);
// Cuentas de Instagram (v3.5): conectar, diagnosticar, desconectar.
router.use('/api', instagramRoutes);
// Antes del router de administración: este exige superadmin a todo lo que pase por él.
router.use('/api', knowledgeRoutes);
router.use('/api', adminRoutes);

export default router;
