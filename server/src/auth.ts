import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { ServerConfig } from './config.js';
import type { Mailer } from './mail.js';
import {
  SESSION_COOKIE,
  cleanDeviceLabel,
  clearSessionCookie,
  createRequireAuth,
  createSessionExpiry,
  hashPassword,
  normalizeEmail,
  randomToken,
  setSessionCookie,
  sha256,
  validatePassword,
  verifyDummyPassword,
  verifyPassword,
} from './security.js';

const VERIFY_TTL_MS = 24 * 3_600_000;
const RESET_TTL_MS = 3_600_000;

export interface AuthDeps {
  pool: pg.Pool;
  config: ServerConfig;
  mailer: Mailer;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

export function registerAuthRoutes(app: FastifyInstance, { pool, config, mailer }: AuthDeps): void {
  const requireAuth = createRequireAuth(pool);

  app.post(
    '/api/auth/register',
    { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = isRecord(request.body) ? request.body : null;
      const email = normalizeEmail(body?.email);
      const password = validatePassword(body?.password);
      if (!email || !password) return reply.code(400).send({ error: 'invalid_credentials_format' });

      const userId = randomUUID();
      const sessionId = randomUUID();
      const sessionToken = randomToken();
      const verifyToken = randomToken();
      const passwordHash = await hashPassword(password);
      const deviceLabel = cleanDeviceLabel(body?.deviceLabel);

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)',
          [userId, email, passwordHash],
        );
        await client.query('INSERT INTO account_state (user_id) VALUES ($1)', [userId]);
        await client.query(
          `INSERT INTO email_tokens (id, user_id, kind, token_hash, expires_at)
           VALUES ($1, $2, 'verify', $3, $4)`,
          [randomUUID(), userId, sha256(verifyToken), new Date(Date.now() + VERIFY_TTL_MS)],
        );
        await client.query(
          `INSERT INTO sessions (id, user_id, token_hash, device_label, expires_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [sessionId, userId, sha256(sessionToken), deviceLabel, createSessionExpiry()],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        const code = (err as { code?: string })?.code;
        if (code === '23505') return reply.code(409).send({ error: 'email_exists' });
        throw err;
      } finally {
        client.release();
      }

      try {
        await mailer.sendVerification(email, verifyToken);
      } catch {
        request.log.warn('verification_mail_failed');
      }

      setSessionCookie(reply, sessionToken, config);
      return reply.code(201).send({
        user: { id: userId, email, emailVerified: false },
        sessionId,
      });
    },
  );

  app.post(
    '/api/auth/login',
    { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = isRecord(request.body) ? request.body : null;
      const email = normalizeEmail(body?.email);
      const password = validatePassword(body?.password);
      if (!email || !password) return reply.code(400).send({ error: 'invalid_credentials_format' });

      const userResult = await pool.query<{
        id: string;
        email: string;
        password_hash: string;
        email_verified_at: Date | null;
      }>('SELECT id, email, password_hash, email_verified_at FROM users WHERE email = $1', [email]);
      const user = userResult.rows[0];
      if (!user) {
        await verifyDummyPassword(password);
        return reply.code(401).send({ error: 'invalid_credentials' });
      }
      if (!(await verifyPassword(user.password_hash, password))) {
        return reply.code(401).send({ error: 'invalid_credentials' });
      }

      const sessionId = randomUUID();
      const sessionToken = randomToken();
      await pool.query(
        `INSERT INTO sessions (id, user_id, token_hash, device_label, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          sessionId,
          user.id,
          sha256(sessionToken),
          cleanDeviceLabel(body?.deviceLabel),
          createSessionExpiry(),
        ],
      );

      setSessionCookie(reply, sessionToken, config);
      return reply.code(200).send({
        user: { id: user.id, email: user.email, emailVerified: user.email_verified_at !== null },
        sessionId,
      });
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const token = request.cookies?.[SESSION_COOKIE];
    if (token && /^[a-f0-9]{64}$/.test(token)) {
      await pool.query(
        'UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
        [sha256(token)],
      );
    }
    clearSessionCookie(reply, config);
    return reply.code(204).send();
  });

  app.get('/api/auth/me', { preHandler: requireAuth }, async (request, reply) => {
    const auth = request.auth!;
    const stateResult = await pool.query<{ seq: string }>(
      'SELECT seq FROM account_state WHERE user_id = $1',
      [auth.userId],
    );
    const seq = Number(stateResult.rows[0]?.seq ?? 0);
    return reply.code(200).send({
      user: { id: auth.userId, email: auth.email, emailVerified: auth.emailVerified },
      sessionId: auth.sessionId,
      seq,
    });
  });

  app.post(
    '/api/auth/verify-email',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = isRecord(request.body) ? request.body : null;
      const token = typeof body?.token === 'string' ? body.token.trim() : '';
      if (!/^[a-f0-9]{64}$/.test(token)) return reply.code(400).send({ error: 'invalid_token' });

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tokenResult = await client.query<{ id: string; user_id: string }>(
          `UPDATE email_tokens
           SET used_at = now()
           WHERE token_hash = $1
             AND kind = 'verify'
             AND used_at IS NULL
             AND expires_at > now()
           RETURNING id, user_id`,
          [sha256(token)],
        );
        const row = tokenResult.rows[0];
        if (!row) {
          await client.query('ROLLBACK');
          return reply.code(400).send({ error: 'invalid_or_expired_token' });
        }
        await client.query(
          'UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1',
          [row.user_id],
        );
        await client.query('COMMIT');
        return reply.code(200).send({ ok: true });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  app.post(
    '/api/auth/request-reset',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = isRecord(request.body) ? request.body : null;
      const email = normalizeEmail(body?.email);
      if (!email) return reply.code(400).send({ error: 'invalid_email' });

      const userResult = await pool.query<{ id: string }>(
        'SELECT id FROM users WHERE email = $1',
        [email],
      );
      const user = userResult.rows[0];
      if (user) {
        const resetToken = randomToken();
        await pool.query(
          `INSERT INTO email_tokens (id, user_id, kind, token_hash, expires_at)
           VALUES ($1, $2, 'reset', $3, $4)`,
          [randomUUID(), user.id, sha256(resetToken), new Date(Date.now() + RESET_TTL_MS)],
        );
        try {
          await mailer.sendPasswordReset(email, resetToken);
        } catch {
          request.log.warn('reset_mail_failed');
        }
      }
      // Always respond 200 to avoid disclosing whether the email exists.
      return reply.code(200).send({ ok: true });
    },
  );

  app.post(
    '/api/auth/reset-password',
    { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = isRecord(request.body) ? request.body : null;
      const token = typeof body?.token === 'string' ? body.token.trim() : '';
      const password = validatePassword(body?.password);
      if (!/^[a-f0-9]{64}$/.test(token) || !password) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      const passwordHash = await hashPassword(password);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tokenResult = await client.query<{ user_id: string }>(
          `UPDATE email_tokens
           SET used_at = now()
           WHERE token_hash = $1
             AND kind = 'reset'
             AND used_at IS NULL
             AND expires_at > now()
           RETURNING user_id`,
          [sha256(token)],
        );
        const row = tokenResult.rows[0];
        if (!row) {
          await client.query('ROLLBACK');
          return reply.code(400).send({ error: 'invalid_or_expired_token' });
        }
        await client.query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [
          passwordHash,
          row.user_id,
        ]);
        await client.query(
          'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
          [row.user_id],
        );
        await client.query('COMMIT');
        clearSessionCookie(reply, config);
        return reply.code(200).send({ ok: true });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  app.post(
    '/api/auth/change-password',
    { preHandler: requireAuth, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const auth = request.auth!;
      const body = isRecord(request.body) ? request.body : null;
      const currentPassword = validatePassword(body?.currentPassword);
      const newPassword = validatePassword(body?.newPassword);
      if (!currentPassword || !newPassword) {
        return reply.code(400).send({ error: 'invalid_password_format' });
      }

      const userResult = await pool.query<{ password_hash: string }>(
        'SELECT password_hash FROM users WHERE id = $1',
        [auth.userId],
      );
      const user = userResult.rows[0];
      if (!user || !(await verifyPassword(user.password_hash, currentPassword))) {
        return reply.code(401).send({ error: 'invalid_credentials' });
      }

      const newHash = await hashPassword(newPassword);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [
          newHash,
          auth.userId,
        ]);
        await client.query(
          `UPDATE sessions
           SET revoked_at = now()
           WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
          [auth.userId, auth.sessionId],
        );
        await client.query('COMMIT');
        return reply.code(200).send({ ok: true });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  app.delete(
    '/api/auth/account',
    { preHandler: requireAuth, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const auth = request.auth!;
      const body = isRecord(request.body) ? request.body : null;
      const password = validatePassword(body?.password);
      if (!password) return reply.code(400).send({ error: 'invalid_password_format' });

      const userResult = await pool.query<{ password_hash: string }>(
        'SELECT password_hash FROM users WHERE id = $1',
        [auth.userId],
      );
      const user = userResult.rows[0];
      if (!user || !(await verifyPassword(user.password_hash, password))) {
        return reply.code(401).send({ error: 'invalid_credentials' });
      }

      await pool.query('DELETE FROM users WHERE id = $1', [auth.userId]);
      clearSessionCookie(reply, config);
      return reply.code(204).send();
    },
  );
}
