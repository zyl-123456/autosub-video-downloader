/**
 * 抖音下载器（浏览器抓流）
 * ---------------------------------------------------------------------------
 * 为什么不用 yt-dlp / f2 这类纯 HTTP 工具：
 *   抖音的 aweme/detail 接口需要 a_bogus 签名 + Argus 浏览器指纹校验，
 *   yt-dlp 直接 403（报 "Fresh cookies needed"，其实是缺签名），
 *   f2 能算签名，但 2026-12 起接口改版，返回 200 + 空响应体，同样拿不到数据。
 *
 * 本方案绕开接口，直接"当一个真浏览器用"：
 *   1) 用本机 Chrome（独立临时 profile，headless）打开视频页
 *   2) 监听网络请求，抓播放器自己发出的媒体流地址（media-video / media-audio）
 *   3) 带 Referer 下载两条流（CDN 只校验 Referer/UA，不校验签名）
 *   4) ffmpeg -c copy 合成 mp4
 *
 * 用法：node douyin-browser.js <视频页URL> <输出目录> [--probe]
 * 输出协议（由 server.js 解析）：
 *   [标题] xxx / [进度] N% / [完成] <文件绝对路径>|<标题> / [错误] xxx
 *
 * --probe 探针模式：只抓流地址并核实 CDN 是否仍"只认 Referer"，不下载媒体、不写输出目录。
 *   供 _verify-douyin.js 回归用（见 04 的 TD-002）。退出码：0 抓到且 CDN 可用；2 抓到但 CDN 拒绝；1 没抓到。
 *   注意探针用独立标记 [探针完成]，不带 [完成]，避免被 server.js 误当成下载成功。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');

const URL_ARG = process.argv[2];
const PROBE = process.argv.includes('--probe');
const OUT_DIR = (process.argv[3] && !process.argv[3].startsWith('--'))
  ? process.argv[3]
  : path.join(__dirname, 'downloaded videos');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const FFMPEG = (() => {
  const local = path.join(__dirname, 'ffmpeg', 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  return fs.existsSync(local) ? local : 'ffmpeg';
})();

const say = (s) => { try { process.stdout.write(s + '\n'); } catch (e) {} };
const fail = (msg) => { say('[错误] ' + msg); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const c = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  return c.find((p) => p && fs.existsSync(p)) || '';
}

function httpJson(port, method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { resolve(s); } });
    });
    req.on('error', reject);
    req.end();
  });
}

// 带 Referer 下载单个媒体轨，边下边报进度
function download(url, dest, onBytes) {
  return new Promise((resolve, reject) => {
    const go = (u, redirects = 0) => {
      if (redirects > 5) return reject(new Error('重定向过多'));
      const mod = u.startsWith('https:') ? https : http;
      const req = mod.get(u, {
        headers: {
          'User-Agent': UA,
          'Referer': 'https://www.douyin.com/',
          'Accept': '*/*',
        },
        timeout: 60000,
      }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, u).toString();
          return go(next, redirects + 1);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
        const total = Number(res.headers['content-length'] || 0);
        let got = 0;
        const ws = fs.createWriteStream(dest);
        res.on('data', (c) => { got += c.length; onBytes && onBytes(got, total); });
        res.on('error', reject);
        ws.on('error', reject);
        ws.on('finish', () => resolve(got));
        res.pipe(ws);
      });
      req.on('timeout', () => req.destroy(new Error('下载超时')));
      req.on('error', reject);
    };
    go(url);
  });
}

// 探针：只发一次极小范围请求，确认 CDN 仍接受"只带 Referer"的下载（04 的 TD-005 前提）
// 只读响应头就断开，不落盘。返回 { status, ok, type, total }
function probeCdn(u, redirects = 0) {
  return new Promise((resolve, reject) => {
    const mod = u.startsWith('https:') ? https : http;
    const req = mod.get(u, {
      headers: {
        'User-Agent': UA,
        'Referer': 'https://www.douyin.com/',
        'Accept': '*/*',
        'Range': 'bytes=0-1023',
      },
      timeout: 20000,
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
        res.resume();
        const next = new URL(res.headers.location, u).toString();
        return resolve(probeCdn(next, redirects + 1));
      }
      const cr = String(res.headers['content-range'] || '');          // bytes 0-1023/97000000
      const m = cr.match(/\/(\d+)\s*$/);
      const total = m ? Number(m[1]) : Number(res.headers['content-length'] || 0);
      const info = {
        status: res.statusCode,
        ok: res.statusCode === 200 || res.statusCode === 206,
        type: String(res.headers['content-type'] || '').split(';')[0],
        total,
      };
      res.destroy();   // 头到手就断，不留连接
      resolve(info);
    });
    req.on('timeout', () => req.destroy(new Error('探针超时')));
    req.on('error', reject);
  });
}

function mergeTo(videoFile, audioFile, outFile) {
  return new Promise((resolve, reject) => {
    const args = audioFile
      ? ['-y', '-loglevel', 'error', '-i', videoFile, '-i', audioFile, '-c', 'copy', '-movflags', '+faststart', outFile]
      : ['-y', '-loglevel', 'error', '-i', videoFile, '-c', 'copy', '-movflags', '+faststart', outFile];
    const p = spawn(FFMPEG, args, { windowsHide: true });
    let err = '';
    p.stderr.on('data', (c) => (err += c.toString()));
    p.on('error', (e) => reject(new Error('ffmpeg 启动失败：' + e.message)));
    p.on('close', (code) => code === 0 ? resolve() : reject(new Error('ffmpeg 合成失败：' + err.slice(-300))));
  });
}

