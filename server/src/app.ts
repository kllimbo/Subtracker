import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import type pg from 'pg';
import type { ServerConfig } from './config.js';
import type { Mailer } from './mail.js';
import { registerAuthRoutes } from './auth.js';
import { registerSyncRoutes } from './sync.js';
import { registerMediaRoutes } from './media.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface AppDeps {
  pool: pg.Pool;
  config: ServerConfig;
  mailer: Mailer;
}

export async function buildApp(deps: AppDeps) {
  const { pool, config } = deps;
  const app = Fastify({
    logger: { level: 'info' },
    bodyLimit: 512 * 1024,
  });

  await app.register(cookie);
  await app.register(rateLimit, { max: 120, timeWindow: '1 minute' });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');

    const origin = request.headers.origin;
    if (origin && config.allowedOrigins.has(origin)) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Access-Control-Allow-Credentials', 'true');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Content-Type');
      reply.header('Vary', 'Origin');
    }

    if (request.method === 'OPTIONS') {
      if (!origin || !config.allowedOrigins.has(origin)) {
        return reply.code(403).send({ error: 'origin_denied' });
      }
      return reply.code(204).send();
    }

    if (MUTATING_METHODS.has(request.method)) {
      if (!origin || !config.allowedOrigins.has(origin)) {
        return reply.code(403).send({ error: 'origin_denied' });
      }
    }
  });

  app.setErrorHandler((err, request, reply) => {
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: status === 429 ? 'rate_limited' : 'bad_request' });
    }
    request.log.error({ code: (err as { code?: string }).code || 'internal' }, 'request_failed');
    return reply.code(500).send({ error: 'internal_error' });
  });

  app.get('/api/health', async (_request, reply) => {
    try {
      await pool.query('SELECT 1');
      return reply.code(200).send({ ok: true, db: 'ok' });
    } catch {
      return reply.code(503).send({ ok: false, db: 'error' });
    }
  });

  registerAuthRoutes(app, deps);
  registerSyncRoutes(app, deps);
  registerMediaRoutes(app, deps);

  return app;
}
