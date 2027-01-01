import { ACCOUNT_SESSION_KEY, ACCOUNTS_ENABLED } from '../core/config.js';
import { reportError } from '../core/errors.js';
import { accountState, initialData, model, persistence, syncStatus } from '../core/state.js';
import { createAccountRepository } from '../storage/account-repository.js';
import { pullUpdates, resetPersistenceState } from '../storage/persistence.js';
import {
  activeRepository,
  currentSession,
  localDatabase,
  setActiveRepository,
} from '../storage/repository.js';
import { ApiError, authApi } from './api.js';
import { normalizeBillingDays } from '../subscriptions/transitions.js';

const DEVICE_PRESERVED_KEYS = [
  'theme',
  'language',
  'addPosition',
  'navTransparency',
  'sortMode',
  'notificationsEnabled',
  'privatePush',
  'pushRevision',
  'dismissedRemindersDate',
  'rate',
  'eurRate',
  'rateDate',
  'rateManual',
  'rateMode',
  'rateSourceAt',
  'rateFetchedAt',
];

const listeners = new Set();
let activeAccountRepo = null;

function notify() {
  for (const listener of listeners) {
    try {
      listener({ account: { ...accountState }, sync: { ...syncStatus } });
    } catch (error) {
      reportError('auth/listener', error);
    }
  }
}

export function onAccountChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readStoredHint() {
  try {
    const raw = localStorage.getItem(ACCOUNT_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.userId !== 'string' ||
      !/^[\w.:-]{1,200}$/.test(parsed.userId)
    ) {
      return null;
    }
    return {
      userId: parsed.userId,
      email: typeof parsed.email === 'string' ? parsed.email : '',
      emailVerified: Boolean(parsed.emailVerified),
    };
  } catch {
    return null;
  }
}

function writeStoredHint(user) {
  try {
    if (!user) {
      localStorage.removeItem(ACCOUNT_SESSION_KEY);
      return;
    }
    localStorage.setItem(
      ACCOUNT_SESSION_KEY,
      JSON.stringify({
        userId: user.id,
        email: user.email || '',
        emailVerified: Boolean(user.emailVerified),
      }),
    );
  } catch (error) {
    reportError('auth/session-hint', error);
  }
}

function updateCloudStatus(status) {
  syncStatus.cloudState = status.state;
  syncStatus.cloudPending = status.pending || 0;
  syncStatus.cloudLastSyncedAt = status.lastSyncedAt || null;
  syncStatus.cloudError = status.error || null;
  notify();
}

function extractDeviceSettings(snapshot) {
  const out = {};
  for (const key of DEVICE_PRESERVED_KEYS) {
    if (Object.hasOwn(snapshot, key)) out[key] = snapshot[key];
  }
  return out;
}

function createRepo(userId, repoOptions = {}) {
  return createAccountRepository(userId, {
    ...repoOptions,
    onStatusChange: updateCloudStatus,
    onAuthExpired: () => {
      syncStatus.cloudState = 'auth_expired';
      syncStatus.cloudError = 'auth_expired';
      notify();
    },
  });
}

function buildAccountSeed(baseSnapshot) {
  return {
    ...initialData(),
    ...extractDeviceSettings(baseSnapshot || model.snapshot),
  };
}

export function restoreStoredAccountSession(options = {}) {
  if (!ACCOUNTS_ENABLED && !options.forceEnable) return null;
  const hint = readStoredHint();
  if (!hint) return null;
  activeAccountRepo = setActiveRepository({ kind: 'account', userId: hint.userId }, (id) =>
    createRepo(id, options.repoOptions),
  );
  accountState.user = {
    id: hint.userId,
    email: hint.email,
    emailVerified: hint.emailVerified,
  };
  accountState.sessionId = null;
  syncStatus.cloudState =
    typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'idle';
  notify();
  return activeAccountRepo;
}

async function activateAuthenticatedSession(result, repoOptions = {}) {
  const user = result?.user;
  if (!user?.id) throw new ApiError(500, 'invalid_auth_response');
  const localSnapshot = structuredClone(model.snapshot);
  const previousRepo = activeAccountRepo;
  if (previousRepo && currentSession().userId !== user.id) {
    previousRepo.close?.();
    activeAccountRepo = null;
  }
  const repo = setActiveRepository({ kind: 'account', userId: user.id }, (id) =>
    createRepo(id, repoOptions),
  );
  activeAccountRepo = repo;
  const started = await repo.start(buildAccountSeed(localSnapshot), false);
  repo.listen(pullUpdates);
  await resetPersistenceState({ ...started, sortMode: started.sortMode || 'early' });
  normalizeBillingDays();
  persistence.storageBlocked = false;
  persistence.ready = true;
  writeStoredHint(user);
  accountState.user = {
    id: user.id,
    email: user.email || '',
    emailVerified: Boolean(user.emailVerified),
  };
  accountState.sessionId = result.sessionId || null;
  const hasLocalData =
    (localSnapshot.subscriptions?.length || 0) > 0 || (localSnapshot.customCatalog?.length || 0) > 0;
  accountState.needsMigration = hasLocalData;
  notify();
  return { user: accountState.user, localSnapshot, needsMigration: hasLocalData, repo };
}

