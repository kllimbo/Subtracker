import { accountState, syncStatus } from '../core/state.js';
import { appLocale } from '../locales/format.js';
import { translate, translateSubtree } from '../locales/translate.js';
import { ApiError } from '../services/api.js';
import {
  changePassword,
  deleteAccount,
  listSessions,
  loginAccount,
  logoutAccount,
  migrateLocalToCloud,
  onAccountChange,
  registerAccount,
  requestPasswordReset,
  resetPassword,
  revokeSession,
  syncAccountNow,
  verifyEmail,
} from '../services/auth.js';
import { confirmDialog, toast } from './dialogs.js';
import { $, esc } from './dom.js';
import { render } from './render.js';

const TOKEN_HEX = /^[a-f0-9]{64}$/i;
let accountListenerBound = false;
let pendingUrlHandled = false;

function mapAccountError(error) {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_credentials' || error.status === 401) {
      return translate('account_err_invalid_credentials');
    }
    if (error.code === 'email_exists' || error.status === 409) {
      return translate('account_err_email_exists');
    }
    if (
      error.code === 'invalid_credentials_format' ||
      error.code === 'invalid_email' ||
      error.code === 'invalid_password_format'
    ) {
      return translate('account_err_invalid_format');
    }
    if (error.code === 'invalid_token' || error.code === 'invalid_or_expired_token') {
      return translate('account_err_invalid_token');
    }
    if (error.code === 'rate_limited' || error.status === 429) {
      return translate('account_err_rate_limited');
    }
  }
  if (error instanceof TypeError || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return translate('account_err_network');
  }
  return translate('account_err_generic');
}

function closeDialog() {
  const root = $('#dialog-root');
  if (root) root.innerHTML = '';
}

function showDialog(html) {
  const root = $('#dialog-root');
  if (!root) return null;
  root.innerHTML = `<div class="dialog-backdrop">${html}</div>`;
  const backdrop = root.querySelector('.dialog-backdrop');
  backdrop.onclick = (e) => {
    if (e.target === backdrop) closeDialog();
  };
  root.querySelectorAll('.cancel').forEach((btn) => {
    btn.onclick = closeDialog;
  });
  translateSubtree(root);
  return root;
}

function setFormError(root, message) {
  const el = root.querySelector('#account-form-error');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = message;
  el.classList.remove('hidden');
}

function statusBadgeInfo() {
  if (syncStatus.cloudState === 'auth_expired') {
    return { label: translate('account_auth_expired'), cls: 'red' };
  }
  if (syncStatus.cloudState === 'error') {
    return { label: translate('account_sync_error'), cls: 'red' };
  }
  if (syncStatus.cloudState === 'syncing') {
    return { label: translate('account_syncing'), cls: 'blue' };
  }
  if (syncStatus.cloudState === 'offline') {
    return syncStatus.cloudPending > 0
      ? {
          label: translate('account_sync_offline_pending', { count: syncStatus.cloudPending }),
          cls: 'amber',
        }
      : { label: translate('offline'), cls: 'amber' };
  }
  return { label: translate('account_synced'), cls: 'blue' };
}

function formatSessionDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(appLocale(), {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function openAuthDialog(mode = 'login', initialEmail = '') {
  const isRegister = mode === 'register';
  const title = translate(isRegister ? 'account_register' : 'account_sign_in');
  const root = showDialog(
    `<form class="dialog account-dialog" id="account-auth-form" role="dialog" aria-modal="true">
      <h3>${esc(title)}</h3>
      <p>${esc(translate('account_signed_out_hint'))}</p>
      <label class="account-field">${esc(translate('account_email'))}
        <input id="account-email" type="email" autocomplete="email" required value="${esc(initialEmail)}">
      </label>
      <label class="account-field">${esc(translate('account_password'))}
        <input id="account-password" type="password" autocomplete="${isRegister ? 'new-password' : 'current-password'}" minlength="8" maxlength="200" placeholder="${esc(translate('account_password_hint'))}" required>
      </label>
      ${isRegister ? '' : `<button type="button" class="account-link-button" id="account-open-reset">${esc(translate('account_forgot_password'))}</button>`}
      <p class="account-error hidden" id="account-form-error" role="alert"></p>
      <div class="dialog-actions">
        <button type="button" class="cancel">${esc(translate('cancel'))}</button>
        <button type="submit" class="confirm primary" id="account-auth-submit">${esc(title)}</button>
      </div>
    </form>`,
  );
  if (!root) return;
  const form = root.querySelector('#account-auth-form');
  const emailInput = root.querySelector('#account-email');
  const passwordInput = root.querySelector('#account-password');
  const submitBtn = root.querySelector('#account-auth-submit');
  const resetBtn = root.querySelector('#account-open-reset');
  if (resetBtn) {
    resetBtn.onclick = () => openResetDialog('', emailInput.value.trim());
  }
  form.onsubmit = async (e) => {
    e.preventDefault();
    setFormError(root, '');
    const email = emailInput.value.trim();
    const password = passwordInput.value;
    if (!email || password.length < 8) {
      setFormError(root, translate('account_err_invalid_format'));
      return;
    }
    submitBtn.disabled = true;
    try {
      const result = isRegister
        ? await registerAccount({ email, password })
        : await loginAccount({ email, password });
      closeDialog();
      if (result.needsMigration) {
        openMigrationDialog(result.localSnapshot);
      } else {
        await syncAccountNow();
        render();
      }
    } catch (error) {
      setFormError(root, mapAccountError(error));
    } finally {
      submitBtn.disabled = false;
    }
  };
  (initialEmail ? passwordInput : emailInput).focus();
}

function openMigrationDialog(localSnapshot) {
  const root = showDialog(
    `<div class="dialog account-dialog" id="account-migrate-dialog" role="dialog" aria-modal="true">
      <h3>${esc(translate('account_migrate_title'))}</h3>
      <p>${esc(translate('account_migrate_desc'))}</p>
      <div class="account-choices">
        <button type="button" class="account-choice" data-migrate-mode="merge">
          <b>${esc(translate('account_migrate_merge'))}</b>
          <small>${esc(translate('account_migrate_merge_hint'))}</small>
        </button>
        <button type="button" class="account-choice" data-migrate-mode="keep_cloud">
          <b>${esc(translate('account_migrate_keep_cloud'))}</b>
          <small>${esc(translate('account_migrate_keep_cloud_hint'))}</small>
        </button>
        <button type="button" class="account-choice danger" data-migrate-mode="replace">
          <b>${esc(translate('account_migrate_replace'))}</b>
          <small>${esc(translate('account_migrate_replace_hint'))}</small>
        </button>
      </div>
      <p class="account-error hidden" id="account-form-error" role="alert"></p>
      <div class="dialog-actions">
        <button type="button" class="cancel">${esc(translate('close'))}</button>
      </div>
    </div>`,
  );
  if (!root) return;
  const buttons = [...root.querySelectorAll('[data-migrate-mode]')];
  buttons.forEach((btn) => {
    btn.onclick = async () => {
      setFormError(root, '');
      buttons.forEach((b) => (b.disabled = true));
      try {
        await migrateLocalToCloud(btn.dataset.migrateMode, localSnapshot);
        closeDialog();
        render();
      } catch (error) {
        setFormError(root, mapAccountError(error));
        buttons.forEach((b) => (b.disabled = false));
      }
    };
  });
}

function openVerifyEmailDialog(prefillToken = '') {
  const root = showDialog(
    `<form class="dialog account-dialog" id="account-verify-form" role="dialog" aria-modal="true">
      <h3>${esc(translate('account_verify_email'))}</h3>
      <p>${esc(translate('account_verify_hint'))}</p>
      <label class="account-field">${esc(translate('account_token'))}
        <input id="account-verify-token" type="text" autocomplete="one-time-code" required value="${esc(prefillToken)}">
      </label>
      <p class="account-error hidden" id="account-form-error" role="alert"></p>
      <div class="dialog-actions">
        <button type="button" class="cancel">${esc(translate('cancel'))}</button>
        <button type="submit" class="confirm primary">${esc(translate('account_verify_email'))}</button>
      </div>
    </form>`,
  );
  if (!root) return;
  const form = root.querySelector('#account-verify-form');
  const tokenInput = root.querySelector('#account-verify-token');
  const submitBtn = form.querySelector('[type="submit"]');
  form.onsubmit = async (e) => {
    e.preventDefault();
    setFormError(root, '');
    const token = tokenInput.value.trim();
    if (!TOKEN_HEX.test(token)) {
      setFormError(root, translate('account_err_invalid_token'));
      return;
    }
    submitBtn.disabled = true;
    try {
      await verifyEmail(token);
      if (accountState.user) accountState.user.emailVerified = true;
      closeDialog();
      renderAccountUI();
      toast(translate('account_verified_done'));
    } catch (error) {
      setFormError(root, mapAccountError(error));
    } finally {
      submitBtn.disabled = false;
    }
  };
  tokenInput.focus();
}

function openResetDialog(prefillToken = '', prefillEmail = '', tokenMode = false) {
  if (prefillToken || tokenMode) {
    const root = showDialog(
      `<form class="dialog account-dialog" id="account-reset-confirm-form" role="dialog" aria-modal="true">
        <h3>${esc(translate('account_reset_password'))}</h3>
        <p>${esc(translate('account_reset_hint'))}</p>
        <label class="account-field">${esc(translate('account_token'))}
          <input id="account-reset-token" type="text" autocomplete="one-time-code" required value="${esc(prefillToken)}">
        </label>
        <label class="account-field">${esc(translate('account_new_password'))}
          <input id="account-reset-password" type="password" autocomplete="new-password" minlength="8" maxlength="200" placeholder="${esc(translate('account_password_hint'))}" required>
        </label>
        <p class="account-error hidden" id="account-form-error" role="alert"></p>
        <div class="dialog-actions">
          <button type="button" class="cancel">${esc(translate('cancel'))}</button>
          <button type="submit" class="confirm primary">${esc(translate('save'))}</button>
        </div>
      </form>`,
    );
    if (!root) return;
    const form = root.querySelector('#account-reset-confirm-form');
    const tokenInput = root.querySelector('#account-reset-token');
    const passInput = root.querySelector('#account-reset-password');
    const submitBtn = form.querySelector('[type="submit"]');
    form.onsubmit = async (e) => {
      e.preventDefault();
      setFormError(root, '');
      const token = tokenInput.value.trim();
      const password = passInput.value;
      if (!TOKEN_HEX.test(token)) {
        setFormError(root, translate('account_err_invalid_token'));
        return;
      }
      if (password.length < 8) {
        setFormError(root, translate('account_err_invalid_format'));
        return;
      }
      submitBtn.disabled = true;
      try {
        await resetPassword(token, password);
        closeDialog();
        toast(translate('account_password_reset_done'));
      } catch (error) {
        setFormError(root, mapAccountError(error));
      } finally {
        submitBtn.disabled = false;
      }
    };
    passInput.focus();
    return;
  }

  const root = showDialog(
    `<form class="dialog account-dialog" id="account-reset-request-form" role="dialog" aria-modal="true">
      <h3>${esc(translate('account_reset_password'))}</h3>
      <p>${esc(translate('account_reset_hint'))}</p>
      <label class="account-field">${esc(translate('account_email'))}
        <input id="account-reset-email" type="email" autocomplete="email" required value="${esc(prefillEmail)}">
      </label>
      <button type="button" class="account-link-button" id="account-have-reset-token">${esc(translate('account_token'))}</button>
      <p class="account-error hidden" id="account-form-error" role="alert"></p>
      <div class="dialog-actions">
        <button type="button" class="cancel">${esc(translate('cancel'))}</button>
        <button type="submit" class="confirm primary">${esc(translate('account_send_reset'))}</button>
      </div>
    </form>`,
  );
  if (!root) return;
  const form = root.querySelector('#account-reset-request-form');
  const emailInput = root.querySelector('#account-reset-email');
  const submitBtn = form.querySelector('[type="submit"]');
  root.querySelector('#account-have-reset-token').onclick = () => openResetDialog('', '', true);
  form.onsubmit = async (e) => {
    e.preventDefault();
    setFormError(root, '');
    submitBtn.disabled = true;
    try {
      await requestPasswordReset(emailInput.value.trim());
      closeDialog();
      toast(translate('account_reset_sent'));
    } catch (error) {
      setFormError(root, mapAccountError(error));
    } finally {
      submitBtn.disabled = false;
    }
  };
  emailInput.focus();
}

function openChangePasswordDialog() {
  const root = showDialog(
    `<form class="dialog account-dialog" id="account-password-form" role="dialog" aria-modal="true">
      <h3>${esc(translate('account_change_password'))}</h3>
      <label class="account-field">${esc(translate('account_current_password'))}
        <input id="account-current-password" type="password" autocomplete="current-password" required>
      </label>
      <label class="account-field">${esc(translate('account_new_password'))}
        <input id="account-new-password" type="password" autocomplete="new-password" minlength="8" maxlength="200" placeholder="${esc(translate('account_password_hint'))}" required>
      </label>
      <p class="account-error hidden" id="account-form-error" role="alert"></p>
      <div class="dialog-actions">
        <button type="button" class="cancel">${esc(translate('cancel'))}</button>
        <button type="submit" class="confirm primary">${esc(translate('save'))}</button>
      </div>
    </form>`,
  );
  if (!root) return;
  const form = root.querySelector('#account-password-form');
  const currentInput = root.querySelector('#account-current-password');
  const nextInput = root.querySelector('#account-new-password');
  const submitBtn = form.querySelector('[type="submit"]');
  form.onsubmit = async (e) => {
    e.preventDefault();
    setFormError(root, '');
    if (nextInput.value.length < 8) {
      setFormError(root, translate('account_err_invalid_format'));
      return;
    }
    submitBtn.disabled = true;
    try {
      await changePassword(currentInput.value, nextInput.value);
      closeDialog();
      toast(translate('account_password_changed'));
    } catch (error) {
      setFormError(root, mapAccountError(error));
    } finally {
      submitBtn.disabled = false;
    }
  };
  currentInput.focus();
}

async function openSessionsDialog() {
  const root = showDialog(
    `<div class="dialog account-dialog" id="account-sessions-dialog" role="dialog" aria-modal="true">
      <h3>${esc(translate('account_sessions'))}</h3>
      <p>${esc(translate('account_sessions_hint'))}</p>
      <div class="account-session-list" id="account-session-list"><p class="account-note">${esc(translate('loading'))}</p></div>
      <p class="account-error hidden" id="account-form-error" role="alert"></p>
      <div class="dialog-actions">
        <button type="button" class="cancel">${esc(translate('close'))}</button>
      </div>
    </div>`,
  );
  if (!root) return;
  const listEl = root.querySelector('#account-session-list');

  async function loadList() {
    try {
      const data = await listSessions();
      const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
      if (!sessions.length) {
        listEl.innerHTML = `<p class="account-note">${esc(translate('account_sessions_empty'))}</p>`;
        return;
      }
      listEl.innerHTML = sessions
        .map((session) => {
          const title = session.deviceLabel || translate('account_sessions');
          const seen = formatSessionDate(session.lastSeenAt || session.createdAt);
          return `<div class="account-session-row">
            <div class="account-session-copy">
              <b data-user-text>${esc(title)}</b>
              <small>${esc(session.current ? translate('account_session_current') : seen)}</small>
            </div>
            ${session.current ? '' : `<button type="button" class="outline-button" data-revoke-session="${esc(session.id)}">${esc(translate('account_session_revoke'))}</button>`}
          </div>`;
        })
        .join('');
      listEl.querySelectorAll('[data-revoke-session]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          setFormError(root, '');
          try {
            await revokeSession(btn.dataset.revokeSession);
            await loadList();
          } catch (error) {
            setFormError(root, mapAccountError(error));
            btn.disabled = false;
          }
        };
      });
    } catch (error) {
      setFormError(root, mapAccountError(error));
      listEl.innerHTML = '';
    }
  }
  await loadList();
}

