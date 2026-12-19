// Renders index.html?export frame by frame in headless Chrome and encodes the frames with ffmpeg.
// Needs Node 22 or newer, Chrome and ffmpeg.
//
//   node export.js [out.mp4] [fps]
//
// Set CHROME to the Chrome binary if it is not in the default Windows location.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const out = process.argv[2] || path.join(__dirname, 'rrkernel-explained.mp4');
const fps = +process.argv[3] || 30;
const url = pathToFileURL(path.join(__dirname, 'index.html')).href + '?export';
const chromePath = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9333;

const chrome = spawn(chromePath, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(os.tmpdir(), 'rrkernel-export-chrome')}`,
  '--window-size=1920,1080', '--hide-scrollbars', '--force-device-scale-factor=1',
  '--no-first-run', '--no-default-browser-check', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pageSocket() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error('Chrome did not start');
}

(async () => {
  const ws = new WebSocket(await pageSocket());
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJs = async (expression) => {
    const m = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (m.error || m.result.exceptionDetails) throw new Error(JSON.stringify(m.error || m.result.exceptionDetails));
    return m.result.result.value;
  };

  await send('Page.enable');
  await send('Page.navigate', { url });
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    try { if (await evalJs('!!(window.__video && window.__video.ready)')) break; } catch {}
  }
  await evalJs('window.__video.ready.then(() => true)');
  await evalJs('document.fonts.ready.then(() => true)');
  const duration = await evalJs('window.__video.duration');
  const frames = Math.ceil(duration * fps);
  console.log(`${duration.toFixed(2)} s, ${frames} frames at ${fps} fps`);

  const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', '-',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '22', '-preset', 'slow', '-tune', 'animation', '-movflags', '+faststart', out],
  { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((r) => ff.on('close', r));

  const t0 = Date.now();
  for (let f = 0; f < frames; f++) {
    const t = Math.min(f / fps, duration - 1e-3);
    const data = await evalJs(`(window.__video.render(${t}), document.getElementById('cv').toDataURL('image/jpeg', 0.95))`);
    const buf = Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    if (f % 900 === 0) console.log(`frame ${f} of ${frames}, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
  ff.stdin.end();
  const code = await done;
  ws.close();
  chrome.kill();
  console.log(`ffmpeg exited with ${code} after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  process.exit(code);
})().catch((e) => { console.error(e); chrome.kill(); process.exit(1); });
