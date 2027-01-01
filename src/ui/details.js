import { find } from '../subscriptions/lookup.js';
import { esc, formView, $, detailsView } from './dom.js';
import {
  dateText,
  money,
  periodLabel,
  periodFull,
  statusClass,
  statusLabel,
} from '../locales/format.js';

import { screenState } from '../core/state.js';
import { subscriptionName, normalizeWebUrl } from '../catalog/services.js';
import { svgIcon, logoMarkup } from './icons.js';
import { needsInterval } from '../subscriptions/validation.js';
import { returnToPreviousView } from './navigation.js';
import { openForm } from './forms.js';
import { changeRecord, askDelete } from '../subscriptions/actions.js';
import { restoreArchivedSubscription } from './archive.js';
import { translate, translateSubtree } from '../locales/translate.js';

function detailRowsMarkup(s) {
  const row = (label, value) =>
    '<div class="detail-row"><span>' + esc(label) + '</span><strong>' + value + '</strong></div>';
  const rows = [];
  if (s.status === 'trial') {
    rows.push(row(translate('trial_ends'), dateText(s.trialEnd || s.next)));
  } else if (s.status === 'cancelled') {
    rows.push(row(translate('price'), esc(money(s.price, s.currency))));
    rows.push(row(translate('active_until'), dateText(s.endDate || s.next)));
  } else {
    rows.push(row(translate('price'), esc(money(s.price, s.currency)) + ' ' + esc(periodLabel(s))));
    rows.push(
      row(
        s.period === 'once'
          ? translate('payment_date')
          : s.status === 'done'
            ? translate('renewal_date')
            : translate('next_renewal'),
        dateText(s.next),
      ),
    );
    rows.push(row(translate('billing_frequency'), esc(periodFull(s))));
  }
  if (s.period !== 'once' && s.status !== 'trial' && s.status !== 'cancelled' && s.status !== 'done') {
    rows.push(
      row(
        translate('date_updates'),
        s.auto ? translate('automatically') : translate('confirm_manually'),
      ),
    );
  }
  rows.push(
    row(
      translate('reminders'),
      (s.alerts || []).length
        ? (s.alerts || [])
            .slice()
            .sort((a, b) => b - a)
            .map((n) =>
              n === 0
                ? translate('on_the_day_2')
                : translate(n === 1 ? 'alert_before_one' : 'alert_before_many', { days: n }),
            )
            .join(', ')
        : translate('off'),
    ),
  );
  return rows.join('');
}

function openDetail(id) {
  const s = find(id);
  if (!s) return;
  document.body.classList.remove('form-open');
  document.body.classList.add('detail-open');
  formView.classList.add('hidden');
  screenState.currentId = id;
  $('#main-view').classList.add('hidden');
  $('#archive-view').classList.add('hidden');
  $('#settings-view').classList.add('hidden');
  $('#search-row').classList.add('hidden');
  $('#add-button').classList.add('hidden');
  detailsView.classList.remove('hidden');
  $('#page-title').textContent = subscriptionName(s);
  const dateNote =
    s.status === 'trial'
      ? '<div class="trial-callout">' + translate('if_the_status_is_not_changed_by_the') + '</div>'
      : s.status === 'cancelled'
        ? '<div class="trial-callout">' + translate('this_item_moves_to_the_archive_the_day') + '</div>'
        : '';
  const safeUrl = s.url ? normalizeWebUrl(s.url) : null;
  const siteMarkup = safeUrl
    ? `<a class="detail-link" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(s.url)} ${svgIcon('external')}</a>`
    : `<span class="muted small">${esc(s.url || translate('no_service_website'))}</span>`;
  const canConfirmRenew = !needsInterval(s) && s.status === 'active' && !s.auto && s.period !== 'once';
  detailsView.innerHTML =
    '<div class="detail-head"><button type="button" class="back-button" id="detail-back">' +
    svgIcon('chevronLeft') +
    '<span>' +
    translate('back') +
    '</span></button><div class="detail-title">' +
    translate('subscription') +
    '</div></div><div class="detail-summary"><div class="detail-brand">' +
    logoMarkup(s) +
    '<div class="detail-brand-copy"><h2>' +
    esc(subscriptionName(s)) +
    '</h2>' +
    siteMarkup +
    '</div><span class="status-chip ' +
    statusClass(s) +
    '">' +
    statusLabel(s) +
    '</span></div><div class="detail-rows">' +
    detailRowsMarkup(s) +
    '</div>' +
    (s.comment ? '<div class="detail-comment">' + esc(s.comment) + '</div>' : '') +
    dateNote +
    '</div><div class="action-stack"><button type="button" class="primary-button" id="edit-sub">' +
    translate('edit') +
    '</button>' +
    (s.archived
      ? '<button type="button" class="secondary-button" id="restore-sub">' +
        translate('restore_from_archive') +
        '</button>'
      : '<button type="button" class="secondary-button" id="archive-sub">' +
        translate('archive_2') +
        '</button>') +
    (canConfirmRenew
      ? '<button type="button" class="secondary-button" id="confirm-renew">' +
        translate('confirm_renewal') +
        '</button>'
      : '') +
    '<button type="button" class="danger-button" id="delete-sub">' +
    translate('remove') +
    '</button></div>';
  $('#detail-back').onclick = returnToPreviousView;
  $('#edit-sub').onclick = () => openForm(s);
  $('#archive-sub')?.addEventListener('click', () => changeRecord(id, 'archive'));
  $('#restore-sub')?.addEventListener('click', () => restoreArchivedSubscription(id));
  $('#delete-sub').onclick = () => askDelete(id);
  $('#confirm-renew')?.addEventListener('click', () => changeRecord(id, 'renew'));
  detailsView.scrollTop = 0;
  translateSubtree(detailsView);
}

export { openDetail };
