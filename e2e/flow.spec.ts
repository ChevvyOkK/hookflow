import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';

const PASSWORD = 'correct-horse-battery';
const SHOTS = process.env.SCREENSHOT_DIR ?? 'docs/screenshots';

/** A webhook receiver of a customer that the test can switch between healthy (200) and broken (500). */
async function startReceiver() {
  let status = 200;
  let nextStatus: number | undefined;
  const hits: { id: string | string[] | undefined; status: number }[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.statusCode = nextStatus ?? status;
      nextStatus = undefined;
      hits.push({ id: req.headers['webhook-id'], status: res.statusCode });
      res.end(res.statusCode === 200 ? 'ok' : 'receiver is broken');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    respondWith: (s: number) => {
      status = s;
    },
    failNext: () => {
      nextStatus = 500;
    },
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

test('login, application, endpoint, message, retries and manual retry', async ({ page }) => {
  const receiver = await startReceiver();
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const email = `e2e-${randomUUID()}@example.com`;

    // Unauthenticated users land on the login page.
    await page.goto('/apps');
    await expect(page).toHaveURL(/\/login$/);
    await shot(page, '01-login');

    // Sign up, sign out, sign in again.
    await page.getByRole('button', { name: 'Need an account? Sign up' }).click();
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByLabel('Organization name').fill('Acme Inc');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByRole('heading', { name: 'Applications' })).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Applications' })).toBeVisible();

    // Event type, then an application.
    await page.getByRole('link', { name: 'Event types' }).click();
    await page.getByLabel('Name').fill('order.created');
    await page.getByRole('button', { name: 'Register event type' }).click();
    await expect(page.getByRole('cell', { name: 'order.created', exact: true })).toBeVisible();

    await page.getByRole('link', { name: 'Applications' }).click();
    await page.getByLabel('New application').fill('Acme Corp');
    await page.getByRole('button', { name: 'Create application' }).click();
    await shot(page, '02-applications');
    await page.getByRole('link', { name: 'Acme Corp' }).click();

    // Endpoint pointing at the local receiver; the signing secret is shown once.
    await page.getByLabel('Endpoint URL').fill(receiver.url);
    await page.getByRole('button', { name: 'Add endpoint' }).click();
    await expect(page.getByTestId('secret')).toContainText('whsec_');
    await expect(page.getByRole('cell', { name: receiver.url })).toBeVisible();
    await shot(page, '03-endpoints');

    // Let the broker schedule a real retry after a single transient failure.
    receiver.failNext();
    await page.getByRole('tab', { name: 'Messages' }).click();
    await page.getByLabel('Event type (must be registered)').fill('order.created');
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(
      page.getByRole('row', { name: /order\.created/ }).getByText('succeeded'),
    ).toBeVisible();
    expect(receiver.hits.map((hit) => hit.status)).toEqual([500, 200]);
    expect(receiver.hits[0]?.id).toBeTruthy();
    expect(receiver.hits[1]?.id).toBe(receiver.hits[0]?.id);
    await page
      .getByRole('row', { name: /order\.created/ })
      .getByRole('link')
      .click();
    await expect(page.getByTestId('attempt-result')).toHaveText(['500', '200']);
    await shot(page, '07-automatic-retry');
    await page.getByRole('link', { name: 'Back to application' }).click();
    await page.getByRole('tab', { name: 'Messages' }).click();

    // The status filter narrows the list.
    await page.getByRole('button', { name: 'failed', exact: true }).click();
    await expect(page.getByText('No messages with a failed delivery.')).toBeVisible();
    await page.getByRole('button', { name: 'all', exact: true }).click();

    // Break the receiver and send again: attempt 1 fails, the retry follows seconds later.
    receiver.respondWith(500);
    await page.getByLabel('Event type (must be registered)').fill('order.created');
    await page.getByRole('button', { name: 'Send message' }).click();
    const unsuccessful = page.getByRole('row', { name: /pending|failed/ }).getByRole('link');
    await expect(unsuccessful).toBeVisible();
    await unsuccessful.click();
    await expect(page).toHaveURL(/\/messages\//);
    const messageId = page.url().split('/').pop() as string;

    // After the second failure the schedule waits minutes. Moving the delivery to its last attempt
    // (as the worker integration tests do) lets the retry that follows exhaust the budget.
    await expect
      .poll(
        async () => {
          const r = await db.query(
            'UPDATE deliveries SET attempt_count = 6 WHERE message_id = $1 AND attempt_count = 1',
            [messageId],
          );
          return r.rowCount;
        },
        { intervals: [100], timeout: 20_000 },
      )
      .toBe(1);

    await expect(page.getByTestId('attempt-result')).toHaveText(['500', '500'], {
      timeout: 30_000,
    });
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 30_000 });
    await shot(page, '04-message-failed');

    // The receiver recovers; the manual retry delivers.
    receiver.respondWith(200);
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('attempt-result')).toHaveText(['500', '500', '200']);
    await expect(page.getByRole('cell', { name: 'succeeded', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await shot(page, '05-message-succeeded');

    // Charts aggregate the attempts of the whole application.
    await page.getByRole('link', { name: 'Back to application' }).click();
    await page.getByRole('tab', { name: 'Stats' }).click();
    await expect(page.getByRole('img', { name: 'Success rate per hour' })).toBeVisible();
    await expect(page.getByRole('img', { name: 'Attempt latency per hour' })).toBeVisible();
    await expect(page.getByTestId('success-rate')).toHaveText('40.0%'); // 2 ok of 5 attempts
    await shot(page, '06-stats');
  } finally {
    await db.end();
    await receiver.close();
  }
});

test('endpoint disable, secret rotation and organization switch', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Need an account? Sign up' }).click();
  await page.getByLabel('Email').fill(`e2e-${randomUUID()}@example.com`);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('Organization name').fill('First Org');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByLabel('New application').fill('Only in first org');
  await page.getByRole('button', { name: 'Create application' }).click();
  await page.getByRole('link', { name: 'Only in first org' }).click();

  await page.getByLabel('Endpoint URL').fill('http://127.0.0.1:9/never');
  await page.getByRole('button', { name: 'Add endpoint' }).click();
  const firstSecret = await page.getByTestId('secret').innerText();
  await page.getByRole('button', { name: 'Dismiss' }).click();

  page.once('dialog', (d) => void d.accept());
  await page.getByRole('button', { name: 'Rotate secret' }).click();
  await expect(page.getByTestId('secret')).not.toHaveText(firstSecret);

  await page.getByRole('button', { name: 'Disable' }).click();
  await expect(page.getByRole('row', { name: /never/ }).getByText('disabled')).toBeVisible();
  await page.getByRole('button', { name: 'Enable' }).click();
  await expect(page.getByRole('row', { name: /never/ }).getByText('active')).toBeVisible();

  // A second organization starts empty and the data of the first one is not visible in it.
  page.once('dialog', (d) => void d.accept('Second Org'));
  await page.getByRole('button', { name: 'New org' }).click();
  await expect(page.getByLabel('Organization')).toContainText('Second Org');
  await expect(page.getByText('No applications yet')).toBeVisible();

  await page.getByLabel('Organization').selectOption({ label: 'First Org (owner)' });
  await expect(page.getByRole('link', { name: 'Only in first org' })).toBeVisible();
});
