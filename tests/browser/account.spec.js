import { test, expect, seed, ready } from './fixture.js';

const first = 'first@example.invalid';
const second = 'second@example.invalid';
const password = 'fixture-only';
const settings = '[data-tab=settings]';
const main = '[data-tab=main]';
const badge = '#data-storage-badge';
const emailLabel = '#account-email-label';
const warning = '#cloud-sync-warning';

test.use({ serviceWorkers: 'block' });

function cloudRecord(email) {
  return {
    id: 'remote',
    entity: 'subscription',
    version: 1,
    deletedAt: null,
    data: {
      name: email === first ? 'Cloud One' : 'Cloud Two',
      price: 100,
      currency: 'RUB',
      period: 'month',
      status: 'active',
      next: '2027-02-15',
      alerts: [],
      auto: false,
    },
  };
}

async function mockApi(page) {
  const api = { expired: false, initialCloud: false, calls: [], migration: null, rejected: [] };
  let user;
  let sessions = [
    { id: 'here', current: true, deviceLabel: 'Desktop' },
    { id: 'other', current: false, deviceLabel: 'Tablet' },
  ];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const key = request.method() + ' ' + new URL(request.url()).pathname.slice(5);
    const body = request.postDataJSON();
    api.calls.push(key);
    const empty = () => route.fulfill({ status: 204 });
    const fail = () => route.fulfill({ status: 401, json: { error: 'invalid_credentials' } });
    switch (key) {
      case 'POST auth/register':
      case 'POST auth/login':
        if (body.password !== password || ![first, second].includes(body.email)) return fail();
        user = { id: body.email === first ? 'one' : 'two', email: body.email, emailVerified: false };
        return route.fulfill({
          status: key.endsWith('register') ? 201 : 200,
          json: { user, sessionId: 'here' },
        });
      case 'GET auth/me':
        return user ? route.fulfill({ json: { user, sessionId: 'here' } }) : fail();
      case 'DELETE auth/account':
        if (body.password !== password) return fail();
        user = null;
        return empty();
      case 'POST auth/logout':
        user = null;
        return empty();
      case 'GET auth/sessions':
        return route.fulfill({ json: { sessions } });
      case 'DELETE auth/sessions/other':
        sessions = sessions.filter((s) => s.current);
        return empty();
      case 'POST sync/migrate': {
        api.migration = body;
        const records = body.mode === 'replace' ? [] : [cloudRecord(user.email)];
        if (body.mode !== 'keep_cloud') {
          for (const { id, ...data } of body.subscriptions)
            records.push({ id, data, entity: 'subscription', version: 1, deletedAt: null });
        }
        return route.fulfill({ json: { cursor: records.length, changes: { records } } });
      }
      case 'POST sync': {
        if (api.expired) {
          api.rejected.push(...body.ops);
          return fail();
        }
        const records =
          api.initialCloud && body.sinceCursor === 0 && body.ops.length === 0
            ? [cloudRecord(user.email)]
            : [];
        return route.fulfill({
          json: {
            cursor: records.length || body.sinceCursor,
            changes: { records },
            applied: body.ops.map((op) => op.opId),
            conflicts: [],
          },
        });
      }
      default:
        throw Error('Unexpected API call ' + key);
    }
  });
  return api;
}

async function authenticate(page, email = first, mode = 'login') {
  await page.click('#account-open-' + mode);
  await expect(page.locator('#account-auth-form')).toBeVisible();
  await page.fill('#account-email', email);
  await page.fill('#account-password', password);
  await page.click('#account-auth-submit');
  await expect(page.locator(emailLabel)).toHaveText(email);
  await expect(page.locator('#account-auth-form')).toHaveCount(0);
}

async function names(page, expected) {
  await expect
    .poll(() => page.evaluate(() => state.subscriptions.map((s) => s.name).sort()))
    .toEqual(expected);
}

async function migrate(page, mode, email = first) {
  await seed(page, 1);
  await authenticate(page, email);
  await page.locator('#account-migrate-dialog [data-migrate-mode="' + mode + '"]').click();
  await expect(page.locator('#account-migrate-dialog')).toHaveCount(0);
}

