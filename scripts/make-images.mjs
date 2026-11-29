// Renders the app icons (192 and 512) and the 1280x640 social preview from small SVG sources with
// the Chromium that Playwright drives. Run: CHROME_PATH=... node scripts/make-images.mjs
import { chromium } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';

const exe = process.env.CHROME_PATH;
const browser = await chromium.launch(exe ? { executablePath: exe } : {});
const icon = readFileSync(new URL('../web/public/favicon.svg', import.meta.url), 'utf8');

async function render(html, width, height, out) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  await page.setContent(html);
  await page.screenshot({ path: out, omitBackground: false });
  await page.close();
}

for (const size of [192, 512]) {
  await render(
    `<body style="margin:0">${icon.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body>`,
    size,
    size,
    new URL(`../web/public/icon-${size}.png`, import.meta.url).pathname,
  );
}

const social = `<!doctype html><html><body style="margin:0;width:1280px;height:640px;background:#f7f4ed;font-family:'Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;color:#1d1a16;position:relative;overflow:hidden">
<div style="position:absolute;left:72px;top:64px;display:flex;align-items:center;gap:20px">
  ${icon.replace('<svg ', '<svg width="84" height="84" ')}
  <div style="font-size:64px;font-weight:700;letter-spacing:-0.02em">Kod<span style="color:#9a3412">i</span></div>
</div>
<div style="position:absolute;left:72px;top:200px;width:700px;font-size:54px;line-height:1.14;font-weight:600">Rent collected by M‑Pesa prompt, matched to the right unit and month.</div>
<div style="position:absolute;left:72px;top:455px;width:640px;font-family:system-ui,sans-serif;font-size:26px;line-height:1.4;color:#4d463b">Arrears ageing, plain tenant statements, a double-entry journal. A demo with invented data.</div>
<div style="position:absolute;left:72px;bottom:48px;font-family:ui-monospace,Menlo,monospace;font-size:22px;color:#4d463b">TypeScript · Hono · SQLite in the browser</div>
<div style="position:absolute;right:72px;top:96px;width:380px;font-family:system-ui,sans-serif;font-variant-numeric:tabular-nums">
  <div style="font-size:18px;letter-spacing:.06em;text-transform:uppercase;color:#4d463b;border-bottom:2px solid #1d1a16;padding-bottom:8px">Arrears ageing</div>
  <div style="display:flex;height:34px;margin-top:18px;border:1px solid #8b8372;border-radius:4px;overflow:hidden">
    <span style="flex:1;background:#5f8366"></span><span style="flex:4;background:#9c7a00;border-left:3px solid #f7f4ed"></span><span style="flex:2;background:#b45f12;border-left:3px solid #f7f4ed"></span><span style="flex:1.6;background:#b03a24;border-left:3px solid #f7f4ed"></span><span style="flex:1.8;background:#7d1f1f;border-left:3px solid #f7f4ed"></span>
  </div>
  <table style="width:100%;margin-top:20px;border-collapse:collapse;font-size:22px">
    <tr><td style="padding:7px 0">Not yet due</td><td style="text-align:right">KES 20,500</td></tr>
    <tr><td style="padding:7px 0">1 to 30 days</td><td style="text-align:right">KES 88,500</td></tr>
    <tr><td style="padding:7px 0">31 to 60 days</td><td style="text-align:right">KES 41,700</td></tr>
    <tr><td style="padding:7px 0">61 to 90 days</td><td style="text-align:right">KES 33,000</td></tr>
    <tr><td style="padding:7px 0">Over 90 days</td><td style="text-align:right">KES 37,500</td></tr>
  </table>
</div>
</body></html>`;
await render(social, 1280, 640, new URL('../docs/social-preview.png', import.meta.url).pathname);
writeFileSync(new URL('../.measure/images.done', import.meta.url), String(Date.now()));
await browser.close();
