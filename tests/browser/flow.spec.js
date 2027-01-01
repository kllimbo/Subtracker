import { readFile } from 'node:fs/promises';
import { test, expect, ready, seed } from './fixture.js';
test('Spotify — создание, повторное сохранение, правка, архив и корзина', async ({ app: p }) => {
  const click = (s) => p.locator(s).click();
  const card = p.locator('#subscriptions-list article');
  await click('#empty-add');
  await p.fill('#f-name', 'Spotify');
  await p.locator('[data-suggest]').filter({ hasText: 'Spotify' }).first().click();
  await p.fill('#f-price', '199');
  await click('[data-form-currency=RUB]');
  await p.fill('#f-next', '2027-02-15');
  await p.locator('input[name=alert][value="2"]').uncheck();
  await p.locator('#save-sub').dblclick();
  await expect(card).toHaveCount(1);
  await expect(p.locator('#monthly-total')).toContainText('199');
  await p.reload();
  await ready(p);
  await expect(card).toContainText('Spotify');
  await card.click();
  await click('#edit-sub');
  await expect(p.locator('input[name=alert][value="2"]')).not.toBeChecked();
  await expect(p.locator('#f-next')).toHaveValue('2027-02-15');
  await p.fill('#f-price', '299');
  await click('#save-sub');
  await expect(p.locator('#monthly-total')).toContainText('299');
  await card.click();
  await click('#archive-sub');
  await expect(card).toHaveCount(0);
  await click('[data-tab=archive]');
  await click('[data-restore]');
  await click('#save-sub');
  await click('[data-tab=main]');
  await card.click();
  await click('#delete-sub');
  await click('.dialog .confirm');
  await expect(card).toHaveCount(0);
  await click('[data-tab=archive]');
  await click('#archive-trash');
  await click('[data-recover]');
  await expect(card).toContainText('Spotify');
  await expect(p.locator('#monthly-total')).toContainText('299');
});
test('Экспорт и импорт через настройки, тема и язык', async ({ app: p }) => {
  await seed(p);
  await p.click('[data-tab=settings]');
  await p.selectOption('#theme-mode', 'dark');
  await p.selectOption('#language-mode', 'en');
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#export-data')]);
  await p.setInputFiles('#import-data', {
    name: 'copy.json',
    mimeType: 'application/json',
    buffer: await readFile(await dl.path()),
  });
  await p.click('#dialog-root .confirm');
  await p.click('[data-tab=main]');
  await expect(p.locator('#subscriptions-list article')).toHaveCount(2);
  await p.reload();
  await ready(p);
  await p.click('[data-tab=settings]');
  await expect(p.locator('#theme-mode')).toHaveValue('dark');
  await expect(p.locator('#language-mode')).toHaveValue('en');
});
test('Прерывание транзакции сохраняет предыдущую запись', async ({ app: p }) => {
  await seed(p, 1);
  await p.locator('#subscriptions-list article').click();
  await p.click('#edit-sub');
  await p.fill('#f-price', '399');
  await p.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const r = put.apply(this, args);
      if (this.name === 'subscriptions') {
        IDBObjectStore.prototype.put = put;
        r.addEventListener('success', () => r.transaction.abort());
      }
      return r;
    };
  });
  await p.click('#save-sub');
  await p.evaluate(() => writing);
  await p.reload();
  await ready(p);
  await expect(p.locator('#monthly-total')).toContainText('199');
});
test('Перезапуск без сети после сохранения', async ({ app: p, context, browserName, localServer }) => {
  await seed(p, 1);
  await p.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
  // Firefox can reject navigation before dispatching a service worker fetch.
  // Stop the actual origin in every engine, plus emulate device offline where supported.
  localServer.close();
  localServer.closeAllConnections();
  if (browserName !== 'firefox') await context.setOffline(true);
  await p.locator('#subscriptions-list article').click();
  await p.click('#edit-sub');
  await p.fill('#f-price', '555');
  await p.click('#save-sub');
  await expect(p.locator('#monthly-total')).toContainText('555');
  await p.reload();
  await ready(p);
  await expect(p.locator('#monthly-total')).toContainText('555');
});
test('Жест и отмена архивации', async ({ app: p }) => {
  await seed(p, 1);
  const card = p.locator('#subscriptions-list article');
  const box = await card.boundingBox();
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  await p.mouse.move(x, y);
  await p.mouse.down();
  await p.mouse.move(x - 120, y, { steps: 10 });
  await p.mouse.up();
  await p.click('[data-quick=archive]:visible', { timeout: 4000 });
  await p.click('#toast button');
  await expect(card).toHaveCount(1);
});

