import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppDeps } from './app.js';
import { createRequireAuth } from './security.js';

const limit = 100 * 1024;
const digest = /^[a-f0-9]{64}$/;
function matches(type: unknown, bytes: Buffer) {
  switch (type) {
    case 'image/png': return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    case 'image/jpeg': return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'image/webp': return bytes.subarray(0, 4).equals(Buffer.from('RIFF')) &&
      bytes.subarray(8, 12).equals(Buffer.from('WEBP'));
    default: return false;
  }
}

export function registerMediaRoutes(app: FastifyInstance, { pool }: AppDeps) {
  const auth = { onRequest: createRequireAuth(pool) };
  app.post<{ Body: { contentType?: unknown; dataBase64?: unknown } }>(
    '/api/media', { ...auth, bodyLimit: 140 * 1024 }, async (request, reply) => {
      const { contentType, dataBase64 } = request.body ?? {};
      if (typeof dataBase64 !== 'string') return reply.code(400).send({ error: 'invalid_media' });
      const bytes = Buffer.from(dataBase64, 'base64');
      if (bytes.length > limit) return reply.code(413).send({ error: 'too_large' });
      if (bytes.toString('base64') !== dataBase64 || !matches(contentType, bytes)) {
        return reply.code(400).send({ error: 'invalid_media' });
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      await pool.query(
        `INSERT INTO media(user_id,sha256,content_type,size_bytes,bytes)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id,sha256) DO NOTHING`,
        [request.auth!.userId, sha256, contentType, bytes.length, bytes],
      );
      return { sha256, url: '/api/media/' + sha256, sizeBytes: bytes.length };
    });

  type Route = { Params: { sha256: string } };
  app.get<Route>('/api/media/:sha256', auth, async (request, reply) => {
    const { sha256 } = request.params;
    const row = digest.test(sha256) && (await pool.query(
      'SELECT content_type, bytes FROM media WHERE user_id=$1 AND sha256=$2',
      [request.auth!.userId, sha256],
    )).rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return reply.type(row.content_type).header('Vary', 'Origin, Cookie')
      .header('Cache-Control', 'private, max-age=31536000, immutable').send(row.bytes);
  });

  app.delete<Route>('/api/media/:sha256', auth, async (request, reply) => {
    const { sha256 } = request.params;
    if (!digest.test(sha256) || !(await pool.query(
      'DELETE FROM media WHERE user_id=$1 AND sha256=$2', [request.auth!.userId, sha256],
    )).rowCount) return reply.code(404).send({ error: 'not_found' });
    return reply.code(204).send();
  });
}
