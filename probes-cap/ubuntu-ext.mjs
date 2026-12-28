import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
const dir = path.resolve('ext');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'cap', version: '1.0', background: { service_worker: 'sw.js', type: 'module' } }));
fs.writeFileSync(path.join(dir, 'sw.js'), 'self.addEventListener("install",()=>{});');
for (const headless of [false, true]) {
  try {
    const ctx = await chromium.launchPersistentContext('/tmp/cap-prof-' + headless, {
      headless, timeout: 60000,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--no-sandbox', '--disable-extensions-except=' + dir, '--load-extension=' + dir],
    });
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 30000 });
    console.log('UBUNTU_MV3_OK headless=' + headless, sw.url());
    await ctx.close();
  } catch (e) {
    console.error('UBUNTU_MV3_FAIL headless=' + headless, e && e.message || e);
  }
}
