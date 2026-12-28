import { chromium } from 'playwright-core';
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
try {
  const b = await chromium.launch({ executablePath: edge, headless: false, timeout: 60000, args: ['--no-sandbox'] });
  const p = await b.newPage();
  await p.goto('about:blank');
  console.log('WIN_HEADED_OK', await p.evaluate(() => navigator.userAgent));
  await b.close();
} catch (e) {
  console.error('WIN_HEADED_ERR', e && e.message || e);
  process.exit(1);
}
