/* Run against a Stellar server with AUTH_ENABLED=true. A cached forecast
   used to paint over the sign-in form once the weather assets loaded. */
const assert = require('node:assert/strict');
const { chromium, webkit, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { forecast } = require('../weather_fixture.cjs');

const base = process.env.STELLAR_TEST_URL || 'http://127.0.0.1:8000';

async function check(engine, options) {
  const browser = await engine.launch(engine === chromium && process.env.CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
  try {
    const context = await browser.newContext(options);
    await context.addInitScript(data => {
      localStorage.setItem('stellar:weather:theme', 'true');
      localStorage.setItem('stellar:weather:place', JSON.stringify({ name: 'Sample City', latitude: 10, longitude: 20 }));
      localStorage.setItem('stellar:weather:forecast', JSON.stringify({ key: '10,20', at: Date.now(), data }));
    }, forecast(63));
    const page = await context.newPage();
    const weatherRequests = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.includes('/weather')) weatherRequests.push(path);
    });

    const response = await page.goto(base + '/tasks', { waitUntil: 'networkidle' });
    assert.equal(response.status(), 200);
    assert.equal(new URL(page.url()).pathname, '/login');
    assert.equal(await page.getByRole('heading', { name: 'Sign in' }).isVisible(), true);
    await page.getByLabel('Email').fill('test@example.com');
    assert.equal(await page.getByLabel('Email').inputValue(), 'test@example.com');
    assert.deepEqual(weatherRequests, [], 'Sign-in should not load weather');
    assert.equal(await page.locator('.stellar-weather-backdrop').count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem('stellar:weather:theme')), 'true');
  } finally {
    await browser.close();
  }
}

(async () => {
  await check(chromium, {});
  await check(webkit, devices['iPhone 13']);
  console.log('Sign-in stayed visible and editable with a warm weather cache in Chrome and mobile WebKit.');
})().catch(error => { console.error(error); process.exitCode = 1; });
