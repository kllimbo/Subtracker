import { ApiError, mediaApi as defaultMediaApi, syncApi as defaultSyncApi } from '../services/api.js';
import {
  applyAccountRemote,
  commitAccountLocal,
  deleteAccountDb,
  getAllMediaCache,
  getMediaCache,
  initializeAccountState,
  listPendingMedia,
  openAccountDb,
  putMediaCache,
  readAccountState,
} from './account-db.js';
import {
  applyServerDeltaToSnapshot,
  buildMigrationPayload,
  buildOutboxOps,
  bytesToBase64,
  parseIconDataUrl,
  sha256Hex,
} from './sync-codec.js';

const DEFAULT_BACKOFF_MS = [2000, 5000, 15000, 30000, 60000];
const MAX_BATCH = 200;

function stripViewFields(data) {
  const saved = { ...data };
  delete saved.tab;
  delete saved.query;
  delete saved.currentId;
  return saved;
}

function collectIconHashesFromSnapshot(snapshot) {
  const hashes = new Set();
  const scan = (item) => {
    if (item?.iconSha256 && /^[a-f0-9]{64}$/.test(item.iconSha256)) hashes.add(item.iconSha256);
  };
  for (const s of snapshot?.subscriptions || []) scan(s);
  for (const row of snapshot?.trash || []) scan(row?.entry);
  for (const c of snapshot?.customCatalog || []) scan(c);
  return hashes;
}

function collectIconHashesFromOps(ops) {
  const hashes = new Set();
  for (const op of ops) {
    const hash = op?.data?.iconSha256;
    if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) hashes.add(hash);
  }
  return hashes;
}

function stripOpMeta(op) {
  const payload = {
    opId: op.opId,
    entity: op.entity,
    action: op.action,
    clientUpdatedAt: op.clientUpdatedAt,
  };
  if (op.entity !== 'preferences' && op.id !== undefined) payload.id = op.id;
  if (op.baseVersion !== undefined) payload.baseVersion = op.baseVersion;
  if (op.data !== undefined) payload.data = op.data;
  return payload;
}

async function prepareItemsWithMedia(items, prevMap, mediaEntries) {
  let changed = false;
  const result = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const prev = prevMap.get(item.id);
    if (item.iconData) {
      if (prev && prev.iconData === item.iconData && prev.iconSha256) {
        if (item.iconSha256 !== prev.iconSha256) {
          result[i] = { ...item, iconSha256: prev.iconSha256 };
          changed = true;
        } else {
          result[i] = item;
        }
      } else {
        const parsed = parseIconDataUrl(item.iconData);
        if (parsed) {
          const sha256 = await sha256Hex(parsed.bytes);
          mediaEntries.push({
            sha256,
            contentType: parsed.contentType,
            dataBase64: parsed.dataBase64,
            dataUrl: item.iconData,
            uploaded: false,
          });
          if (item.iconSha256 !== sha256) {
            result[i] = { ...item, iconSha256: sha256 };
            changed = true;
          } else {
            result[i] = item;
          }
        } else {
          result[i] = item;
        }
      }
    } else if (prev && prev.iconData && item.iconSha256) {
      result[i] = { ...item, iconSha256: '' };
      changed = true;
    } else {
      result[i] = item;
    }
  }
  return { items: changed ? result : items, changed };
}

