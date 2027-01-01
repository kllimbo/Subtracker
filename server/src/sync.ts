import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { AppDeps } from './app.js';
import { clearSessionCookie, createRequireAuth } from './security.js';

type Data = Record<string, unknown>;
type Entity = 'subscription' | 'catalog' | 'preferences';
type Change = { entity: Entity; id: string; purge?: boolean; data?: Data; base?: number; time: number };
type Clocks = Record<string, { version: number; time: number }>;
type Rule = (v: unknown) => boolean;

function check(ok: unknown): asserts ok {
  if (!ok) throw Object.assign(new Error('invalid_sync'), { statusCode: 400 });
}
function object(v: unknown, keys?: string[]): Data {
  check(v && typeof v === 'object' && !Array.isArray(v));
  if (keys) check(Object.keys(v).every(k => keys.includes(k)));
  return v as Data;
}
const str = (max: number) => (v: unknown): v is string =>
  typeof v === 'string' && v.length <= max && !/[\0\p{Cs}]/u.test(v);
const integer = (min = 0, max = Number.MAX_SAFE_INTEGER) => (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const oneOf = (...values: string[]): Rule => v => typeof v === 'string' && values.includes(v);
const bool: Rule = v => typeof v === 'boolean';
const currency = oneOf('RUB', 'USD', 'EUR');
const alerts: Rule = v => Array.isArray(v) && v.length <= 5 &&
  new Set(v).size === v.length && v.every(n => [7,3,2,1,0].includes(n));
const date: Rule = v => v === '' || (str(10)(v) && /^\d{4}-\d\d-\d\d$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().startsWith(v));
const icon: Rule = v => str(100)(v) && !/[:\\\x00-\x1f]|^\/\/|\.\./.test(v);
const common = {
  name: (v: unknown) => str(240)(v) && !!v.trim(),
  icon, iconSha256: (v: unknown) => str(64)(v) && /^(?:[a-f0-9]{64})?$/.test(v),
  url: (v: unknown) => {
    if (v === '') return true;
    if (!str(2048)(v) || !/^https?:\/\/[^/]/i.test(v) || /[\s\\\x00-\x1f]/.test(v)) return false;
    const url = URL.parse(v);
    return !!url && !url.username && !url.password;
  },
};
const rules: Record<Entity, Record<string, Rule>> = {
  catalog: { ...common, logo: icon },
  subscription: {
    ...common, currency, alerts, comment: str(4096), catalogId: str(200), catalogNameLocalized: bool,
    status: oneOf('active','trial','cancelled','done'), period: oneOf('week','month','year','once','other'),
    price: v => typeof v === 'number' && v >= 0 && v <= Number.MAX_SAFE_INTEGER,
    next: date, endDate: date, trialEnd: date, auto: bool, archived: bool,
    interval: v => v === null || integer(1, 36600)(v), billingDay: v => v === null || integer(1,31)(v),
  },
  preferences: {
    currency, defaultAlerts: alerts, showPeriod: bool, showComment: bool, showIcons: bool,
    reminderHour: integer(7,22),
    timezone: v => {
      if (!str(80)(v) || !v) return false;
      try { new Intl.DateTimeFormat('en', { timeZone: v }); return true; } catch { return false; }
    },
  },
};

function fields(entity: Entity, value: unknown) {
  const data = object(value);
  const schema = rules[entity];
  check(Object.keys(data).length > 0);
  for (const [key, val] of Object.entries(data)) check(Object.hasOwn(schema,key) && schema[key](val));
  return data;
}
function identifier(v: unknown) {
  check(str(200)(v) && /^[\w.:-]+$/.test(v));
  return v;
}
function operation(raw: unknown) {
  const op = object(raw, ['opId','entity','action','id','baseVersion','data','clientUpdatedAt']);
  const { entity, action, baseVersion: base, clientUpdatedAt: stamp } = op;
  const opId = identifier(op.opId);
  check(!opId.startsWith('migrate:'));
  check(entity === 'subscription' || entity === 'catalog' || entity === 'preferences');
  check(base === undefined || integer()(base));
  const time = str(40)(stamp) && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(stamp)
    ? Date.parse(stamp) : stamp;
  check(integer(0, 8640000000000000)(time));
  check(action === 'upsert' || ((action === 'delete' || action === 'purge') && entity !== 'preferences' && op.data === undefined));
  if (entity === 'preferences') check(op.id === undefined);
  const change: Change = {
    entity, base, time, purge: action === 'purge', id: entity === 'preferences' ? 'preferences' : identifier(op.id),
    data: action === 'upsert' ? fields(entity, op.data) : undefined,
  };
  return { opId, change };
}

function migration(raw: unknown) {
  const body = object(raw, ['migrationId','mode','subscriptions','customCatalog','preferences']);
  const opId = 'migrate:' + identifier(body.migrationId);
  const { mode } = body;
  check(oneOf('merge','replace','keep_cloud')(mode));
  const changes: Change[] = [];
  const time = Date.now();
  for (const [entity, list = []] of [['subscription',body.subscriptions],['catalog',body.customCatalog]] as const) {
    check(Array.isArray(list) && list.length <= 5000);
    const ids = new Set<string>();
    for (const item of list) {
      const { id: key, ...rest } = object(item);
      const id = identifier(key);
      check(!ids.has(id));
      ids.add(id);
      const data = fields(entity, rest);
      check(data.name);
      changes.push({ entity, id, data, time });
    }
  }
  if (body.preferences !== undefined) changes.push({
    entity: 'preferences', id: 'preferences', data: fields('preferences', body.preferences), time,
  });
  return { mode, opId, changes };
}

type Current = { version: string; data: Data; clocks: Clocks; deleted_at?: Date | null; updated_at: Date };
type Conflict = { entity: Entity; id: string; resolution: string };

async function exchange(pool: pg.Pool, user: string, raw: unknown, migrate: boolean) {
  const transfer = migrate ? migration(raw) : undefined;
  const { sinceCursor = 0, ops = [] } = migrate ? {} : object(raw, ['sinceCursor','ops']);
  check(integer()(sinceCursor) && Array.isArray(ops) && ops.length <= 200);
  const batch = ops.map(operation);
  const conflicts: Conflict[] = [];
  const applied = new Set<string>();
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    // All writers for this user take this lock before claiming ops or reading records.
    const state = (await db.query('SELECT seq FROM account_state WHERE user_id=$1 FOR UPDATE', [user])).rows[0];
    check(state && sinceCursor <= Number(state.seq));
    let cursor = Number(state.seq);

    async function claim(opId: string) {
      const result = await db.query(
        'INSERT INTO applied_ops(user_id,op_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [user, opId]);
      applied.add(opId); // Acknowledge retries too, so a lost response cannot stall the outbox.
      return result.rowCount === 1;
    }

    async function write({ entity, id, data, base, time, purge }: Change, mode?: 'merge' | 'replace') {
      const prefs = entity === 'preferences';
      const current = (prefs ? await db.query<Current>(
        `SELECT preferences_version AS version, preferences AS data, preference_clocks AS clocks,
          updated_at FROM account_state WHERE user_id=$1`, [user])
        : await db.query<Current>(
          `SELECT version,data,field_clocks AS clocks,deleted_at,updated_at
           FROM records WHERE user_id=$1 AND entity=$2 AND id=$3`, [user, entity, id])).rows[0];
      const previous = Number(current?.version ?? 0);
      check(base === undefined || base <= previous);
      const version = previous + 1;
      const stale = base !== undefined && base !== previous;
      const report = (resolution: string) => conflicts.push({ entity, id, resolution });
      if (!data && !purge && current?.deleted_at) return;
      if (!data && stale && current && !current.deleted_at) return report('edit_wins');

      const reset = purge || mode === 'replace';
      const merged: Data = reset ? {} : { ...current?.data };
      const clocks: Clocks = reset ? {} : { ...current?.clocks };
      if (data) {
        const restore = !!current?.deleted_at;
        let accepted = 0;
        let rejected = 0;
        // data is a top-level patch. Omitted baseVersion means an unconditional edit.
        // Only concurrent edits to the same key use client time (ms UTC); stored value wins ties.
        for (const [key,value] of Object.entries(data)) {
          const clock = clocks[key];
          const changedAt = clock?.version ?? (Object.hasOwn(merged,key) ? previous : 0);
          if (!restore && stale && changedAt > base! && (clock?.time ?? current.updated_at.getTime()) >= time) {
            rejected++;
            continue;
          }
          if (value === null) delete merged[key];
          else merged[key] = value;
          clocks[key] = { version, time };
          accepted++;
        }
        if (restore && !merged.name) return report('purged_wins');
        if (restore && !mode) report('edit_wins');
        else if (stale) report(!accepted ? 'server_wins' : rejected ? 'partial_merge' : 'merged');
        if (!accepted) return;
        if (!prefs) check(merged.name);
      }
      cursor++;
      if (prefs) {
        await db.query(
          `UPDATE account_state SET preferences=$2,preferences_version=$3,preferences_seq=$4,
           preference_clocks=$5,updated_at=clock_timestamp() WHERE user_id=$1`,
          [user, merged, version, cursor, clocks]);
      } else {
        await db.query(
          `INSERT INTO records(user_id,entity,id,data,version,seq,field_clocks,updated_at,deleted_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,clock_timestamp(),CASE WHEN $8 THEN now() END)
           ON CONFLICT (user_id,entity,id) DO UPDATE SET data=excluded.data,version=excluded.version,
           seq=excluded.seq,field_clocks=excluded.field_clocks,updated_at=excluded.updated_at,
           deleted_at=CASE WHEN $8 THEN COALESCE(records.deleted_at, now()) END`,
          [user, entity, id, merged, version, cursor, clocks, !data]);
      }
    }

    if (transfer && await claim(transfer.opId) && transfer.mode !== 'keep_cloud') {
      const mode = transfer.mode === 'replace' ? 'replace' : 'merge';
      if (mode === 'replace') {
        const live = await db.query(
          'SELECT entity,id FROM records WHERE user_id=$1 AND deleted_at IS NULL ORDER BY seq', [user]);
        for (const row of live.rows) await write({ entity: row.entity, id: row.id, time: Date.now() });
      }
      for (const change of transfer.changes) await write(change, mode);
    }
    for (const { opId, change } of batch) if (await claim(opId)) await write(change);
    if (cursor !== Number(state.seq)) await db.query(
      'UPDATE account_state SET seq=$2,updated_at=clock_timestamp() WHERE user_id=$1', [user,cursor]);
    const records = (await db.query(
      `SELECT entity,id,data,version::float8,seq::float8,updated_at AS "updatedAt",deleted_at AS "deletedAt"
       FROM records WHERE user_id=$1 AND seq>$2 ORDER BY seq`, [user,sinceCursor])).rows;
    const preferences = (await db.query(
      `SELECT preferences AS data,preferences_version::float8 AS version FROM account_state
       WHERE user_id=$1 AND preferences_seq>$2`, [user,sinceCursor])).rows[0];
    await db.query('COMMIT');
    return { cursor, applied: [...applied], conflicts, changes: { records, preferences } };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export function registerSyncRoutes(app: FastifyInstance, { pool, config }: AppDeps) {
  const auth = { onRequest: createRequireAuth(pool) };
  app.post('/api/sync', auth, request => exchange(pool, request.auth!.userId, request.body, false));
  app.post('/api/sync/migrate', { ...auth, bodyLimit: 8 * 1024 * 1024 },
    request => exchange(pool, request.auth!.userId, request.body, true));

  app.get('/api/auth/sessions', auth, async request => {
    const { userId, sessionId } = request.auth!;
    const result = await pool.query(
      `SELECT id,device_label AS "deviceLabel",created_at AS "createdAt",last_seen_at AS "lastSeenAt",
       expires_at AS "expiresAt",id=$2 AS current FROM sessions
       WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY last_seen_at DESC`,
      [userId, sessionId]);
    return { sessions: result.rows };
  });
  app.delete<{ Params: { id: string } }>('/api/auth/sessions/:id', auth, async (request, reply) => {
    const result = await pool.query(
      `UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND id::text=$2 AND revoked_at IS NULL`,
      [request.auth!.userId, request.params.id]);
    if (!result.rowCount) return reply.code(404).send({ error: 'not_found' });
    if (request.params.id === request.auth!.sessionId) clearSessionCookie(reply, config);
    return reply.code(204).send();
  });
}