async function outbox(page) {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('subio-user-one');
        open.onupgradeneeded = () => open.transaction.abort();
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const read = db.transaction('outbox').objectStore('outbox').getAll();
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error);
          db.close();
        };
      }),
  );
}

async function editOffline(page) {
  // Exercise a restored session so startup also normalizes device settings.
  await page.reload();
  await ready(page);
  await expect(page.locator('#subscriptions-list')).toContainText('Cloud One');
  await expect(page.locator('#account-sync-status')).toHaveText('Синхронизировано');
  await page.context().setOffline(true);
  await page.locator('#subscriptions-list article').filter({ hasText: 'Cloud One' }).click();
  await page.click('#edit-sub');
  await page.fill('#f-price', '299');
  await page.click('#save-sub');
  await expect(page.locator(warning)).toHaveText('Нет сети · ожидает отправки: 1');
  await expect(page.locator(warning)).toBeVisible();
  expect(await outbox(page)).toMatchObject([{ id: 'remote', data: { price: 299 } }]);
}

async function localAgain(page) {
  await expect(page.locator('#account-open-login')).toBeVisible();
  await expect(page.locator(badge)).toHaveText('Локально');
  await names(page, ['Spotify']);
  await expect
    .poll(() => page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name)))
    .not.toContain('subio-user-one');
}

test.beforeEach(async ({ app }) => {
  await app.click(settings);
});

