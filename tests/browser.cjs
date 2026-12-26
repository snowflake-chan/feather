const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const fs = require('fs'),
  http = require('http'),
  path = require('path');
const root = path.resolve(process.env.CLIENT_DIST || '../feather-old/client/dist');
const base = process.argv[2].replace(/\/$/, '');
const errors = [];
const server = http.createServer((req, res) => {
  let p = new URL(req.url, 'http://localhost').pathname;
  const f = path.join(root, p === '/' ? 'index.html' : p);
  if (!f.startsWith(root + '/') || !fs.existsSync(f)) return res.writeHead(404).end();
  if (p === '/config.json')
    return res.end(fs.readFileSync(f, 'utf8').replaceAll('http://127.0.0.1:3002', base));
  const ext = path.extname(f);
  res.setHeader(
    'Content-Type',
    {
      '.js': 'application/javascript',
      '.html': 'text/html',
      '.css': 'text/css',
      '.wasm': 'application/wasm',
    }[ext] || 'application/octet-stream',
  );
  fs.createReadStream(f).pipe(res);
});
server.listen(0, '127.0.0.1', async () => {
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--enable-unsafe-swiftshader'],
  });
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.log('error', e.message.slice(0, 140)));
    page.on('console', (m) => {
      if (m.type() === 'error') console.log(m.text().slice(0, 135));
    });
    page.on('response', (r) => {
      if (r.url().startsWith(base) && r.status() >= 400) errors.push(r.status());
      if (r.status() >= 400) console.log(r.status(), r.url().slice(0, 110));
    });
    page.on('websocket', (w) => console.log('ws', w.url().split('?')[0]));
    const evaluate = (code) =>
      require('node:child_process')
        .execFileSync('bin/feather', ['eval', process.argv[3], code], {
          encoding: 'utf8',
          timeout: 12000,
        })
        .trim();
    evaluate('globalThis.inputCount=0; world.onPress(()=>globalThis.inputCount++); 1');
    const start = Date.now();
    await page.goto('http://127.0.0.1:' + server.address().port);
    let joinedMs;
    while (Date.now() - start < 20000) {
      if (evaluate('world.querySelectorAll("player").length') === '1') {
        joinedMs ??= Date.now() - start;
        await page.mouse.click(640, 360);
        await page.keyboard.press('Space', { delay: 150 });
        await page.keyboard.press('w', { delay: 150 });
        if (Number(evaluate('globalThis.inputCount')) > 0) break;
      }
      await page.waitForTimeout(250);
    }
    const inputMs = Date.now() - start;
    const presses = Number(evaluate('globalThis.inputCount'));
    console.log({ joinedMs, inputMs, presses });
    if (!joinedMs || !(presses > 0)) errors.push('player input missing');
    await page.waitForTimeout(2000);
    if (errors.length) throw Error(errors.join(','));
  } finally {
    await browser.close();
    server.close();
  }
});