export async function verifyAccountSessionInBackground() {
  if (currentSession().kind !== 'account' || !activeAccountRepo) return { ok: false, skipped: true };
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    updateCloudStatus({ ...activeAccountRepo.getStatus(), state: 'offline' });
    return { ok: false, offline: true };
  }
  try {
    const me = await authApi.me();
    if (me?.user?.id && me.user.id === currentSession().userId) {
      accountState.user = {
        id: me.user.id,
        email: me.user.email || '',
        emailVerified: Boolean(me.user.emailVerified),
      };
      accountState.sessionId = me.sessionId || null;
      writeStoredHint(accountState.user);
      notify();
    }
    return await activeAccountRepo.syncNow();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      syncStatus.cloudState = 'auth_expired';
      syncStatus.cloudError = 'auth_expired';
      notify();
      return { ok: false, authExpired: true };
    }
    syncStatus.cloudState = 'error';
    syncStatus.cloudError = error instanceof ApiError ? error.code : 'network_error';
    notify();
    return { ok: false, error: syncStatus.cloudError };
  }
}

export async function registerAccount({ email, password, deviceLabel = '' }, repoOptions) {
  accountState.loading = true;
  notify();
  try {
    const result = await authApi.register({ email, password, deviceLabel });
    return await activateAuthenticatedSession(result, repoOptions);
  } finally {
    accountState.loading = false;
    notify();
  }
}

export async function loginAccount({ email, password, deviceLabel = '' }, repoOptions) {
  accountState.loading = true;
  notify();
  try {
    const result = await authApi.login({ email, password, deviceLabel });
    return await activateAuthenticatedSession(result, repoOptions);
  } finally {
    accountState.loading = false;
    notify();
  }
}

export async function migrateLocalToCloud(mode, localSnapshot) {
  if (!activeAccountRepo) throw Error('No active account session');
  if (!['merge', 'replace', 'keep_cloud'].includes(mode)) throw Error('Invalid migration mode');
  const source = localSnapshot || (await localDatabase.read()) || initialData();
  const nextSnapshot = await activeAccountRepo.migrate(source, mode);
  await resetPersistenceState({ ...nextSnapshot, sortMode: nextSnapshot.sortMode || 'early' });
  normalizeBillingDays();
  accountState.needsMigration = false;
  notify();
  return nextSnapshot;
}

export async function syncAccountNow() {
  if (!activeAccountRepo) return { ok: false, skipped: true };
  const result = await activeAccountRepo.syncNow();
  if (result?.changed) {
    const fresh = await activeAccountRepo.read();
    if (fresh) {
      await resetPersistenceState({ ...fresh, sortMode: fresh.sortMode || 'early' });
      normalizeBillingDays();
    }
  }
  return result;
}

export async function logoutAccount({ force = false } = {}) {
  const repo = activeAccountRepo;
  if (repo) {
    const pendingCount = await repo.getPendingCount();
    if (pendingCount > 0 && !force) {
      return { blocked: true, pendingCount };
    }
  }
  const deviceSettings = extractDeviceSettings(model.snapshot);
  try {
    await authApi.logout();
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) {
      reportError('auth/logout', error);
    }
  }
  writeStoredHint(null);
  activeAccountRepo = null;
  if (repo) await repo.destroy();
  setActiveRepository({ kind: 'local' });
  const wasActive = localDatabase.active;
  const localSnapshot =
    (wasActive ? await localDatabase.read() : null) || (await localDatabase.start(initialData(), false));
  if (!wasActive && typeof window !== 'undefined' && typeof document !== 'undefined') {
    localDatabase.listen(pullUpdates);
  }
  await resetPersistenceState({
    ...localSnapshot,
    ...deviceSettings,
    sortMode: deviceSettings.sortMode || localSnapshot.sortMode || 'early',
  });
  normalizeBillingDays();
  accountState.user = null;
  accountState.sessionId = null;
  accountState.needsMigration = false;
  syncStatus.cloudState = 'local';
  syncStatus.cloudPending = 0;
  syncStatus.cloudLastSyncedAt = null;
  syncStatus.cloudError = null;
  notify();
  return { blocked: false, ok: true };
}

export async function deleteAccount(password) {
  const repo = activeAccountRepo;
  const deviceSettings = extractDeviceSettings(model.snapshot);
  await authApi.deleteAccount(password);
  writeStoredHint(null);
  activeAccountRepo = null;
  if (repo) await repo.destroy();
  setActiveRepository({ kind: 'local' });
  const wasActive = localDatabase.active;
  const localSnapshot =
    (wasActive ? await localDatabase.read() : null) || (await localDatabase.start(initialData(), false));
  if (!wasActive && typeof window !== 'undefined' && typeof document !== 'undefined') {
    localDatabase.listen(pullUpdates);
  }
  await resetPersistenceState({
    ...localSnapshot,
    ...deviceSettings,
    sortMode: deviceSettings.sortMode || localSnapshot.sortMode || 'early',
  });
  normalizeBillingDays();
  accountState.user = null;
  accountState.sessionId = null;
  accountState.needsMigration = false;
  syncStatus.cloudState = 'local';
  syncStatus.cloudPending = 0;
  syncStatus.cloudLastSyncedAt = null;
  syncStatus.cloudError = null;
  notify();
  return { ok: true };
}

export function getActiveAccountRepository() {
  return activeAccountRepo;
}

export function isAccountMode() {
  return currentSession().kind === 'account' && activeRepository() === activeAccountRepo;
}

export const verifyEmail = (token) => authApi.verifyEmail(token);
export const requestPasswordReset = (email) => authApi.requestReset(email);
export const resetPassword = (token, password) => authApi.resetPassword(token, password);
export const changePassword = (currentPassword, newPassword) =>
  authApi.changePassword(currentPassword, newPassword);
export const listSessions = () => authApi.listSessions();
export const revokeSession = (id) => authApi.revokeSession(id);
