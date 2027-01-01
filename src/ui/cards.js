import { renderArchive, openDetail } from '../ui/routes.js';
import { subscriptionDate, daysUntil, isVisible } from '../subscriptions/dates.js';
import {
  appLanguage,
  dateText,
  dueSummaryText,
  money,
  periodLabel,
  statusClass,
  statusLabel,
  plural,
} from '../locales/format.js';
import { needsInterval } from '../subscriptions/validation.js';
import { translate, translateSubtree } from '../locales/translate.js';
import { model, screenState } from '../core/state.js';
import { esc, $, $$ } from './dom.js';
import { logoMarkup, svgIcon } from './icons.js';
import { subscriptionName, subscriptionSearchRank } from '../catalog/services.js';
import { matchesFilter, sortSubscriptions, updateListTools } from './search.js';
import { swipeMarkup, bindSwipes } from './gestures.js';

function cardMarkup(s) {
  const date = subscriptionDate(s),
    days = daysUntil(date);
  const en = appLanguage() === 'en';
  const dueLabel =
    days < 0
      ? (en ? 'Overdue' : 'Просрочено') + ' · ' + dateText(date)
      : (s.period === 'once' ? (en ? 'Payment' : 'Платёж') : en ? 'Renewal' : 'Продление') +
        ' · ' +
        dueSummaryText(days, date);
  const summary =
    s.status === 'active' && needsInterval(s)
      ? translate('correct_payment_interval')
      : s.status === 'trial'
        ? translate('trial_ends_2') + dateText(date)
        : s.status === 'cancelled'
          ? translate('active_until_2') + dateText(date)
          : s.status === 'done'
            ? translate('completed_3') + dateText(date)
            : dueLabel;
  const showPeriod =
    model.preferences.showPeriod && !needsInterval(s) && (s.status === 'active' || s.status === 'done');
  const comment =
    model.preferences.showComment && s.comment
      ? '<div class="card-comment">' + esc(s.comment) + '</div>'
      : '';
  const price =
    s.status === 'trial'
      ? ''
      : '<div class="card-price"><strong>' +
        money(s.price, s.currency) +
        '</strong>' +
        (showPeriod ? '<small>' + periodLabel(s) + '</small>' : '') +
        '</div>';
  const urgency =
    s.status === 'done' || needsInterval(s) || days > 7
      ? ''
      : days < 0
        ? 'overdue'
        : days === 0
          ? 'today'
          : days <= 2
            ? 'soon'
            : 'week';
  const dateClass = urgency ? ' is-' + urgency : '';
  return (
    '<article class="subscription-card' +
    dateClass +
    '" role="button" tabindex="0" data-open="' +
    esc(s.id) +
    '">' +
    logoMarkup(s) +
    '<div class="card-copy"><div class="card-title-line"><span class="card-title">' +
    esc(subscriptionName(s)) +
    '</span><span class="status-chip ' +
    statusClass(s) +
    '">' +
    statusLabel(s) +
    '</span></div><div class="card-subtitle">' +
    summary +
    '</div>' +
    comment +
    '</div>' +
    price +
    '<span class="card-chevron" aria-hidden="true">' +
    svgIcon('chevronRight') +
    '</span></article>'
  );
}

function renderList() {
  const host = $('#subscriptions-list'),
    q = screenState.query.trim(),
    filteredEmpty = !q && model.preferences.filter !== 'all';
  let items = model.user.subscriptions
    .filter(isVisible)
    .filter((s) => !q || Number.isFinite(subscriptionSearchRank(s, q)));
  if (!q) items = items.filter(matchesFilter);
  items = sortSubscriptions(items);
  host.innerHTML = items.map((s) => swipeMarkup(s, cardMarkup(s))).join('');
  updateListTools(q);
  $('#subscription-count').textContent = q
    ? translate('found') + items.length
    : appLanguage() === 'en'
      ? `${items.length} ${items.length === 1 ? 'subscription' : 'subscriptions'}`
      : `${items.length} ${plural(items.length, ['подписка', 'подписки', 'подписок'])}`;
  $('#empty-state').classList.toggle('hidden', items.length !== 0);
  $('#empty-state h3').textContent = q
    ? 'Ничего не найдено'
    : filteredEmpty
      ? 'Нет таких подписок'
      : 'Пока пусто';
  $('#empty-state p').textContent = q
    ? 'Измените запрос или очистите поиск.'
    : filteredEmpty
      ? 'Выберите другой фильтр, чтобы увидеть остальные подписки.'
      : 'Добавьте первую подписку — так её продление не застанет врасплох.';
  $('#empty-add').classList.remove('hidden');
  $('#filters').classList.toggle('hidden', !!q);
  bindOpen(host);
  bindSwipes(host);
  translateSubtree($('#empty-state'));
}

function renderSearchResults() {
  renderList();
  renderArchive();
}
const boundOpenHosts = new WeakSet();
function bindOpen(host) {
  if (boundOpenHosts.has(host)) return;
  boundOpenHosts.add(host);
  host.addEventListener('click', (e) => {
    if (e.target.closest?.('[data-restore],[data-recover],[data-purge],[data-quick]')) return;
    const el = e.target.closest?.('[data-open]');
    if (el && host.contains(el)) openDetail(el.dataset.open);
  });
  host.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target.closest?.('[data-open]');
    if (!el || e.target !== el || !host.contains(el)) return;
    e.preventDefault();
    openDetail(el.dataset.open);
  });
}

function revealCard(id) {
  const card = $$('.subscription-list [data-open]').find(
    (el) => el.dataset.open === id && el.getClientRects().length,
  );
  if (!card) return;
  card.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  card.classList.add('highlight-card');
}

export { bindOpen, renderSearchResults, revealCard, renderList };
