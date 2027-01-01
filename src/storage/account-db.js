import { changes, collections, same } from './changes.js';

const DB_PREFIX = 'subio-user-';
const DB_VERSION = 1;
const DATA_STORES = ['meta', ...collections, 'outbox'];
const VALID_USER_ID = /^[\w.:-]{1,200}$/;
const conflictError = () => new Error('record-conflict');

export function accountDbName(userId) {
  if (typeof userId !== 'string' || !VALID_USER_ID.test(userId)) {
    throw Error('Invalid account identifier');
  }
  return DB_PREFIX + userId;
}

export function defaultMeta(settings = {}, order = null) {
  return {
    settings,
    order: order || { subscriptions: [], customCatalog: [], trash: [] },
    revision: '',
    cursor: 0,
    recordVersions: {},
    prefsVersion: 0,
    outboxSeq: 0,
    migrationDone: false,
    lastSyncedAt: null,
  };
}

function awaitRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || Error('idb-request-failed'));
  });
}

export function openAccountDb(userId, idbFactory = globalThis.indexedDB) {
  const name = accountDbName(userId);
  return new Promise((resolve, reject) => {
    const req = idbFactory.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      for (const store of collections) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'opId' });
      if (!db.objectStoreNames.contains('mediaCache')) {
        db.createObjectStore('mediaCache', { keyPath: 'sha256' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error || Error('idb-open-failed'));
  });
}

export function deleteAccountDb(userId, idbFactory = globalThis.indexedDB) {
  const name = accountDbName(userId);
  return new Promise((resolve, reject) => {
    const req = idbFactory.deleteDatabase(name);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error || Error('idb-delete-failed'));
    req.onblocked = () => resolve(false);
  });
}

function assembleSnapshot(meta, collectionRows) {
  if (!meta) return null;
  const snapshot = { ...meta.settings };
  for (let i = 0; i < collections.length; i++) {
    const name = collections[i];
    const index = new Map(collectionRows[i].map((row) => [row.id, row]));
    const orderedIds = Array.isArray(meta.order?.[name]) ? meta.order[name] : [];
    const seen = new Set();
    const list = [];
    for (const id of orderedIds) {
      if (index.has(id) && !seen.has(id)) {
        list.push(index.get(id));
        seen.add(id);
      }
    }
    for (const row of collectionRows[i]) {
      if (!seen.has(row.id)) list.push(row);
    }
    snapshot[name] = list;
  }
  return snapshot;
}

function writeSnapshotIntoTx(tx, currentSnapshot, nextSnapshot) {
  const settings = { ...nextSnapshot };
  const order = {};
  for (const name of collections) {
    const store = tx.objectStore(name);
    const prevMap = new Map((currentSnapshot?.[name] || []).map((row) => [row.id, row]));
    order[name] = nextSnapshot[name].map((row) => row.id);
    if (new Set(order[name]).size !== order[name].length) throw Error('Duplicate ID');
    for (const row of nextSnapshot[name]) {
      if (!same(prevMap.get(row.id), row)) store.put(row);
      prevMap.delete(row.id);
    }
    for (const id of prevMap.keys()) store.delete(id);
    delete settings[name];
  }
  return { settings, order };
}

export function readAccountState(db) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DATA_STORES, 'readonly');
    const metaReq = tx.objectStore('meta').get('state');
    const colReqs = collections.map((name) => tx.objectStore(name).getAll());
    const outboxReq = tx.objectStore('outbox').getAll();
    tx.onabort = () => reject(tx.error || Error('abort'));
    tx.oncomplete = () => {
      const meta = metaReq.result || null;
      const snapshot = assembleSnapshot(
        meta,
        colReqs.map((r) => r.result || []),
      );
      const outbox = (outboxReq.result || []).sort((a, b) => (a.seq || 0) - (b.seq || 0));
      resolve({ meta, snapshot, outbox });
    };
  });
}

export function initializeAccountState(db, seedSnapshot) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['meta', ...collections], 'readwrite');
    const metaStore = tx.objectStore('meta');
    const metaReq = metaStore.get('state');
    const colReqs = collections.map((name) => tx.objectStore(name).getAll());
    let output, failure;
    tx.onabort = () => reject(failure || tx.error || Error('abort'));
    tx.oncomplete = () => resolve(output);
    colReqs.at(-1).onsuccess = () => {
      try {
        const existing = metaReq.result;
        if (existing) {
          output = {
            meta: existing,
            snapshot: assembleSnapshot(
              existing,
              colReqs.map((r) => r.result || []),
            ),
            created: false,
          };
          return;
        }
        const { settings, order } = writeSnapshotIntoTx(tx, null, seedSnapshot);
        const meta = defaultMeta(settings, order);
        meta.revision = crypto.randomUUID();
        metaStore.put(meta, 'state');
        output = { meta, snapshot: structuredClone(seedSnapshot), created: true };
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
  });
}

