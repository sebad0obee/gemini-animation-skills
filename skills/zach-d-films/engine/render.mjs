// Usage:
//   node render.mjs stills 0.5,3,7.2 out_dir      -> PNG stills
//   node render.mjs video out.mp4 [fps] [from] [to] -> frames piped to ffmpeg (no audio)
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
const ROOT_PREFIX = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
// The skill deliberately symlinks the project's node_modules to the shared kit.
// Resolve Playwright's real install once, then serve only requests under that
// exact dependency root rather than trusting arbitrary symlinks in the project.
const PLAYWRIGHT_ENTRY = fileURLToPath(import.meta.resolve('playwright'));
const NODE_MODULES = fs.realpathSync(path.resolve(path.dirname(PLAYWRIGHT_ENTRY), '..'));
const NODE_MODULES_PREFIX = NODE_MODULES.endsWith(path.sep) ? NODE_MODULES : NODE_MODULES + path.sep;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.woff2': 'font/woff2', '.m4a': 'audio/mp4' };
let port;
const server = http.createServer((req, res) => {
  // The renderer is local-only. Reject unexpected hosts/methods to reduce the
  // chance that a browser on another site can use this server (DNS rebinding).
  if (req.headers.host !== `127.0.0.1:${port}`) {
    res.writeHead(403); res.end(); return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return;
  }
  // Reject malformed URLs and paths that resolve outside the engine folder.
  let requestPath;
  try {
    requestPath = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname);
  } catch {
    res.writeHead(400); res.end(); return;
  }
  const isDependencyRequest = requestPath === '/node_modules' || requestPath.startsWith('/node_modules/');
  const allowedRoot = isDependencyRequest ? NODE_MODULES : ROOT;
  const allowedPrefix = isDependencyRequest ? NODE_MODULES_PREFIX : ROOT_PREFIX;
  const relativeRequestPath = isDependencyRequest ? requestPath.slice('/node_modules'.length) : requestPath;
  const p = path.resolve(allowedRoot, '.' + relativeRequestPath);
  const relative = path.relative(allowedRoot, p);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    res.writeHead(403); res.end(); return;
  }
  fs.realpath(p, (realErr, realPath) => {
    if (realErr || (realPath !== allowedRoot && !realPath.startsWith(allowedPrefix))) {
      res.writeHead(404); res.end(); return;
    }
    fs.readFile(realPath, (e, d) => {
      if (e) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': types[path.extname(realPath)] || 'application/octet-stream', 'x-content-type-options': 'nosniff' });
      if (req.method === 'HEAD') { res.end(); return; }
      res.end(d);
    });
  });
}).listen(0, '127.0.0.1');
port = server.address().port;

// GL=swiftshader forces software WebGL (slow, but works on machines without a usable GPU)
const GL = process.env.GL === 'swiftshader' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : ['--enable-gpu'];
const browser = await chromium.launch({ args: [...GL, '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 720, height: 1280 } });
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console.log('[page]', m.text()); });
page.on('pageerror', e => console.log('[pageerror]', e.message));
await page.goto(`http://127.0.0.1:${port}/index.html?render=1`);
await page.waitForFunction(() => window.renderAt && window.ready);
await page.evaluate(() => window.ready);
const shot = () => page.screenshot({ clip: { x: 0, y: 0, width: 720, height: 1280 }, type: 'png' });

const [mode, a, b, c, d, e] = process.argv.slice(2);
if (mode === 'stills') {
  fs.mkdirSync(b, { recursive: true });
  for (const t of a.split(',').map(Number)) {
    const t0 = Date.now();
    await page.evaluate(t => window.renderAt(t), t);
    fs.writeFileSync(path.join(b, `t_${t.toFixed(2)}.png`), await shot());
    console.log('still', t, Date.now() - t0, 'ms');
  }
} else {
  const fps = Number(b || 30), dur = await page.evaluate(() => window.DURATION);
  const from = Number(c || 0), to = Math.min(Number(d || dur), dur);
  const n0 = Math.round(from * fps), n1 = Math.floor(to * fps);
  const ff = spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-', '-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-pix_fmt', 'yuv420p', a], { stdio: ['pipe', 'inherit', 'inherit'] });
  const T0 = Date.now();
  for (let n = n0; n < n1; n++) {
    await page.evaluate(t => window.renderAt(t), n / fps);
    const buf = await shot();
    if (!ff.stdin.write(buf)) await new Promise(r => ff.stdin.once('drain', r));
    if (n % 30 === 0) console.log(`frame ${n}/${n1} ${((Date.now() - T0) / (n - n0 + 1)).toFixed(0)} ms/frame`);
  }
  ff.stdin.end();
  await new Promise(r => ff.on('close', r));
}
await browser.close();
server.close();
