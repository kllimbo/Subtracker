import { activeRepository } from '../storage/repository.js';
import {
  isAccountMode,
  restoreStoredAccountSession,
  verifyAccountSessionInBackground,
} from '../services/auth.js';
import { ACCOUNTS_ENABLED } from './config.js';
import { model, persistence } from './state.js';
import { normalizeLoadedState } from '../storage/legacy.js';
import { normalizeBillingDays } from '../subscriptions/transitions.js';
import { pullUpdates, editorActive, save } from '../storage/persistence.js';
import { $ } from '../ui/dom.js';
import { render } from '../ui/render.js';
import { toast } from '../ui/dialogs.js';
import { backupNote } from '../storage/backup.js';
import { translate } from '../locales/translate.js';
import { schedulePushSync } from '../services/push.js';
import { refreshRate } from '../services/currency.js';
import { handleAccountUrlActions } from '../ui/account.js';

async function startApp() {
  if (ACCOUNTS_ENABLED) restoreStoredAccountSession();
  const repo = activeRepository();
  try {
    const saved = await repo.start(model.snapshot, persistence.storageBlocked);
    model.snapshot = saved;
    if (repo.active) persistence.storageBlocked = false;
    persistence.lastGood = structuredClone(saved);
  } catch {
    persistence.storageBlocked = true;
    persistence.lastGood = structuredClone(model.snapshot);
  }
  normalizeLoadedState();
  normalizeBillingDays();
  persistence.ready = true;
  repo.listen(pullUpdates);
  new MutationObserver(() => {
    if (persistence.refreshQueued && !editorActive()) pullUpdates();
  }).observe($('#dialog-root'), { childList: true });
  render();
  if (!persistence.storageBlocked) await save();
  const shell = $('.phone-shell');
  shell.inert = false;
  shell.style.visibility = '';
  if (persistence.storageBlocked) toast(backupNote());
  else if (persistence.recovered) toast(translate('recovered_previous_copy_check_your_reminders'));
  else if (!repo.active) toast(translate('using_legacy_browser_storage'));

  if (isAccountMode()) void verifyAccountSessionInBackground();
  if (ACCOUNTS_ENABLED) void handleAccountUrlActions();
  schedulePushSync();
  refreshRate();
}

export { startApp };
