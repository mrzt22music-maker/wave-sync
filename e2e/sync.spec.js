import { test, expect } from '@playwright/test';

const audioState = () => {
  const el = document.querySelector('audio');
  if (!el) return { exists: false };
  return { exists: true, paused: el.paused, time: el.currentTime, src: el.currentSrc || el.src };
};

async function expectPlaying(page, timeout = 20_000) {
  await expect
    .poll(async () => (await page.evaluate(audioState)).paused === false && (await page.evaluate(audioState)).time > 0.3, {
      timeout,
    })
    .toBe(true);
}

async function expectPaused(page, timeout = 15_000) {
  await expect.poll(async () => (await page.evaluate(audioState)).paused, { timeout }).toBe(true);
}

test('onboarding validates input and prefills room from invite link', async ({ page }) => {
  await page.goto('/?room=WAVE-TEST-1234');
  await expect(page.getByTestId('room-id-input')).toHaveValue('WAVE-TEST-1234');
  await expect(page.getByTestId('room-view')).toBeHidden();

  // Password is required for both create and join (inline field error).
  await page.getByTestId('password-input').fill('123');
  await page.getByTestId('join-room-btn').click();
  await expect(page.locator('#password-error')).toBeVisible();
  await expect(page.getByTestId('room-view')).toBeHidden();

  // Invalid room code is rejected for join.
  await page.getByTestId('room-id-input').fill('!!');
  await page.getByTestId('password-input').fill('valid-password');
  await page.getByTestId('join-room-btn').click();
  await expect(page.locator('#room-error')).toBeVisible();
  await expect(page.getByTestId('room-view')).toBeHidden();
});

test('two peers stay encrypted and synchronized across play, pause, seek, queue and next', async ({ browser }) => {
  test.setTimeout(180_000);
  const room = `WAVE-E2E-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const password = 'wave-pass-1234';

  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  const pageErrors = [];
  for (const [name, p] of [
    ['A', a],
    ['B', b],
  ]) {
    p.on('pageerror', (err) => pageErrors.push(`${name}: ${err.message}`));
  }

  await a.goto('/?room=' + room);
  await b.goto('/?room=' + room);

  // A creates the room.
  await a.getByTestId('nickname-input').fill('Alice');
  await a.getByTestId('password-input').fill(password);
  await a.getByTestId('create-room-btn').click();
  await expect(a.getByTestId('room-view')).toBeVisible({ timeout: 30_000 });
  await expect(a.getByTestId('room-code')).toContainText(room);

  // B joins with the same code + password.
  await b.getByTestId('nickname-input').fill('Bob');
  await b.getByTestId('password-input').fill(password);
  await b.getByTestId('join-room-btn').click();
  await expect(b.getByTestId('room-view')).toBeVisible({ timeout: 30_000 });

  // Presence converges to 2 peers each.
  await expect(a.getByTestId('peer-count')).toContainText('2', { timeout: 20_000 });
  await expect(b.getByTestId('peer-count')).toContainText('2', { timeout: 20_000 });

  // A adds and starts the bundled demo track; B receives the encrypted queue state and starts playing too.
  await a.getByTestId('demo-track-btn').first().click();
  await expect(a.getByTestId('track-title')).toContainText('Neon Tide', { timeout: 10_000 });
  await expect(b.getByTestId('track-title')).toContainText('Neon Tide', { timeout: 10_000 });
  await expect(b.getByTestId('queue-list')).toContainText('Neon Tide', { timeout: 10_000 });
  await expectPlaying(a);
  await expectPlaying(b);
  const [ta, tb] = await Promise.all([
    a.evaluate(() => document.querySelector('audio').currentTime),
    b.evaluate(() => document.querySelector('audio').currentTime),
  ]);
  expect(Math.abs(ta - tb)).toBeLessThan(2);

  // While playing, the leader heartbeat keeps both peers close.
  await a.waitForTimeout(2600);
  const [ta2, tb2] = await Promise.all([
    a.evaluate(() => document.querySelector('audio').currentTime),
    b.evaluate(() => document.querySelector('audio').currentTime),
  ]);
  expect(Math.abs(ta2 - tb2)).toBeLessThan(1.5);
  expect(ta2).toBeGreaterThan(ta);

  // Any peer controls playback: B pauses, A pauses.
  await b.getByTestId('play-pause-btn').click();
  await expectPaused(b);
  await expectPaused(a);

  // B seeks to 20s; both audio elements jump there.
  const seekTo = 20;
  await b.getByTestId('seek-slider').evaluate((el, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, String(value));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, seekTo);
  await expect
    .poll(async () => Math.abs((await a.evaluate(audioState)).time - seekTo), { timeout: 15_000 })
    .toBeLessThan(2);
  await expect
    .poll(async () => Math.abs((await b.evaluate(audioState)).time - seekTo), { timeout: 15_000 })
    .toBeLessThan(2);

  // B adds a second track through the modal; A sees it in the shared queue.
  const demoUrl = new URL('/demo/wave-demo.mp3', b.url()).href;
  await b.getByTestId('add-track-btn').click();
  await expect(b.getByTestId('save-track-btn')).toBeVisible();
  await b.getByTestId('track-url-input').fill(demoUrl);
  await b.getByTestId('track-title-input').fill('Second Wave');
  await b.getByTestId('track-artist-input').fill('Tester');
  await b.getByTestId('save-track-btn').click();
  await expect(a.getByTestId('queue-list')).toContainText('Second Wave', { timeout: 10_000 });
  await expect(b.getByTestId('queue-list')).toContainText('Second Wave', { timeout: 10_000 });

  // A skips to the second track; both play it.
  await a.getByTestId('next-btn').click();
  await expect(a.getByTestId('track-title')).toContainText('Second Wave', { timeout: 10_000 });
  await expect(b.getByTestId('track-title')).toContainText('Second Wave', { timeout: 10_000 });
  await expectPlaying(a);
  await expectPlaying(b);

  // Encryption check: a third peer with the wrong password joins the same room code.
  // It must not be able to read the real queue, and existing peers flag undecryptable traffic.
  const ctxC = await browser.newContext();
  const c = await ctxC.newPage();
  await c.goto('/?room=' + room);
  await c.getByTestId('nickname-input').fill('Eve');
  await c.getByTestId('password-input').fill('definitely-wrong-pass');
  await c.getByTestId('join-room-btn').click();
  await expect(c.getByTestId('room-view')).toBeVisible({ timeout: 30_000 });
  await expect(c.getByText(/decrypt/i).first()).toBeVisible({ timeout: 25_000 });
  await expect(a.getByText(/decrypt/i).first()).toBeVisible({ timeout: 15_000 });
  await c.waitForTimeout(1500);
  await expect(c.getByTestId('queue-list')).not.toContainText('Second Wave');
  await expect(c.getByTestId('track-title')).not.toContainText('Second Wave');
  // The legitimate peers still see each other and the real state.
  await expect(a.getByTestId('track-title')).toContainText('Second Wave');

  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([]);
  await ctxA.close();
  await ctxB.close();
  await ctxC.close();
});