export function createAccountRepository(userId, options = {}) {
  const {
    idbFactory = globalThis.indexedDB,
    syncApi = defaultSyncApi,
    mediaApi = defaultMediaApi,
    onStatusChange = () => {},
    onAuthExpired = () => {},
    isOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
    autoSync = true,
    backoffMs = DEFAULT_BACKOFF_MS,
    now = () => Date.now(),
  } = options;

  let db = null;
  let revision = '';
  let destroyed = false;
  let refreshListener = null;
  let syncPromise = null;
  let syncQueued = false;
  let retryTimer = null;
  let retryAttempt = 0;
  let channel = null;

  const status = {
    state: 'idle',
    pending: 0,
    lastSyncedAt: null,
    error: null,
  };

  function emitStatus(patch) {
    Object.assign(status, patch);
    onStatusChange({ ...status });
  }

  function clearRetry() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRetry() {
    if (destroyed || !autoSync) return;
    clearRetry();
    const delay = backoffMs[Math.min(retryAttempt, backoffMs.length - 1)];
    retryAttempt++;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!destroyed && isOnline()) void syncNow();
    }, delay);
  }

  function notifySiblings() {
    try {
      channel?.postMessage('changed');
    } catch {
      /* Ignore closed channel. */
    }
  }

  function triggerRefresh() {
    if (typeof refreshListener === 'function') refreshListener();
  }

  const onOnline = () => {
    if (destroyed || !autoSync) return;
    retryAttempt = 0;
    clearRetry();
    void syncNow();
  };

  const onVisibility = () => {
    if (destroyed || !autoSync || typeof document === 'undefined' || document.hidden) return;
    if (isOnline() && status.state !== 'auth_expired') void syncNow();
  };

  async function ensureMediaEntriesSaved(entries) {
    for (const entry of entries) {
      const existing = await getMediaCache(db, entry.sha256);
      if (!existing) await putMediaCache(db, entry);
      else if (!existing.dataUrl && entry.dataUrl) {
        await putMediaCache(db, { ...existing, dataUrl: entry.dataUrl });
      }
    }
  }

  async function prepareSnapshotForCommit(base, next) {
    const mediaEntries = [];
    const baseSubs = new Map((base?.subscriptions || []).map((s) => [s.id, s]));
    const baseCat = new Map((base?.customCatalog || []).map((c) => [c.id, c]));
    const subsResult = await prepareItemsWithMedia(next.subscriptions || [], baseSubs, mediaEntries);
    const catResult = await prepareItemsWithMedia(next.customCatalog || [], baseCat, mediaEntries);
    await ensureMediaEntriesSaved(mediaEntries);
    if (!subsResult.changed && !catResult.changed) return next;
    return {
      ...next,
      subscriptions: subsResult.items,
      customCatalog: catResult.items,
    };
  }

  async function uploadPendingMedia(hashes) {
    const pending = await listPendingMedia(db, hashes);
    for (const entry of pending) {
      if (destroyed) return;
      await mediaApi.upload({
        contentType: entry.contentType,
        dataBase64: entry.dataBase64,
      });
      await putMediaCache(db, { ...entry, uploaded: true });
    }
  }

  async function buildMediaDataUrlMap() {
    const all = await getAllMediaCache(db);
    const map = new Map();
    for (const entry of all) {
      if (entry.sha256 && entry.dataUrl) map.set(entry.sha256, entry.dataUrl);
    }
    return map;
  }

  async function hydrateMissingMedia(snapshot) {
    if (destroyed || !db) return false;
    const needed = new Set();
    const check = (item) => {
      if (item?.iconSha256 && !item.iconData && /^[a-f0-9]{64}$/.test(item.iconSha256)) {
        needed.add(item.iconSha256);
      }
    };
    for (const s of snapshot?.subscriptions || []) check(s);
    for (const row of snapshot?.trash || []) check(row?.entry);
    for (const c of snapshot?.customCatalog || []) check(c);
    if (!needed.size) return false;

    const mediaByHash = await buildMediaDataUrlMap();
    for (const sha256 of needed) {
      if (mediaByHash.has(sha256) || !isOnline()) continue;
      try {
        const blob = await mediaApi.fetchBlob(sha256);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const actualHash = await sha256Hex(bytes);
        if (actualHash !== sha256) continue;
        const contentType = /^image\/(png|jpeg|webp)$/i.test(blob.type)
          ? blob.type.toLowerCase()
          : 'image/webp';
        const dataBase64 = bytesToBase64(bytes);
        const dataUrl = `data:${contentType};base64,${dataBase64}`;
        await putMediaCache(db, { sha256, contentType, dataBase64, dataUrl, uploaded: true });
        mediaByHash.set(sha256, dataUrl);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) throw error;
      }
    }

    let updated = false;
    const patchItem = (item) => {
      if (item?.iconSha256 && !item.iconData && mediaByHash.has(item.iconSha256)) {
        updated = true;
        return { ...item, iconData: mediaByHash.get(item.iconSha256) };
      }
      return item;
    };
    const nextSnapshot = {
      ...snapshot,
      subscriptions: snapshot.subscriptions.map(patchItem),
      trash: snapshot.trash.map((row) => ({ ...row, entry: patchItem(row.entry) })),
      customCatalog: snapshot.customCatalog.map(patchItem),
    };
    if (!updated) return false;
    const result = await applyAccountRemote(db, { nextSnapshot, lastSyncedAt: undefined });
    revision = result.meta.revision;
    notifySiblings();
    triggerRefresh();
    return true;
  }

  async function start(seed) {
    if (destroyed) throw Error('Repository destroyed');
    db = await openAccountDb(userId, idbFactory);
    const initial = stripViewFields(seed);
    const initialized = await initializeAccountState(db, initial);
    revision = initialized.meta.revision;
    const state = await readAccountState(db);
    revision = state.meta?.revision || revision;
    emitStatus({
      state: isOnline() ? 'idle' : 'offline',
      pending: state.outbox.length,
      lastSyncedAt: state.meta?.lastSyncedAt || null,
      error: null,
    });
    return state.snapshot;
  }

  async function read() {
    if (!db || destroyed) return null;
    const state = await readAccountState(db);
    if (state.meta) revision = state.meta.revision;
    emitStatus({ pending: state.outbox.length, lastSyncedAt: state.meta?.lastSyncedAt || null });
    return state.snapshot;
  }

  async function commit(base, next, replace = false) {
    if (!db || destroyed) throw Error('Account storage not active');
    const cleanNext = stripViewFields(next);
    const prepared = await prepareSnapshotForCommit(base, cleanNext);
    const stateBefore = await readAccountState(db);
    const ops = buildOutboxOps(
      base,
      prepared,
      stateBefore.meta?.recordVersions || {},
      stateBefore.meta?.prefsVersion || 0,
      now(),
    );
    const result = await commitAccountLocal(db, {
      base,
      next: prepared,
      ops,
      expectedRevision: replace ? undefined : revision,
      replace,
    });
    if (!result.stale) revision = result.meta.revision;
    emitStatus({ pending: stateBefore.outbox.length + ops.length });
    notifySiblings();
    if (autoSync && ops.length > 0 && status.state !== 'auth_expired') {
      void syncNow();
    }
    return result.saved;
  }

  async function runSyncOnce() {
    if (destroyed || !db) return { ok: false, skipped: true };
    if (!isOnline()) {
      const st = await readAccountState(db);
      emitStatus({ state: 'offline', pending: st.outbox.length, error: null });
      return { ok: false, offline: true };
    }
    emitStatus({ state: 'syncing', error: null });
    let remoteChanged = false;
    try {
      while (!destroyed && db) {
        const state = await readAccountState(db);
        const batch = state.outbox.slice(0, MAX_BATCH);
        const opHashes = collectIconHashesFromOps(batch);
        if (opHashes.size > 0) await uploadPendingMedia(opHashes);

        const response = await syncApi.sync({
          sinceCursor: state.meta?.cursor || 0,
          ops: batch.map(stripOpMeta),
        });
        const appliedSet = new Set(Array.isArray(response?.applied) ? response.applied : []);
        const latest = await readAccountState(db);
        const remainingOutbox = latest.outbox.filter((op) => !appliedSet.has(op.opId));
        const blockedRecords = new Set();
        let prefsBlocked = false;
        for (const op of remainingOutbox) {
          if (op.entity === 'preferences') prefsBlocked = true;
          else if (op.id) blockedRecords.add(`${op.entity}:${op.id}`);
        }

        const incomingRecords = Array.isArray(response?.changes?.records)
          ? response.changes.records
          : [];
        const recordVersions = { ...(latest.meta?.recordVersions || {}) };
        const applicableRecords = [];
        for (const rec of incomingRecords) {
          if (rec && Number.isSafeInteger(rec.version)) {
            recordVersions[`${rec.entity}:${rec.id}`] = rec.version;
          }
          if (!blockedRecords.has(`${rec.entity}:${rec.id}`)) applicableRecords.push(rec);
        }

        const incomingPrefs = response?.changes?.preferences;
        let prefsVersion = latest.meta?.prefsVersion || 0;
        if (incomingPrefs && Number.isSafeInteger(incomingPrefs.version)) {
          prefsVersion = incomingPrefs.version;
        }
        const applicablePrefs = prefsBlocked ? undefined : incomingPrefs;

        const mediaByHash = await buildMediaDataUrlMap();
        const merged = applyServerDeltaToSnapshot(
          latest.snapshot,
          { records: applicableRecords, preferences: applicablePrefs },
          {
            now: now(),
            mediaByHash,
            recordVersions,
            prefsVersion,
          },
        );
        const applied = await applyAccountRemote(db, {
          cursor: response?.cursor,
          appliedOpIds: [...appliedSet],
          nextSnapshot: merged.changed ? merged.snapshot : null,
          recordVersions: merged.recordVersions,
          prefsVersion: merged.prefsVersion,
          lastSyncedAt: now(),
        });
        revision = applied.meta.revision;
        if (merged.changed) remoteChanged = true;

        const left = remainingOutbox.length;
        if (left === 0 || batch.length === 0 || appliedSet.size === 0) {
          retryAttempt = 0;
          clearRetry();
          emitStatus({
            state: 'synced',
            pending: left,
            lastSyncedAt: applied.meta.lastSyncedAt,
            error: null,
          });
          if (remoteChanged) {
            notifySiblings();
            triggerRefresh();
          }
          await hydrateMissingMedia(applied.snapshot);
          return { ok: true, pending: left, changed: remoteChanged };
        }
      }
      return { ok: true, pending: 0, changed: remoteChanged };
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        clearRetry();
        emitStatus({ state: 'auth_expired', error: 'auth_expired' });
        onAuthExpired();
        return { ok: false, authExpired: true };
      }
      emitStatus({
        state: 'error',
        error: error instanceof ApiError ? error.code : 'network_error',
      });
      scheduleRetry();
      return { ok: false, error: error instanceof ApiError ? error.code : 'network_error' };
    }
  }

  function syncNow() {
    if (destroyed || !db) return Promise.resolve({ ok: false, skipped: true });
    if (syncPromise) {
      syncQueued = true;
      return syncPromise;
    }
    syncPromise = (async () => {
      let lastResult;
      do {
        syncQueued = false;
        lastResult = await runSyncOnce();
      } while (syncQueued && !destroyed && status.state !== 'auth_expired');
      return lastResult;
    })().finally(() => {
      syncPromise = null;
    });
    return syncPromise;
  }

  async function migrate(localSnapshot, mode, migrationId = crypto.randomUUID()) {
    if (!db || destroyed) throw Error('Account storage not active');
    const current = await readAccountState(db);
    let source = stripViewFields(localSnapshot);
    if (mode !== 'keep_cloud') {
      source = await prepareSnapshotForCommit(
        { subscriptions: [], customCatalog: [], trash: [] },
        source,
      );
      const hashes = collectIconHashesFromSnapshot(source);
      if (hashes.size > 0) await uploadPendingMedia(hashes);
    }
    const payload = buildMigrationPayload(source, mode, migrationId);
    const response = await syncApi.migrate(payload);
    const mediaByHash = await buildMediaDataUrlMap();
    const emptyBase = {
      ...current.snapshot,
      subscriptions: [],
      customCatalog: [],
      trash: [],
    };
    const merged = applyServerDeltaToSnapshot(
      emptyBase,
      {
        records: response?.changes?.records || [],
        preferences: response?.changes?.preferences,
      },
      { now: now(), mediaByHash, recordVersions: {}, prefsVersion: 0 },
    );
    const applied = await applyAccountRemote(db, {
      cursor: response?.cursor || 0,
      nextSnapshot: merged.snapshot,
      recordVersions: merged.recordVersions,
      prefsVersion: merged.prefsVersion,
      migrationDone: true,
      clearOutbox: true,
      lastSyncedAt: now(),
    });
    revision = applied.meta.revision;
    emitStatus({
      state: 'synced',
      pending: 0,
      lastSyncedAt: applied.meta.lastSyncedAt,
      error: null,
    });
    notifySiblings();
    triggerRefresh();
    await hydrateMissingMedia(applied.snapshot);
    return applied.snapshot;
  }

  async function getPendingCount() {
    if (!db || destroyed) return 0;
    const state = await readAccountState(db);
    return state.outbox.length;
  }

  function getStatus() {
    return { ...status };
  }

  function listen(refresh) {
    refreshListener = refresh;
    if (typeof BroadcastChannel === 'function') {
      channel = new BroadcastChannel('subio-account-' + userId);
      channel.onmessage = () => {
        if (!destroyed) triggerRefresh();
      };
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
  }

  function close() {
    clearRetry();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
    channel?.close();
    channel = null;
    db?.close();
    db = null;
    refreshListener = null;
  }

  async function destroy() {
    destroyed = true;
    close();
    await deleteAccountDb(userId, idbFactory);
  }

  return {
    get active() {
      return !!db && !destroyed;
    },
    start,
    read,
    commit,
    listen,
    close,
    syncNow,
    migrate,
    getPendingCount,
    getStatus,
    destroy,
  };
}