(async () => {
  if (!URL_ARG) fail('缺少视频页 URL');
  const chrome = findChrome();
  if (!chrome) fail('找不到 Chrome/Edge，无法用浏览器抓流');

  // 端口/配置目录每次随机，避免和上一次残留的 Chrome 撞车
  const mkPort = () => 9300 + Math.floor(Math.random() * 400);
  let port = mkPort();
  let profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-cdp-'));
  // Chrome 的 stderr 留下来：端口起不来时至少能看到真实原因（崩溃/被拦截/配置目录锁）
  let chromeErr = '';
  let chromeProc = null;
  let ws = null;

  const launch = () => {
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--headless=new', '--disable-gpu', '--mute-audio',
      '--no-first-run', '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      'about:blank',
    ];
    chromeErr = '';
    chromeProc = spawn(chrome, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    chromeProc.stderr.on('data', (c) => { if (chromeErr.length < 4000) chromeErr += c.toString(); });
  };

  const cleanup = () => {
    try { if (ws) ws.close(); } catch (e) {}
    try { if (chromeProc) chromeProc.kill('SIGKILL'); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} }, 300);
  };

  // 等 CDP 端口就绪；没起来就换端口 + 换配置目录重来一次
  // （实测首次创建临时 profile 时偶发慢/被安全软件扫，单次等待会误判失败）
  const waitPort = async (budgetMs, stepMs) => {
    for (let waited = 0; waited < budgetMs; waited += stepMs) {
      try { await httpJson(port, 'GET', '/json/version'); return true; } catch (e) { await sleep(stepMs); }
    }
    return false;
  };

  try {
    say('[状态] 启动浏览器');
    launch();
    let up = await waitPort(25000, 300);
    if (!up) {
      say('[状态] 浏览器启动慢，重试一次');
      try { chromeProc.kill('SIGKILL'); } catch (e) {}
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
      port = mkPort();
      profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-cdp-'));
      launch();
      up = await waitPort(25000, 300);
    }
    if (!up) {
      const hint = chromeErr.trim() ? '：' + chromeErr.trim().split('\n').slice(-2).join(' ') : '';
      throw new Error('浏览器调试端口没起来' + hint);
    }

    const target = await httpJson(port, 'PUT', '/json/new?' + encodeURIComponent(URL_ARG));
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP 连接失败')); });

    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    };
    const send = (method, params = {}) => new Promise((res) => {
      const mid = ++id;
      pending.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method, params }));
    });

    const media = [];
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (!m.method || m.method !== 'Network.requestWillBeSent') return;
      const u = (m.params && m.params.request && m.params.request.url) || '';
      if (/media-video|\/video\/tos\//i.test(u) && /\.(mp4|m4s)|media-video/i.test(u)) {
        if (!media.some((x) => x.url === u)) media.push({ type: 'video', url: u });
      } else if (/media-audio/i.test(u)) {
        if (!media.some((x) => x.url === u)) media.push({ type: 'audio', url: u });
      }
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');

    // 等播放器把两条流的地址都发出来（最多 30 秒）
    let title = '';
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      const r = await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
      const t = r && r.result && r.result.result && r.result.result.value;
      if (t && t.length > 4) title = t;
      const hasV = media.some((x) => x.type === 'video');
      const hasA = media.some((x) => x.type === 'audio');
      if (hasV && (hasA || i >= 12)) break;   // 有些视频音轨是内嵌的
    }
    if (title) say('[标题] ' + title);
    const v = media.find((x) => x.type === 'video');
    const a = media.find((x) => x.type === 'audio');
    if (!v) throw new Error('没抓到视频流（页面可能要求验证码，或该作品已删除/私密）');
    say(`[轨道] video=${v ? '有' : '无'} audio=${a ? '有' : '无'}`);

    // 探针模式：URL 已拿到就到此为止，不下载、不建目录
    if (PROBE) {
      say('[探针] video=' + v.url);
      if (a) say('[探针] audio=' + a.url);
      const chk = await probeCdn(v.url);
      say(`[探针] cdn=${chk.status} type=${chk.type || '?'} size=${chk.total || '?'}`);
      if (a) {
        const chkA = await probeCdn(a.url);
        say(`[探针] cdn-audio=${chkA.status}`);
        chk.ok = chk.ok && chkA.ok;
      }
      say(`[探针完成] video=${v ? 1 : 0} audio=${a ? 1 : 0} cdn=${chk.ok ? 'ok' : 'bad'}`);
      cleanup();
      process.exit(chk.ok ? 0 : 2);
    }

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const tmpV = path.join(OUT_DIR, '.v.part');
    const tmpA = path.join(OUT_DIR, '.a.part');

    say('[状态] 下载视频轨');
    await download(v.url, tmpV, (got, total) => {
      if (total) say('[进度] ' + Math.min(75, Math.round((got / total) * 75)));
    });
    let audioOk = false;
    if (a) {
      say('[状态] 下载音频轨');
      await download(a.url, tmpA, (got, total) => {
        if (total) say('[进度] ' + (75 + Math.min(15, Math.round((got / total) * 15))));
      });
      audioOk = true;
    }

    say('[状态] 合成中');
    say('[进度] 95');
    const outFile = path.join(OUT_DIR, 'douyin-' + Date.now() + '.mp4');
    await mergeTo(tmpV, audioOk ? tmpA : null, outFile);
    try { fs.unlinkSync(tmpV); } catch (e) {}
    try { fs.unlinkSync(tmpA); } catch (e) {}
    say('[进度] 100');
    say('[完成] ' + outFile + '|' + (title || ''));
    cleanup();
    process.exit(0);
  } catch (e) {
    cleanup();
    fail(e.message || String(e));
  }
})();