if (process.env.VITE_ACCOUNTS_ENABLED !== '1') {
  test('Обычная сборка скрывает аккаунт', async ({ app }) => {
    await expect(app.locator('#settings-view')).toBeVisible();
    await expect(app.locator('#account-settings-group')).toHaveCount(1);
    await expect(app.locator('#account-settings-group')).toBeHidden();
    await expect(app.locator(badge)).toHaveText('Локально');
  });
} else {
  for (const [lang, local, cloud, synced] of [
    ['ru', 'Локально', 'В облаке', 'Синхронизировано'],
    ['en', 'On device', 'Cloud', 'Synced'],
  ]) {
    test('Регистрация, выход и вход · ' + lang, async ({ app: p }) => {
      const api = await mockApi(p);
      await p.selectOption('#language-mode', lang);
      await expect(p.locator('#account-settings-group')).toBeVisible();
      await expect(p.locator(badge)).toHaveText(local);
      for (const mode of ['register', 'login']) {
        await authenticate(p, first, mode);
        await names(p, []);
        expect(api.calls).toContain('POST auth/' + mode);
        await expect(p.locator(emailLabel)).toBeVisible();
        await expect(p.locator(badge)).toHaveText(cloud);
        await expect(p.locator('#account-sync-status')).toHaveText(synced);
        await expect(p.locator('#account-open-verify')).toBeVisible();
        await expect(p.locator('#account-open-password')).toBeVisible();
        if (mode === 'register') {
          await p.click('#account-logout');
          await expect(p.locator(badge)).toHaveText(local);
          expect(api.calls).toContain('POST auth/logout');
        }
      }
    });
  }

  for (const [mode, expected] of Object.entries({
    merge: ['Cloud One', 'Spotify'],
    keep_cloud: ['Cloud One'],
    replace: ['Spotify'],
  })) {
    test('Перенос · ' + mode, async ({ app: p }) => {
      const api = await mockApi(p);
      await migrate(p, mode);
      expect(api.migration).toMatchObject({ mode, migrationId: expect.any(String) });
      if (mode === 'keep_cloud') expect(api.migration.subscriptions).toBeUndefined();
      else expect(api.migration.subscriptions).toMatchObject([{ id: 'a0', name: 'Spotify' }]);
      await names(p, expected);
    });
  }

  test('Офлайн-очередь блокирует выход до подтверждения', async ({ app: p }) => {
    const api = await mockApi(p);
    await migrate(p, 'keep_cloud');
    await editOffline(p);
    await p.click(settings);
    await p.click('#account-logout');
    await expect(p.locator('#dialog-root .dialog p')).toContainText(
      'несинхронизированные изменения: 1.',
    );
    expect(api.calls).not.toContain('POST auth/logout');
    expect(await outbox(p)).toHaveLength(1);
    await p.click('#dialog-root .confirm');
    await localAgain(p);
  });

  test('401 сохраняет очередь и предлагает повторный вход', async ({ app: p }) => {
    const api = await mockApi(p);
    await migrate(p, 'keep_cloud');
    await editOffline(p);
    const pending = await outbox(p);
    api.expired = true;
    await p.context().setOffline(false);
    await expect(p.locator(warning)).toContainText('Сессия истекла');
    expect(api.rejected.map((op) => op.opId)).toContain(pending[0].opId);
    expect(await outbox(p)).toEqual(pending);
    await p.click('#cloud-sync-action');
    await expect(p.locator('#account-email')).toHaveValue(first);
    expect(await outbox(p)).toEqual(pending);
  });

  test('Отзыв другой сессии', async ({ app: p }) => {
    const api = await mockApi(p);
    await authenticate(p);
    await p.click('#account-open-sessions');
    const rows = p.locator('#account-sessions-dialog .account-session-row b');
    await expect(rows).toHaveText(['Desktop', 'Tablet']);
    await expect(p.locator('[data-revoke-session]')).toHaveCount(1);
    await p.click('[data-revoke-session="other"]');
    await expect(rows).toHaveText(['Desktop']);
    expect(api.calls).toContain('DELETE auth/sessions/other');
  });

  test('Удаление требует верный пароль и возвращает локальные данные', async ({ app: p }) => {
    const api = await mockApi(p);
    await migrate(p, 'keep_cloud');
    await p.click('#account-delete');
    const submit = p.locator('#account-delete-form [type=submit]');
    await p.fill('#account-delete-password', 'incorrect');
    await submit.click();
    await expect(p.locator('#account-form-error')).toBeVisible();
    await expect(p.locator(emailLabel)).toHaveText(first);
    await p.fill('#account-delete-password', password);
    await submit.click();
    await localAgain(p);
    expect(api.calls.filter((key) => key === 'DELETE auth/account')).toHaveLength(2);
  });

  test('Два пользователя на одном устройстве', async ({ app: p }) => {
    await mockApi(p);
    await migrate(p, 'keep_cloud');
    await names(p, ['Cloud One']);
    await p.click('#account-logout');
    await names(p, ['Spotify']);
    await migrate(p, 'keep_cloud', second);
    await names(p, ['Cloud Two']);
    await p.click(main);
    await expect(p.locator('#subscriptions-list')).toContainText('Cloud Two');
    await expect(p.locator('#subscriptions-list')).not.toContainText('Cloud One');
  });

  test('Первый вход без локальных записей в непустое облако без перезагрузки', async ({ app: p }) => {
    const api = await mockApi(p);
    api.initialCloud = true;
    await authenticate(p, first, 'login');
    await p.click(main);
    await expect(p.locator('#subscriptions-list')).toContainText('Cloud One');
    await p.context().setOffline(true);
    await p.locator('#subscriptions-list article').filter({ hasText: 'Cloud One' }).click();
    await p.click('#edit-sub');
    await p.fill('#f-price', '299');
    await p.click('#save-sub');
    await expect(p.locator(warning)).toHaveText('Нет сети · ожидает отправки: 1');
    expect(await outbox(p)).toMatchObject([{ id: 'remote', data: { price: 299 } }]);
  });

  test('Успешная ручная синхронизация без тоста', async ({ app: p }) => {
    await mockApi(p);
    await authenticate(p);
    await expect(p.locator('#account-sync-status')).toHaveText('Синхронизировано');
    await p.evaluate(() => {
      window.toastEvents = [];
      new MutationObserver((events) => {
        for (const event of events)
          for (const node of event.addedNodes) window.toastEvents.push(node.textContent);
      }).observe(document.querySelector('#toast'), { childList: true, subtree: true });
    });
    const response = p.waitForResponse('**/api/sync');
    await p.click('#account-sync-now');
    expect((await response).status()).toBe(200);
    await expect(p.locator('#account-sync-status')).toHaveText('Синхронизировано');
    expect(await p.evaluate(() => window.toastEvents)).toEqual([]);
  });
}
