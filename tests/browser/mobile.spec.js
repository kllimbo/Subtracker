import { test, expect, seed } from './fixture.js';

for (const [width, height] of [
  [320, 568],
  [360, 780],
  [430, 932],
  [844, 390],
]) {
  test(`Мобильные экраны ${width}×${height}`, async ({ app: p }) => {
    await p.setViewportSize({ width, height });
    const click = (selector) => p.locator(selector).click();
    async function screen(selector) {
      const view = p.locator(selector);
      await expect(view).toBeVisible();
      await view.evaluate((el) =>
        Promise.all(el.getAnimations().map((animation) => animation.finished)),
      );
      expect(
        await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        selector,
      ).toBe(true);
      if (width === 844) await expect(p.locator('.phone-shell')).not.toHaveCSS('border-radius', '42px');
      if (width === 320 && ['#total-breakdown', '#form-view'].includes(selector)) {
        const box = await view.boundingBox();
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        expect(box.y + box.height).toBeLessThanOrEqual(height);
        expect(await view.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
    }
    await seed(p, 1);
    await p.evaluate(() => {
      Object.assign(state.subscriptions[0], {
        name: 'Подписка'.repeat(24),
        comment: 'Комментарий'.repeat(50),
        price: 123456789,
      });
      state.showComment = true;
      render();
    });
    await screen('#subscriptions-list article');
    await expect(p.locator('.card-comment')).toBeVisible();
    await click('#monthly-summary');
    await screen('#total-breakdown');
    const row = p.locator('#total-breakdown-stats div').filter({ hasText: 'До конца месяца' });
    expect((await row.locator('dd').innerText()).replace(/\s/g, '')).toContain('123456789');
    await click('#breakdown-close');
    await click('#subscriptions-list article');
    await screen('#detail-view');
    await click('#detail-back');
    await click('#add-button');
    await screen('#form-view');
    await click('#f-name');
    await p.fill('#f-name', 'Demo');
    await click('#f-price');
    await p.locator('#save-sub').scrollIntoViewIfNeeded();
    await expect(p.locator('#save-sub')).toBeInViewport({ ratio: 1 });
    await click('#cancel-form');
    await click('#dialog-root .confirm');
    await click('[data-tab=settings]');
    await screen('#settings-view');
    await click('#open-service-catalog');
    await screen('#catalog-view');
    await click('#catalog-search');
    await click('#catalog-back');
    await click('[data-tab=main]');
  });
}
