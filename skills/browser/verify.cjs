const assert = require('node:assert/strict');
const { mkdir, readFile } = require('node:fs/promises');
const { chromium } = require('patchright-core');

async function verify() {
  const manifest = JSON.parse(await readFile('/agent/current/global/mcp/browser/mcp.json', 'utf8'));
  const option = (name) => manifest.args[manifest.args.indexOf(name) + 1];
  const browser = await chromium.launch({
    executablePath: option('--executable-path'),
    headless: true,
    chromiumSandbox: false,
    proxy: { server: option('--proxy-server'), bypass: option('--proxy-bypass') },
  });
  try {
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    await page.goto('https://example.com', { waitUntil: 'domcontentloaded', timeout: 30000 });
    assert.equal(await page.title(), 'Example Domain');
    await context.addCookies([{ name: 'isolation-probe', value: 'first', url: 'https://example.com' }]);
    const second = await browser.newContext();
    assert.deepEqual(await second.cookies(), []);
    await second.close();

    await page.setContent('<label>Name <input id="name"></label><button onclick="document.querySelector(\'output\').textContent=document.querySelector(\'input\').value">Apply</button><output></output><a download="probe.txt" href="data:text/plain,browser-download">Download</a>');
    await page.getByLabel('Name').fill('Patchright interaction');
    await page.getByRole('button', { name: 'Apply' }).click();
    assert.equal(await page.locator('output').textContent(), 'Patchright interaction');
    const output = '/workspace/out/browser';
    await mkdir(output, { recursive: true });
    const screenshot = await page.screenshot({ path: `${output}/verification.png` });
    assert.equal(screenshot.subarray(1, 4).toString(), 'PNG');
    const downloadPending = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download' }).click();
    const download = await downloadPending;
    await download.saveAs(`${output}/verification.txt`);
    assert.equal(await readFile(`${output}/verification.txt`, 'utf8'), 'browser-download');
    console.log(JSON.stringify({ version: browser.version(), publicNavigation: true, interaction: true, screenshot: true, download: true, isolatedContext: true }));
  } finally {
    await browser.close();
  }
}

verify().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