function openDeleteAccountDialog() {
  const root = showDialog(
    `<form class="dialog account-dialog" id="account-delete-form" role="dialog" aria-modal="true">
      <h3>${esc(translate('account_delete_title'))}</h3>
      <p>${esc(translate('account_delete_desc'))}</p>
      <label class="account-field">${esc(translate('account_password'))}
        <input id="account-delete-password" type="password" autocomplete="current-password" required>
      </label>
      <p class="account-error hidden" id="account-form-error" role="alert"></p>
      <div class="dialog-actions">
        <button type="button" class="cancel">${esc(translate('cancel'))}</button>
        <button type="submit" class="confirm">${esc(translate('account_delete_confirm'))}</button>
      </div>
    </form>`,
  );
  if (!root) return;
  const form = root.querySelector('#account-delete-form');
  const passwordInput = root.querySelector('#account-delete-password');
  const submitBtn = form.querySelector('[type="submit"]');
  form.onsubmit = async (e) => {
    e.preventDefault();
    setFormError(root, '');
    submitBtn.disabled = true;
    try {
      await deleteAccount(passwordInput.value);
      closeDialog();
      render();
      toast(translate('account_deleted'));
    } catch (error) {
      setFormError(root, mapAccountError(error));
    } finally {
      submitBtn.disabled = false;
    }
  };
  passwordInput.focus();
}

