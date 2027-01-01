import { test, expect, beforeEach, afterEach } from 'vitest';
import {
  applyServerDeltaToSnapshot,
  buildMigrationPayload,
  buildOutboxOps,
  diffFields,
  parseIconDataUrl,
  sha256Hex,
  toServerSubscription,
} from '../../src/storage/sync-codec.js';
import {
  accountDbName,
  deleteAccountDb,
  openAccountDb,
  readAccountState,
} from '../../src/storage/account-db.js';
import { createAccountRepository } from '../../src/storage/account-repository.js';
import { ApiError, resetApiFetcher, setApiFetcher } from '../../src/services/api.js';
import { initialData, model, persistence, syncStatus } from '../../src/core/state.js';
import { bindPersistence } from '../../src/storage/persistence.js';
import {
  getActiveAccountRepository,
  loginAccount,
  logoutAccount,
  migrateLocalToCloud,
  verifyAccountSessionInBackground,
} from '../../src/services/auth.js';
import { setActiveRepository } from '../../src/storage/repository.js';
import { DAY } from '../../src/core/config.js';

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function createMemoryIndexedDB() {
  const databases = new Map();
  const makeRequest = (exec) => {
    const req = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };
    queueMicrotask(() => exec(req));
    return req;
  };
  const keyPathValue = (keyPath, value, explicitKey) => (keyPath ? value[keyPath] : explicitKey);

  const factory = {
    _databases: databases,
    open(name) {
      return makeRequest((req) => {
        let meta = databases.get(name);
        const created = !meta;
        if (!meta) {
          meta = { stores: new Map() };
          databases.set(name, meta);
        }
        const db = {
          name,
          objectStoreNames: { contains: (s) => meta.stores.has(s) },
          onversionchange: null,
          close() {},
          createObjectStore(storeName, opts = {}) {
            const storeMeta = { keyPath: opts.keyPath || null, data: new Map() };
            meta.stores.set(storeName, storeMeta);
            return storeMeta;
          },
          transaction(storeNames) {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const tx = { error: null, oncomplete: null, onabort: null };
            let aborted = false;
            let pending = 0;
            let finished = false;
            let txOpen = true;
            queueMicrotask(() => {
              txOpen = false;
              maybeComplete();
            });
            const maybeComplete = () => {
              if (finished || aborted || txOpen || pending > 0) return;
              finished = true;
              queueMicrotask(() => {
                if (!aborted && pending === 0) tx.oncomplete?.();
              });
            };
            const schedule = (fn, reqObj) => {
              pending++;
              queueMicrotask(() => {
                if (aborted) return;
                try {
                  reqObj.result = fn();
                  reqObj.onsuccess?.();
                } catch (err) {
                  reqObj.error = err;
                  tx.error = err;
                  aborted = true;
                  finished = true;
                  reqObj.onerror?.();
                  tx.onabort?.();
                  return;
                }
                pending--;
                maybeComplete();
              });
            };
            tx.abort = () => {
              if (aborted) return;
              aborted = true;
              finished = true;
              tx.onabort?.();
            };
            const snapshots = new Map();
            for (const s of names) {
              const storeMeta = meta.stores.get(s);
              snapshots.set(s, new Map(storeMeta.data));
            }
            const rollback = () => {
              for (const [s, copy] of snapshots) meta.stores.get(s).data = copy;
            };
            const origAbort = tx.abort;
            tx.abort = () => {
              rollback();
              origAbort();
            };
            tx.objectStore = (storeName) => {
              const storeMeta = meta.stores.get(storeName);
              return {
                get(key) {
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  schedule(() => structuredClone(storeMeta.data.get(key)), r);
                  return r;
                },
                getAll() {
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  schedule(() => [...storeMeta.data.values()].map((v) => structuredClone(v)), r);
                  return r;
                },
                put(value, key) {
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  schedule(() => {
                    const k = keyPathValue(storeMeta.keyPath, value, key);
                    storeMeta.data.set(k, structuredClone(value));
                    return k;
                  }, r);
                  return r;
                },
                delete(key) {
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  schedule(() => {
                    storeMeta.data.delete(key);
                  }, r);
                  return r;
                },
                clear() {
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  schedule(() => {
                    storeMeta.data.clear();
                  }, r);
                  return r;
                },
              };
            };
            maybeComplete();
            return tx;
          },
        };
        req.result = db;
        if (created) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
    },
    deleteDatabase(name) {
      return makeRequest((req) => {
        databases.delete(name);
        req.onsuccess?.({ target: req });
      });
    },
  };
  return factory;
}

function makeSub(overrides = {}) {
  return {
    id: 'sub-1',
    name: 'Cloud Music',
    price: 299,
    currency: 'RUB',
    status: 'active',
    period: 'month',
    next: '2027-02-01',
    billingDay: 1,
    interval: 30,
    auto: true,
    comment: '',
    alerts: [2, 1, 0],
    endDate: '',
    trialEnd: '',
    archived: false,
    icon: 'C',
    iconSha256: '',
    url: 'https://example.com/',
    catalogId: '',
    catalogNameLocalized: false,
    ...overrides,
  };
}

function makeMemoryLocalStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

const origLocalStorage = globalThis.localStorage;
beforeEach(() => {
  globalThis.localStorage = makeMemoryLocalStorage();
  bindPersistence({
    editorActive: () => false,
    blocked: () => {},
    scheduleChanged: () => false,
    saved: () => {},
    reloaded: () => {},
    failed: () => {},
  });
  model.snapshot = initialData();
  persistence.ready = true;
  persistence.storageBlocked = false;
  persistence.lastGood = structuredClone(model.snapshot);
  syncStatus.cloudState = 'local';
  syncStatus.cloudPending = 0;
  syncStatus.cloudError = null;
});
afterEach(() => {
  resetApiFetcher();
  setActiveRepository({ kind: 'local' });
  globalThis.localStorage = origLocalStorage;
});

test('sync-codec: санитация, interval=36600, null-очистка и запрет device-полей', () => {
  const clean = toServerSubscription(
    makeSub({
      interval: 36600,
      billingDay: 31,
      url: 'javascript:alert(1)',
      icon: 'data:image/png;base64,AAAA',
      iconData: TINY_PNG,
    }),
  );
  expect(clean.interval).toBe(36600);
  expect(clean.billingDay).toBe(31);
  expect(clean.url).toBe('');
  expect(clean.icon).toBe('');
  expect(clean).not.toHaveProperty('iconData');

  const before = toServerSubscription(makeSub({ interval: 45, billingDay: 12 }));
  const after = toServerSubscription(makeSub({ interval: undefined, billingDay: undefined }));
  const patch = diffFields(
    before,
    after,
    ['interval', 'billingDay', 'price'],
    new Set(['interval', 'billingDay']),
  );
  expect(patch).toEqual({ interval: null, billingDay: null });

  const base = initialData();
  const next = {
    ...base,
    theme: 'dark',
    language: 'en',
    addPosition: 'left',
    navTransparency: 55,
    notificationsEnabled: false,
    privatePush: true,
    rate: 99,
  };
  expect(buildOutboxOps(base, next, {}, 0, 1000)).toEqual([]);
});

test('sync-codec: upsert, delete, purge, restore и настройки аккаунта', () => {
  const sub = makeSub({ id: 'sub-a' });
  const base = { ...initialData(), subscriptions: [sub] };

  const edited = { ...base, subscriptions: [{ ...sub, price: 499 }], reminderHour: 11 };
  const editOps = buildOutboxOps(base, edited, { 'subscription:sub-a': 2 }, 1, 2000);
  expect(editOps).toHaveLength(2);
  const subOp = editOps.find((op) => op.entity === 'subscription');
  expect(subOp).toMatchObject({ action: 'upsert', id: 'sub-a', baseVersion: 2, data: { price: 499 } });
  const prefOp = editOps.find((op) => op.entity === 'preferences');
  expect(prefOp).toMatchObject({ action: 'upsert', baseVersion: 1 });
  expect(prefOp.data.reminderHour).toBe(11);
  expect(prefOp.data.timezone).toBeTruthy();

  const trashed = {
    ...base,
    subscriptions: [],
    trash: [{ id: 'trash-row-1', entry: sub, deletedAt: 3000, index: 0 }],
  };
  const delOps = buildOutboxOps(base, trashed, { 'subscription:sub-a': 2 }, 1, 3000);
  expect(delOps).toHaveLength(1);
  expect(delOps[0]).toMatchObject({
    entity: 'subscription',
    action: 'delete',
    id: 'sub-a',
    baseVersion: 2,
  });

  const purged = { ...base, subscriptions: [], trash: [] };
  const purgeOps = buildOutboxOps(trashed, purged, { 'subscription:sub-a': 3 }, 1, 4000);
  expect(purgeOps).toHaveLength(1);
  expect(purgeOps[0]).toMatchObject({
    entity: 'subscription',
    action: 'purge',
    id: 'sub-a',
    baseVersion: 3,
  });

  const restored = { ...base, subscriptions: [sub], trash: [] };
  const restoreOps = buildOutboxOps(trashed, restored, { 'subscription:sub-a': 3 }, 1, 5000);
  expect(restoreOps).toHaveLength(1);
  expect(restoreOps[0]).toMatchObject({
    entity: 'subscription',
    action: 'upsert',
    id: 'sub-a',
    baseVersion: 3,
  });
  expect(restoreOps[0].data.name).toBe('Cloud Music');
});

test('sync-codec: применение дельты сервера (trash, expiry, purge, local prefs intact)', () => {
  const now = Date.parse('2027-02-01T12:00:00Z');
  const current = {
    ...initialData(),
    theme: 'dark',
    language: 'en',
    privatePush: true,
    subscriptions: [makeSub({ id: 'keep' }), makeSub({ id: 'gone' })],
    trash: [{ id: 't-gone', entry: makeSub({ id: 'purged' }), deletedAt: now - 1000, index: 0 }],
  };
  const res = applyServerDeltaToSnapshot(
    current,
    {
      records: [
        {
          entity: 'subscription',
          id: 'new-1',
          version: 1,
          seq: 1,
          deletedAt: null,
          data: toServerSubscription(makeSub({ id: 'new-1', name: 'New' })),
        },
        {
          entity: 'subscription',
          id: 'gone',
          version: 2,
          seq: 2,
          deletedAt: new Date(now - 2 * DAY).toISOString(),
          data: toServerSubscription(makeSub({ id: 'gone', name: 'Gone' })),
        },
        {
          entity: 'subscription',
          id: 'expired',
          version: 2,
          seq: 3,
          deletedAt: new Date(now - 31 * DAY).toISOString(),
          data: toServerSubscription(makeSub({ id: 'expired', name: 'Old' })),
        },
        {
          entity: 'subscription',
          id: 'purged',
          version: 3,
          seq: 4,
          deletedAt: new Date(now - DAY).toISOString(),
          data: {},
        },
      ],
      preferences: {
        version: 2,
        data: { currency: 'USD', reminderHour: 14, theme: 'light', language: 'ru', privatePush: false },
      },
    },
    { now },
  );
  expect(res.snapshot.subscriptions.map((s) => s.id).sort()).toEqual(['keep', 'new-1']);
  expect(res.snapshot.trash.map((row) => row.entry.id)).toEqual(['gone']);
  expect(res.snapshot.currency).toBe('USD');
  expect(res.snapshot.reminderHour).toBe(14);
  expect(res.snapshot.theme).toBe('dark');
  expect(res.snapshot.language).toBe('en');
  expect(res.snapshot.privatePush).toBe(true);
  expect(res.prefsVersion).toBe(2);
  expect(res.recordVersions['subscription:purged']).toBe(3);

  const payload = buildMigrationPayload(
    {
      ...initialData(),
      subscriptions: [makeSub({ id: 'bad id with spaces' }), makeSub({ id: 'valid-1' })],
    },
    'merge',
    'mig-1',
  );
  expect(payload.subscriptions.map((s) => s.id)).toEqual(['valid-1']);
  expect(buildMigrationPayload(initialData(), 'keep_cloud', 'mig-2')).toEqual({
    migrationId: 'mig-2',
    mode: 'keep_cloud',
  });
});

test('account-repository: офлайн-очередь, идемпотентность, изоляция 2 пользователей и иконки', async () => {
  const idb = createMemoryIndexedDB();
  let online = false;
  const sentSync = [];
  const uploaded = [];
  const parsed = parseIconDataUrl(TINY_PNG);
  const hash = await sha256Hex(parsed.bytes);
  const storedBytes = parsed.bytes;

  const serverRecords = new Map();
  let cursor = 0;

  const fakeSyncApi = {
    async sync(req) {
      sentSync.push(structuredClone(req));
      const applied = [];
      const changed = [];
      for (const op of req.ops) {
        applied.push(op.opId);
        cursor++;
        const existing = serverRecords.get(op.id);
        const data = op.action === 'purge' ? {} : { ...(existing?.data || {}), ...(op.data || {}) };
        const rec = {
          entity: op.entity,
          id: op.id,
          version: (existing?.version || 0) + 1,
          seq: cursor,
          deletedAt: op.action === 'upsert' ? null : new Date().toISOString(),
          data,
        };
        serverRecords.set(op.id, rec);
        changed.push(rec);
      }
      return { cursor, applied, conflicts: [], changes: { records: changed } };
    },
    async migrate() {
      return { cursor: 0, applied: [], conflicts: [], changes: { records: [] } };
    },
  };
  const fakeMediaApi = {
    async upload(body) {
      uploaded.push(body);
      return { sha256: hash, url: '/api/media/' + hash, sizeBytes: storedBytes.byteLength };
    },
    async fetchBlob() {
      return new Blob([storedBytes], { type: 'image/png' });
    },
    async remove() {},
  };

  const u1 = createAccountRepository('user-1', {
    idbFactory: idb,
    syncApi: fakeSyncApi,
    mediaApi: fakeMediaApi,
    isOnline: () => online,
    autoSync: true,
    backoffMs: [10],
  });
  const u2 = createAccountRepository('user-2', {
    idbFactory: idb,
    syncApi: fakeSyncApi,
    mediaApi: fakeMediaApi,
    isOnline: () => true,
    autoSync: false,
  });

  const s0 = await u1.start(initialData());
  await u2.start(initialData());
  const s1 = { ...s0, subscriptions: [makeSub({ id: 'sub-1', iconData: TINY_PNG })] };
  await u1.commit(s0, s1);

  expect(await u1.getPendingCount()).toBe(1);
  expect(sentSync).toHaveLength(0);
  expect((await u2.read()).subscriptions).toEqual([]);

  online = true;
  const result = await u1.syncNow();
  expect(result.ok).toBe(true);
  expect(await u1.getPendingCount()).toBe(0);
  expect(uploaded).toHaveLength(1);
  expect(sentSync[0].ops[0].data.iconSha256).toBe(hash);
  expect((await u1.read()).subscriptions[0].iconSha256).toBe(hash);

  await u1.destroy();
  expect(idb._databases.has(accountDbName('user-1'))).toBe(false);
  expect(idb._databases.has(accountDbName('user-2'))).toBe(true);
  await deleteAccountDb('user-2', idb);
});

test('account-repository: 401 сохраняет outbox и переводит статус в auth_expired', async () => {
  const idb = createMemoryIndexedDB();
  let expiredCalled = false;
  const repo = createAccountRepository('user-401', {
    idbFactory: idb,
    syncApi: {
      async sync() {
        throw new ApiError(401, 'unauthorized');
      },
      async migrate() {
        return { cursor: 0, applied: [], conflicts: [], changes: { records: [] } };
      },
    },
    mediaApi: { async upload() {}, async fetchBlob() {}, async remove() {} },
    isOnline: () => true,
    autoSync: false,
    onAuthExpired: () => {
      expiredCalled = true;
    },
  });
  const base = await repo.start(initialData());
  await repo.commit(base, { ...base, subscriptions: [makeSub({ id: 'keep-queued' })] });
  const res = await repo.syncNow();
  expect(res).toEqual({ ok: false, authExpired: true });
  expect(expiredCalled).toBe(true);
  expect(repo.getStatus().state).toBe('auth_expired');
  expect(await repo.getPendingCount()).toBe(1);
  const db = await openAccountDb('user-401', idb);
  expect((await readAccountState(db)).outbox).toHaveLength(1);
  db.close();
  await repo.destroy();
});

test('auth: вход, миграция merge/replace/keep_cloud, блокировка выхода при outbox и очистка', async () => {
  const idb = createMemoryIndexedDB();
  const seenModes = [];
  setApiFetcher(async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (url.endsWith('/api/auth/login')) {
      return new Response(
        JSON.stringify({
          user: { id: 'acct-9', email: 'u@example.invalid', emailVerified: true },
          sessionId: 'ses-1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/sync/migrate')) {
      seenModes.push(body.mode);
      return new Response(
        JSON.stringify({
          cursor: 5,
          applied: ['migrate:' + body.migrationId],
          conflicts: [],
          changes: {
            records: [
              {
                entity: 'subscription',
                id: 'cloud-1',
                version: 1,
                seq: 5,
                deletedAt: null,
                data: toServerSubscription(makeSub({ id: 'cloud-1', name: 'Cloud Sub' })),
              },
            ],
            preferences: { version: 1, data: { currency: 'EUR', reminderHour: 12 } },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/auth/me')) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }
    if (url.endsWith('/api/auth/logout')) {
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected URL: ' + url);
  });

  model.snapshot = { ...initialData(), theme: 'dark', subscriptions: [makeSub({ id: 'local-1' })] };
  const login = await loginAccount(
    { email: 'u@example.invalid', password: 'password123' },
    { idbFactory: idb, autoSync: false, isOnline: () => true },
  );
  expect(login.needsMigration).toBe(true);

  const migrated = await migrateLocalToCloud('merge', login.localSnapshot);
  expect(seenModes).toEqual(['merge']);
  expect(migrated.subscriptions.map((s) => s.id)).toEqual(['cloud-1']);
  expect(migrated.currency).toBe('EUR');
  expect(migrated.theme).toBe('dark');

  const repo = getActiveAccountRepository();
  await repo.commit(model.snapshot, {
    ...model.snapshot,
    subscriptions: [...model.snapshot.subscriptions, makeSub({ id: 'pending-1' })],
  });
  const blocked = await logoutAccount();
  expect(blocked).toEqual({ blocked: true, pendingCount: 1 });

  const expired = await verifyAccountSessionInBackground();
  expect(expired).toEqual({ ok: false, authExpired: true });
  expect(syncStatus.cloudState).toBe('auth_expired');

  const forced = await logoutAccount({ force: true });
  expect(forced).toEqual({ blocked: false, ok: true });
  expect(idb._databases.has(accountDbName('acct-9'))).toBe(false);
  expect(model.snapshot.theme).toBe('dark');
});