test('Изменение ручного курса и пересчёт смешанной суммы', async ({ app: p }) => {
  await seed(p);
  await p.evaluate(async () => {
    state.subscriptions[0].currency = 'USD';
    state.subscriptions[0].price = 10;
    await save();
    render();
  });
  for (const [rate, sum] of [
    ['90', '1100'],
    ['95', '1150'],
  ]) {
    await p.click('[data-tab=settings]');
    if ((await p.inputValue('#rate-mode')) === 'manual') await p.click('#manual-rate');
    else await p.selectOption('#rate-mode', 'manual');
    await p.fill('#manual-usd-rate', rate);
    await p.click('#manual-rate-form .confirm');
    await p.click('[data-tab=main]');
    await expect.poll(async () => (await p.innerText('#monthly-total')).replace(/\D/g, '')).toBe(sum);
  }
});

test('Детализация месячной суммы на русском и английском', async ({ app: p }) => {
  await seed(p);
  await p.click('#monthly-summary');
  const dialog = p.locator('#total-breakdown');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Детализация суммы');
  await expect(dialog).toContainText('В месяц');
  await expect(dialog).toContainText('В год');
  await expect(dialog).toContainText('За день');
  await expect(dialog).toContainText('Учтено подписок');
  await p.click('#breakdown-close');
  await expect(dialog).toBeHidden();

  await p.click('[data-tab=settings]');
  await p.selectOption('#language-mode', 'en');
  await p.click('[data-tab=main]');
  await p.click('#monthly-summary');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Total breakdown');
  await expect(dialog).toContainText('Per year');
  await expect(dialog).toContainText('Per day');
  await p.click('#breakdown-close');
  await expect(dialog).toBeHidden();
});

test('Автоподстановка цикла 30/28 дней и календарного месяца из каталога', async ({ app: p }) => {
  await p.click('#empty-add');
  await p.fill('#f-name', 'Яндекс Плюс');
  await p.locator('[data-suggest]').filter({ hasText: 'Яндекс Плюс' }).first().click();

  await expect(p.locator('#f-period')).toHaveValue('other');
  await expect(p.locator('#f-interval')).toHaveValue('30');
  await expect(p.locator('#f-next')).toHaveValue('2027-02-14');
  const hint = p.locator('#billing-cycle-hint');
  await expect(hint).toBeVisible();
  await expect(hint).toContainText('30 дней');
  await expect(hint).toContainText('ориентировочно');

  await p.click('[data-billing-action="calendar"]');
  await expect(p.locator('#f-period')).toHaveValue('month');
  await expect(p.locator('#f-next')).toHaveValue('2027-02-15');
  await expect(hint).toContainText('Выбран календарный месяц');

  await p.click('[data-billing-action="fixed"]');
  await expect(p.locator('#f-period')).toHaveValue('other');
  await expect(p.locator('#f-interval')).toHaveValue('30');
  await expect(p.locator('#f-next')).toHaveValue('2027-02-14');

  await p.fill('#f-price', '399');
  await p.click('#save-sub');
  const saved = await p.evaluate(async () => {
    await writing;
    return state.subscriptions[0];
  });
  expect(saved.period).toBe('other');
  expect(saved.interval).toBe(30);

  await p.click('#add-button');
  await p.fill('#f-name', 'Иви');
  await expect(p.locator('#f-period')).toHaveValue('other');
  await expect(p.locator('#f-interval')).toHaveValue('28');
  await expect(hint).toContainText('28 дней');

  await p.fill('#f-name', 'Spotify');
  await expect(p.locator('#f-period')).toHaveValue('month');
  await expect(p.locator('#f-next')).toHaveValue('2027-02-15');
  await expect(hint).toContainText('календарный месяц');
  await p.click('#cancel-form');
  await p.click('#dialog-root .confirm');

  await p.click('[data-tab=settings]');
  await p.selectOption('#language-mode', 'en');
  await p.click('[data-tab=main]');
  await p.click('#add-button');
  await p.fill('#f-name', 'Yandex Plus');
  await expect(p.locator('#f-period')).toHaveValue('other');
  await expect(p.locator('#f-interval')).toHaveValue('30');
  await expect(hint).toContainText('typically runs every 30 days');
  await expect(hint).toContainText('approximate');
  await expect(hint).toContainText('Use calendar month');
});