async function handleLogoutClick() {
  const result = await logoutAccount();
  if (result.blocked) {
    confirmDialog(
      translate('account_logout_pending_title'),
      translate('account_logout_pending_desc', { count: result.pendingCount }),
      translate('account_logout_force'),
      async () => {
        await logoutAccount({ force: true });
        render();
      },
      translate('cancel'),
    );
    const root = $('#dialog-root');
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'outline-button duplicate-open';
    retryBtn.textContent = translate('account_sync_now');
    retryBtn.onclick = async () => {
      closeDialog();
      await syncAccountNow();
      renderAccountUI();
    };
    root?.querySelector('.dialog-actions')?.before(retryBtn);
    return;
  }
  render();
}

function renderCloudWarning() {
  const warning = $('#cloud-sync-warning');
  if (!warning) return;
  if (!accountState.enabled || !accountState.user) {
    warning.classList.add('hidden');
    warning.replaceChildren();
    return;
  }
  const state = syncStatus.cloudState;
  if (state === 'auth_expired') {
    warning.classList.remove('hidden');
    warning.innerHTML = `<span>${esc(translate('account_auth_expired'))}</span><button type="button" class="outline-button" id="cloud-sync-action">${esc(translate('account_sign_in_again'))}</button>`;
    warning.querySelector('#cloud-sync-action').onclick = () =>
      openAuthDialog('login', accountState.user?.email || '');
    return;
  }
  if (state === 'error') {
    warning.classList.remove('hidden');
    warning.innerHTML = `<span>${esc(translate('account_sync_error'))}</span><button type="button" class="outline-button" id="cloud-sync-action">${esc(translate('retry'))}</button>`;
    warning.querySelector('#cloud-sync-action').onclick = () => void syncAccountNow();
    return;
  }
  if (state === 'offline' && syncStatus.cloudPending > 0) {
    warning.classList.remove('hidden');
    warning.textContent = translate('account_sync_offline_pending', {
      count: syncStatus.cloudPending,
    });
    return;
  }
  warning.classList.add('hidden');
  warning.replaceChildren();
}