export function commitAccountLocal(db, { base, next, ops = [], expectedRevision, replace = false }) {
  const edits = replace ? [] : changes(base, next);
  const storeNames = replace
    ? ['meta', ...collections, 'outbox']
    : [...new Set(['meta', 'outbox', ...edits.map((e) => e.name)])];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, 'readwrite');
    const metaStore = tx.objectStore('meta');
    const outboxStore = tx.objectStore('outbox');
    const metaReq = metaStore.get('state');
    const colReqs = replace ? collections.map((name) => tx.objectStore(name).getAll()) : [];
    const checks = replace ? [] : edits.map((edit) => tx.objectStore(edit.name).get(edit.id));
    const token = crypto.randomUUID();
    let stale = false;
    let failure;
    let nextMeta;
    tx.onabort = () => reject(failure || tx.error || Error('abort'));
    tx.oncomplete = () => resolve({ saved: stale ? null : next, stale, meta: nextMeta });
    const trigger = replace ? colReqs.at(-1) : checks.at(-1) || metaReq;
    trigger.onsuccess = () => {
      try {
        const meta = metaReq.result;
        if (!meta) throw conflictError();
        if (replace) {
          const current = assembleSnapshot(
            meta,
            colReqs.map((r) => r.result || []),
          );
          if (!same(base, current)) throw conflictError();
          const written = writeSnapshotIntoTx(tx, current, next);
          meta.settings = written.settings;
          meta.order = written.order;
        } else {
          stale = expectedRevision !== undefined && meta.revision !== expectedRevision;
          for (const [i, { name, id, old, value }] of edits.entries()) {
            const current = checks[i].result;
            if (!same(old, current) && (!value || !same(value, current))) throw conflictError();
            if (value) tx.objectStore(name).put(value);
            else tx.objectStore(name).delete(id);
          }
          for (const name of new Set(edits.map((e) => e.name))) {
            const ids = new Set(meta.order[name] || []);
            for (const e of edits) {
              if (e.name !== name) continue;
              if (e.value) ids.add(e.id);
              else ids.delete(e.id);
            }
            meta.order[name] = stale ? [...ids] : next[name].map((row) => row.id);
          }
          for (const key of Object.keys(next)) {
            if (!collections.includes(key) && !same(next[key], base[key])) {
              meta.settings[key] = next[key];
            }
          }
        }
        let seq = meta.outboxSeq || 0;
        for (const op of ops) {
          seq++;
          outboxStore.put({ ...op, seq });
        }
        meta.outboxSeq = seq;
        meta.revision = token;
        metaStore.put(meta, 'state');
        nextMeta = meta;
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
  });
}

export function applyAccountRemote(
  db,
  {
    cursor,
    appliedOpIds = [],
    nextSnapshot,
    recordVersions,
    prefsVersion,
    migrationDone,
    lastSyncedAt = Date.now(),
    clearOutbox = false,
  },
) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DATA_STORES, 'readwrite');
    const metaStore = tx.objectStore('meta');
    const outboxStore = tx.objectStore('outbox');
    const metaReq = metaStore.get('state');
    const colReqs = collections.map((name) => tx.objectStore(name).getAll());
    let output, failure;
    tx.onabort = () => reject(failure || tx.error || Error('abort'));
    tx.oncomplete = () => resolve(output);
    colReqs.at(-1).onsuccess = () => {
      try {
        const meta = metaReq.result || defaultMeta();
        const current = assembleSnapshot(
          meta.revision ? meta : null,
          colReqs.map((r) => r.result || []),
        );
        if (nextSnapshot) {
          const written = writeSnapshotIntoTx(tx, current, nextSnapshot);
          meta.settings = written.settings;
          meta.order = written.order;
        }
        if (clearOutbox) {
          outboxStore.clear();
        } else {
          for (const opId of appliedOpIds) outboxStore.delete(opId);
        }
        if (Number.isSafeInteger(cursor) && cursor >= (meta.cursor || 0)) meta.cursor = cursor;
        if (recordVersions) meta.recordVersions = recordVersions;
        if (Number.isSafeInteger(prefsVersion)) meta.prefsVersion = prefsVersion;
        if (typeof migrationDone === 'boolean') meta.migrationDone = migrationDone;
        if (lastSyncedAt !== undefined) meta.lastSyncedAt = lastSyncedAt;
        meta.revision = crypto.randomUUID();
        metaStore.put(meta, 'state');
        output = { meta, snapshot: nextSnapshot || current };
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
  });
}

export async function getMediaCache(db, sha256) {
  const tx = db.transaction(['mediaCache'], 'readonly');
  return (await awaitRequest(tx.objectStore('mediaCache').get(sha256))) || null;
}

export function putMediaCache(db, entry) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['mediaCache'], 'readwrite');
    tx.objectStore('mediaCache').put(entry);
    tx.oncomplete = () => resolve(entry);
    tx.onabort = () => reject(tx.error || Error('abort'));
  });
}

export async function getAllMediaCache(db) {
  const tx = db.transaction(['mediaCache'], 'readonly');
  return (await awaitRequest(tx.objectStore('mediaCache').getAll())) || [];
}

export async function listPendingMedia(db, hashes) {
  const all = await getAllMediaCache(db);
  const wanted = hashes ? new Set(hashes) : null;
  return all.filter((item) => !item.uploaded && (!wanted || wanted.has(item.sha256)));
}
