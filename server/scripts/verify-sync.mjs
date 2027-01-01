import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const host = 'http://192.168.1.118:3000';
const origin = 'http://127.0.0.1:4173';
const accounts = [];
async function api(account, path, body, expected = 200, method = body ? 'POST' : 'GET') {
  const headers = { origin };
  if (account?.cookie) headers.cookie = account.cookie;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(host + '/api/' + path, {
    method,
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(path.split('/')[0] === 'media' ? 45000 : 15000),
  });
  assert.equal(res.status, expected, method + ' ' + path.split('/')[0] + ' HTTP ' + res.status);
  if (expected >= 400 || expected === 204) return res;
  if (expected === 201 || path === 'auth/login')
    account.cookie = res.headers.get('set-cookie').split(';')[0];
  if (method === 'GET' && path.startsWith('media/')) return res;
  return res.json();
}
async function register() {
  const account = { email: 'sync-' + randomUUID() + '@example.invalid', password: randomUUID() };
  accounts.push(account);
  const result = await api(account, 'auth/register', { ...account }, 201);
  account.id = result.user.id;
  account.session = result.sessionId;
  return account;
}

// Only random test addresses are passed to the VM. Mailpit is bound to VM loopback.
function cleanupVM() {
  const emails = accounts.map((a) => a.email);
  assert(emails.every((s) => /^sync-[a-f0-9-]{36}@example\.invalid$/.test(s)));
  const script = `
import json, subprocess, urllib.request, sys
emails = ${JSON.stringify(emails)}
mail = 'http://127.0.0.1:8025/api/v1/'
def messages(address):
    with urllib.request.urlopen(mail+'search?query=to%3A'+address.replace('@','%40'),timeout=5) as r:
        return [m['ID'] for m in json.load(r)['messages'] if any(t['Address']==address for t in m['To'])]
if not emails:
    messages('sync-preflight@example.invalid')
    sys.exit()
for email in emails:
    ids = messages(email)
    if ids:
        req = urllib.request.Request(mail+'messages',data=json.dumps({'IDs':ids}).encode(),
            headers={'Content-Type':'application/json'},method='DELETE')
        urllib.request.urlopen(req,timeout=5).close()
    assert not messages(email)
`;
  const ssh = (cmd, input) =>
    execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', 'subio-vm', cmd], {
      input,
      encoding: 'utf8',
      timeout: 60000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  const check = `
import pg from 'pg';
const db = new pg.Client({connectionString:process.env.DATABASE_URL});
await db.connect();
const emails = ${JSON.stringify(emails)};
const ids = ${JSON.stringify(accounts.map((a) => a.id).filter(Boolean))};
const leftover = await db.query('DELETE FROM users WHERE email = ANY($1::text[]) RETURNING id',[emails]);
ids.push(...leftover.rows.map(r=>r.id));
for (const table of ['sessions','email_tokens','account_state','records','applied_ops','media']) {
  const result = await db.query('SELECT 1 FROM '+table+' WHERE user_id=ANY($1::uuid[])',[ids]);
  if (result.rowCount) throw Error('cascade');
}
await db.end();
console.log(leftover.rowCount);
`;
  try {
    const result = ssh(
      'cd ~/subio-server && docker compose exec -T api node --input-type=module',
      check,
    );
    assert.equal(result.trim(), '0', 'Account cleanup required fallback');
  } finally {
    ssh('python3 -', script);
  }
}