function renderAccountUI() {
  const group = $('#account-settings-group');
  const note = $('#data-storage-note');
  const badge = $('#data-storage-badge');
  if (!group) return;

  if (!accountState.enabled) {
    group.classList.add('hidden');
    group.replaceChildren();
    renderCloudWarning();
    return;
  }

  group.classList.remove('hidden');
  const user = accountState.user;

  if (note && badge) {
    note.textContent = translate(user ? 'account_stored_in_cloud' : 'stored_on_this_device');
    badge.textContent = translate(user ? 'account_cloud_badge' : 'on_device');
  }

  if (!user) {
    group.innerHTML = `<h2 class="settings-title">${esc(translate('account_title'))}</h2>
      <div class="settings-row">
        <span><b>${esc(translate('account_signed_out_title'))}</b><small>${esc(translate('account_signed_out_hint'))}</small></span>
      </div>
      <div class="account-actions">
        <button type="button" class="outline-button" id="account-open-login">${esc(translate('account_sign_in'))}</button>
        <button type="button" class="outline-button" id="account-open-register">${esc(translate('account_register'))}</button>
      </div>`;
    group.querySelector('#account-open-login').onclick = () => openAuthDialog('login');
    group.querySelector('#account-open-register').onclick = () => openAuthDialog('register');
  } else {
    const badgeInfo = statusBadgeInfo();
    const verifiedText = translate(
      user.emailVerified ? 'account_email_verified' : 'account_email_unverified',
    );
    group.innerHTML = `<h2 class="settings-title">${esc(translate('account_title'))}</h2>
      <div class="settings-row">
        <span>
          <b id="account-email-label" data-user-text>${esc(user.email || user.id)}</b>
          <small>${esc(verifiedText)}</small>
        </span>
        <span class="account-status-badge ${badgeInfo.cls}" id="account-sync-status">${esc(badgeInfo.label)}</span>
      </div>
      <div class="account-actions">
        <button type="button" class="outline-button" id="account-sync-now">${esc(translate('account_sync_now'))}</button>
        ${user.emailVerified ? '' : `<button type="button" class="outline-button" id="account-open-verify">${esc(translate('account_verify_email'))}</button>`}
        <button type="button" class="outline-button" id="account-open-sessions">${esc(translate('account_sessions'))}</button>
        <button type="button" class="outline-button" id="account-open-password">${esc(translate('account_change_password'))}</button>
        <button type="button" class="outline-button" id="account-logout">${esc(translate('account_sign_out'))}</button>
        <button type="button" class="danger-button" id="account-delete">${esc(translate('account_delete'))}</button>
      </div>`;
    group.querySelector('#account-sync-now').onclick = () => void syncAccountNow();
    group
      .querySelector('#account-open-verify')
      ?.addEventListener('click', () => openVerifyEmailDialog());
    group.querySelector('#account-open-sessions').onclick = () => void openSessionsDialog();
    group.querySelector('#account-open-password').onclick = () => openChangePasswordDialog();
    group.querySelector('#account-logout').onclick = () => void handleLogoutClick();
    group.querySelector('#account-delete').onclick = () => openDeleteAccountDialog();
  }

  renderCloudWarning();
}

async function handleAccountUrlActions() {
  if (!accountState.enabled || pendingUrlHandled) return;
  const params = new URLSearchParams(window.location.search);
  const verifyToken = params.get('verify');
  const resetToken = params.get('reset');
  if (!verifyToken && !resetToken) return;
  pendingUrlHandled = true;
  params.delete('verify');
  params.delete('reset');
  const nextQuery = params.toString();
  const nextUrl =
    window.location.pathname + (nextQuery ? `?${nextQuery}` : '') + (window.location.hash || '');
  window.history.replaceState(null, '', nextUrl);

  if (verifyToken && TOKEN_HEX.test(verifyToken)) {
    try {
      await verifyEmail(verifyToken);
      if (accountState.user) accountState.user.emailVerified = true;
      renderAccountUI();
      toast(translate('account_verified_done'));
    } catch (error) {
      toast(mapAccountError(error));
    }
    return;
  }
  if (resetToken && TOKEN_HEX.test(resetToken)) {
    openResetDialog(resetToken);
  }
}

function initAccountUI() {
  if (!accountListenerBound) {
    accountListenerBound = true;
    onAccountChange(() => renderAccountUI());
  }
  renderAccountUI();
}

export { initAccountUI, renderAccountUI, handleAccountUrlActions };
