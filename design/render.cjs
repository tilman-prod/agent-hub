const { chromium } = require('playwright');
const fs = require('fs');
(async () => {
  const b = await chromium.launch({ args: ['--no-sandbox'] });
  const svg = fs.readFileSync(__dirname + '/icon.svg', 'utf8');
  const out = process.argv[2];
  const sizes = { 'web/icon.png': 512, 'res/mipmap-mdpi/ic_launcher.png': 48, 'res/mipmap-hdpi/ic_launcher.png': 72, 'res/mipmap-xhdpi/ic_launcher.png': 96, 'res/mipmap-xxhdpi/ic_launcher.png': 144, 'res/mipmap-xxxhdpi/ic_launcher.png': 192, 'res/drawable/ic_notify.png': 96 };
  for (const [f, s] of Object.entries(sizes)) {
    const p = await b.newPage({ viewport: { width: s, height: s } });
    await p.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('width="512" height="512"', `width="${s}" height="${s}"`)}</body></html>`);
    fs.mkdirSync(require('path').dirname(out + '/' + f), { recursive: true });
    await p.screenshot({ path: out + '/' + f, omitBackground: true }); await p.close();
  }
  await b.close();
})();