const sync = (a, ops = [], sinceCursor = 0) => api(a, 'sync', { ops, sinceCursor });
const migrate = (a, mode, extra = {}) => api(a, 'sync/migrate', { mode, migrationId: mode, ...extra });
const edit = (data, baseVersion, clientUpdatedAt = Date.now()) => ({
  opId: randomUUID(),
  entity: 'subscription',
  id: 's',
  action: data ? 'upsert' : 'delete',
  data,
  baseVersion,
  clientUpdatedAt,
});
const record = (response) => response.changes.records.find((r) => r.id === 's');
const path = 'media/' + 'a'.repeat(64);
try {
  cleanupVM();
  for (const route of ['sync', 'sync/migrate', 'media']) await api(null, route, {}, 401);
  for (const route of [path, 'auth/sessions']) await api(null, route, undefined, 401);
  await api(null, path, undefined, 401, 'DELETE');
  console.log('PASS authentication');
  const a = await register(),
    b = await register();
  const sessions = (await api(a, 'auth/sessions')).sessions;
  assert.equal(sessions.length, 1);
  assert(sessions[0].current && sessions[0].id === a.session);
  await api(a, 'auth/sessions/' + b.session, undefined, 404, 'DELETE');
  const create = edit({ name: 'Test', price: 1 }, 0, 1000);
  const [first, retry] = await Promise.all([sync(b, [create]), sync(b, [create])]);
  assert.equal(first.cursor, 1);
  assert.equal(record(retry).version, 1);
  assert.deepEqual(retry.applied, [create.opId]);
  assert.equal((await sync(a)).changes.records.length, 0);
  assert.equal((await sync(a, [create])).cursor, 1);
  console.log('PASS isolation, sessions and concurrent opId replay');

  await sync(b, [edit({ price: 2 }, 1, 3000)]);
  const merged = await sync(b, [edit({ comment: 'ok', price: 3 }, 1, 3000)], 2);
  assert.deepEqual(record(merged).data, { name: 'Test', price: 2, comment: 'ok' });
  assert.equal(merged.conflicts.length, 1);
  const newer = await sync(b, [edit({ price: 4 }, 1, 4000)]);
  assert.equal(record(newer).data.price, 4);
  const kept = await sync(b, [edit(undefined, 1)]);
  assert.equal(kept.cursor, 4);
  assert.equal(kept.conflicts[0].resolution, 'edit_wins');
  assert(record(await sync(b, [edit(undefined, 4)])).deletedAt);
  const restored = await sync(b, [edit({ price: 5 }, 4)]);
  assert.equal(record(restored).deletedAt, null);
  assert.equal(record(restored).data.price, 5);
  console.log('PASS patch merge, LWW and edit/delete in both orders');

  const pref = (data) => ({ ...edit(data), entity: 'preferences', id: undefined });
  for (const key of [
    'notificationsEnabled',
    'privatePush',
    'theme',
    'language',
    'addPosition',
    'navTransparency',
    'deviceKey',
  ]) {
    await api(b, 'sync', { ops: [pref({ currency: 'USD', [key]: true })] }, 400);
  }
  for (const data of [
    { url: 'javascript:alert(1)' },
    { url: 'data:text/plain,x' },
    { alerts: [6] },
    { currency: 'XYZ' },
    { interval: 36601 },
    { status: 'fake' },
    { period: 'daily' },
    { icon: 'data:image/png;base64,x' },
    { comment: 'x'.repeat(4097) },
  ]) {
    await api(b, 'sync', { ops: [edit(data)] }, 400);
  }
  await api(b, 'sync', { ops: Array(201).fill(create) }, 400);
  const valid = pref({ currency: 'EUR', showIcons: false });
  await api(b, 'sync', { ops: [valid, edit({ price: 6 }, 999)] }, 400);
  assert.equal((await sync(b)).cursor, restored.cursor);
  const settings = await sync(b, [valid], restored.cursor);
  assert.deepEqual(settings.changes, { records: [], preferences: { data: valid.data, version: 1 } });
  assert.deepEqual((await sync(b, [], settings.cursor)).changes, { records: [] });
  console.log('PASS validation, transaction rollback, preferences delta');

  const snapshot = await migrate(a, 'keep_cloud', { subscriptions: [{ id: 's', name: 'ignored' }] });
  assert.equal(record(snapshot).data.name, 'Test');
  const added = await migrate(a, 'merge', { customCatalog: [{ id: 'cat', name: 'Catalog' }] });
  assert.equal(added.changes.records.length, 2);
  await sync(a, [pref({ showIcons: false })]);
  const replaced = await migrate(a, 'replace', {
    preferences: { currency: 'USD' },
    subscriptions: [{ id: 's', name: 'Replaced' }],
  });
  assert.deepEqual(record(replaced).data, { name: 'Replaced' });
  assert(replaced.changes.records.find((r) => r.id === 'cat').deletedAt);
  const replay = await migrate(a, 'replace');
  assert.equal(replay.cursor, replaced.cursor);
  assert.deepEqual(replay.changes, replaced.changes);
  assert.equal(record(await sync(b)).data.name, 'Test');
  console.log('PASS keep_cloud, merge, replace and migrationId replay');

  const delayed = await sync(a, [
    edit({ price: 7 }, 0, 0),
    { ...pref({ showIcons: true }), baseVersion: 0, clientUpdatedAt: 0 },
  ]);
  assert.equal(record(delayed).data.price, 7);
  assert.equal(delayed.changes.preferences.data.showIcons, true);
  console.log('PASS replace resets record and preference clocks');

  const limits = { interval: 36600, billingDay: 31 };
  const set = record(await sync(a, [edit(limits)]));
  assert.deepEqual(set.data, { name: 'Replaced', price: 7, ...limits });
  const cleared = record(await sync(a, [edit({ interval: null, billingDay: null }, set.version)]));
  assert.deepEqual(cleared.data, { name: 'Replaced', price: 7 });
  assert.deepEqual(record(await sync(a, [edit(limits, set.version, 0)])).data, cleared.data);
  console.log('PASS interval 36600 and timestamped null clears');

  for (const entity of ['subscription', 'catalog']) {
    const op = (data, base) => ({ ...edit(data, base), entity, id: entity });
    const read = (r) => r.changes.records.find((row) => row.id === entity && row.entity === entity);
    await sync(a, [op({ name: 'Trash', icon: 'old' })]);
    const trash = await sync(a, [op(undefined, 1)]);
    const purge = { ...op(undefined, 2), action: 'purge' };
    await api(a, 'sync', { ops: [{ ...purge, data: {} }] }, 400);
    const result = await sync(a, [purge]);
    assert.deepEqual(read(result).data, {});
    assert(read(result).deletedAt && read(result).deletedAt === read(trash).deletedAt);
    assert.equal(read(result).version, 3);
    assert.equal(result.cursor, trash.cursor + 1);
    const partial = await sync(a, [op({ icon: 'late' }, 1)], result.cursor);
    assert.deepEqual(partial.conflicts, [{ entity, id: entity, resolution: 'purged_wins' }]);
    assert.equal(partial.cursor, result.cursor);
    assert.deepEqual(partial.changes.records, []);
    const full = await sync(a, [op({ name: 'Back' }, 1)]);
    assert.equal(full.conflicts[0].resolution, 'edit_wins');
    assert.equal(read(full).deletedAt, null);
    assert.deepEqual(read(full).data, { name: 'Back' });
    assert.equal(
      read(await sync(a, [{ ...op({ icon: 'new' }, 0), clientUpdatedAt: 0 }])).data.icon,
      'new',
    );
  }
  console.log('PASS purge, purged_wins, full restore and cleared clocks');

  const device = {};
  const login = await api(device, 'auth/login', { email: a.email, password: a.password });
  const logout = await api(device, 'auth/sessions/' + login.sessionId, undefined, 204, 'DELETE');
  const cookie = logout.headers.get('set-cookie') ?? '';
  assert(cookie.startsWith(device.cookie.split('=')[0] + '=;'));
  assert(/max-age=0\b|expires=Thu, 01 Jan 1970/i.test(cookie));
  await api(device, 'auth/me', undefined, 401);
  await api(a, 'auth/me');
  console.log('PASS current session cookie cleared and other session retained');

  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const upload = { contentType: 'image/png', dataBase64: png };
  await api(b, 'media', { ...upload, dataBase64: 'ZmFrZQ==' }, 400);
  await api(b, 'media', { ...upload, contentType: 'image/jpeg' }, 400);
  await api(b, 'media', { ...upload, dataBase64: Buffer.alloc(102401).toString('base64') }, 413);
  await api(a, 'media/invalid', undefined, 404);
  for (const media of [
    upload,
    {
      contentType: 'image/webp',
      dataBase64: 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA',
    },
  ]) {
    const bytes = Buffer.from(media.dataBase64, 'base64');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const route = 'media/' + sha256;
    const result = await api(b, 'media', media);
    assert.deepEqual(result, { sha256, url: '/api/' + route, sizeBytes: bytes.length });
    assert.deepEqual(await api(b, 'media', media), result);
    await api(a, route, undefined, 404);
    await api(a, route, undefined, 404, 'DELETE');
    const res = await api(b, route);
    assert.equal(res.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.equal(res.headers.get('content-type'), media.contentType);
    assert(bytes.equals(Buffer.from(await res.arrayBuffer())));
    await api(b, route, undefined, 204, 'DELETE');
    await api(b, route, undefined, 404);
  }
  await api(b, 'media', upload); // Exercise ON DELETE CASCADE.
  console.log('PASS PNG/WebP, SHA-256, deduplication, size, signatures and owner-only access');
} finally {
  try {
    const results = await Promise.allSettled(
      accounts
        .filter((a) => a.cookie)
        .map(async (a) => {
          await api(a, 'auth/account', { password: a.password }, 204, 'DELETE');
          await api(a, 'auth/me', undefined, 401);
        }),
    );
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  } finally {
    if (accounts.length) cleanupVM();
  }
  if (accounts.length) console.log('PASS cleanup: accounts, dependent rows and Mailpit');
}
