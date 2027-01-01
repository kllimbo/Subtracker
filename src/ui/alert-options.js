import { alertDays, reminderHours, hourLabel } from '../core/alerts.js';
import { translate } from '../locales/translate.js';
import { $ } from './dom.js';
import { model } from '../core/state.js';
const labels = {
  7: '7_days_before',
  3: '3_days_before',
  2: '2_days_before',
  1: '1_day_before',
  0: 'on_the_day',
};
export function alertOptions(name, selected = []) {
  return alertDays
    .map(
      (day) =>
        `<label class="check-option"><input type="checkbox" name="${name}" value="${day}"${selected.includes(day) ? ' checked' : ''}> ${translate(labels[day])}</label>`,
    )
    .join('');
}
export function renderAlertSettings() {
  $('#hour-label').textContent = translate('reminder_hour');
  $('#defaults-label').textContent = translate('default_alerts');
  const select = $('#reminder-hour');
  if (!select.options.length)
    for (const hour of reminderHours) select.add(new Option(hourLabel(hour), String(hour)));
  select.value = model.device.reminderHour;
  $('#default-alerts').innerHTML = alertOptions('default-alert', model.device.defaultAlerts);
}
