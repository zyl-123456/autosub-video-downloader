/**
 * yt-dlp 本地下载服务
 * 作用：在网页和本机 yt-dlp.exe 之间搭桥
 *  - 接收前端 POST 的链接列表
 *  - 为每条链接启动一个 yt-dlp 进程（走 7897 代理 + 同目录 ffmpeg 合并）
 *  - 解析 yt-dlp 的进度输出（百分比 / 速度 / ETA），通过 SSE 实时推回前端
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const BASE = __dirname;

// ---------------------------------------------------------------------------
// 配置：优先读项目目录 config.json，没有就用默认值。
// 每个字段都真正生效（早先 port/proxy/downloadDir/python/whisperModel/language
// 只是写在示例里、代码里全硬编码，等于文档骗人 —— 现已全部接线）。
// ---------------------------------------------------------------------------
const CFG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8')); }
  catch (e) { return {}; }
})();
const hasCfg = (k) => Object.prototype.hasOwnProperty.call(CFG, k);

// 端口：config.port，缺省 8731
const PORT = (() => {
  const n = Number(CFG.port);
  return Number.isFinite(n) && n > 0 && n < 65536 ? n : 8731;
})();
// 代理：显式写了 proxy 就以它为准（留空字符串 = 不走代理）；完全没写这个键时
// 沿用历史默认 7897，保证老用户不配 config.json 也能下 YouTube。
const PROXY = hasCfg('proxy') ? String(CFG.proxy || '').trim() : 'http://127.0.0.1:7897';
// 保存目录：config.downloadDir（绝对路径，或相对项目目录）；留空 = 项目目录/downloaded videos
const OUT_DIR = CFG.downloadDir && String(CFG.downloadDir).trim()
  ? path.resolve(BASE, String(CFG.downloadDir).trim())
  : path.join(BASE, 'downloaded videos');               // 媒体库：视频统一存这里
const THUMB_DIR = path.join(OUT_DIR, '.thumbs');        // 封面缩略图缓存
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(THUMB_DIR, { recursive: true });

const YTDL = path.join(BASE, 'yt-dlp.exe');
// ffmpeg：只有项目内 ffmpeg/bin 真的存在才把它传给 yt-dlp，
// 否则留空走 PATH（早先无条件传不存在的目录，yt-dlp 每次都要告警）
const FFMPEG_DIR = path.join(BASE, 'ffmpeg', 'bin');
const FFMPEG = fs.existsSync(FFMPEG_DIR) ? FFMPEG_DIR : '';
// ffmpeg 可执行文件：项目内 ffmpeg/bin 优先，否则传裸名交给 PATH 解析
const FFMPEG_BIN = FFMPEG
  ? path.join(FFMPEG, 'ffmpeg.exe')
  : (process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');

// yt-dlp 自愈：pip 会在同目录留下 ~108KB 的"启动器桩"exe，
// 它运行时才去找 Python 里的 yt_dlp 模块，找不到就抛
//   ModuleNotFoundError: No module named 'yt_dlp'
// 官方独立版约 17MB+，开箱即用。这里做体检 + 自动下载替换。
const FIX_SCRIPT = path.join(BASE, 'fix-ytdlp.js');
const YTDL_MIN_SIZE = 1024 * 1024;   // 小于 1MB 一律判定为启动器桩
const ytdlpHealth = { ok: true, checking: false, message: '' };

// 下载完成后是否"自动"离线转写。默认关闭——whisper large-v3 很吃 CPU/GPU，
// 会让电脑卡顿；需要字幕时建议在前端点"🎙 生成字幕"手动触发，或在 config.json
// 里设 "autoTranscribe": true 开启自动转写（仍会跳过已有中文字幕的视频）
const AUTO_TRANSCRIBE = CFG.autoTranscribe === true;

// 简易任务表：id -> {url, proc, status, percent, ...}
const tasks = new Map();
let taskSeq = 0;

// 持久化任务日志：服务重启也能找回已完成任务的 filename，
// 避免点"打开/文件夹"报"task not done or no file"
const taskLogPath = path.join(BASE, '.task-log.json');
let persistedTasks = (() => {
  try {
    const arr = JSON.parse(fs.readFileSync(taskLogPath, 'utf8'));
    return new Map(arr.map(t => [t.id, t]));
  } catch (e) { return new Map(); }
})();

// 任务编号必须接着历史最大值往下走：原先每次重启都从 1 开始，
// 新任务的 id 会覆盖掉持久化里同号的老任务（历史记录被悄悄吃掉）。
taskSeq = [...persistedTasks.keys()]
  .map(Number)
  .filter(n => Number.isFinite(n) && n > 0)
  .reduce((m, n) => Math.max(m, n), 0);

function saveTaskState(task) {
  persistedTasks.set(task.id, {
    id: task.id, url: task.url,
    filename: task.filename || '',
    status: task.status,
    savedAt: new Date().toISOString()
  });
  // 只保留最近 100 条，防止日志无限膨胀
  const arr = [...persistedTasks.values()].slice(-100);
  try { fs.writeFileSync(taskLogPath, JSON.stringify(arr, null, 2)); } catch (e) {}
  pruneTasks();
}

// 内存任务表瘦身：进程内 tasks 只增不减，批量下载久了会一直涨。
// 超过 300 条时丢弃最早"已结束"的任务（持久化里还留着，/open 有 URL 兜底，不影响找回文件）。
function pruneTasks() {
  if (tasks.size <= 300) return;
  const finished = [...tasks.values()]
    .filter(t => !t.proc && (t.status === 'done' || t.status === 'error' || t.status === 'canceled'))
    .sort((a, b) => a.id - b.id);
  while (tasks.size > 300 && finished.length) tasks.delete(finished.shift().id);
}

function sendSSE(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

// 解析 yt-dlp 进度行，例如：
// [download]  45.2% of   12.34MiB at  500KiB/s ETA 00:05
function parseProgress(line) {
  const m = line.match(/\[download\]\s+([\d.]+)%\s+of\s+([^\s]+)\s+at\s+([^\s]+)\s+ETA\s+([\d:]+)/);
  if (m) {
    return { percent: parseFloat(m[1]), size: m[2], speed: m[3], eta: m[4] };
  }
  // 部分格式没有 ETA 或速度
  const m2 = line.match(/\[download\]\s+([\d.]+)%\s+of\s+([^\s]+)/);
  if (m2) {
    return { percent: parseFloat(m2[1]), size: m2[2], speed: '', eta: '' };
  }
  return null;
}

// Cookie 池：目录里任何名字的 cookies*.txt 都会被自动合并成运行时库，
// yt-dlp 按域名自动匹配（Netscape 格式每行带域名字段，多域名互不干扰）。
// 新站点 = 浏览器导出 cookie 文件丢进本目录，零配置零改代码。
const COOKIE_GLOB_RE = /^cookies.*\.txt$/i;
function buildCookiePool() {
  let names = [];
  try { names = fs.readdirSync(BASE); } catch (e) {}
  const files = names.filter(n => COOKIE_GLOB_RE.test(n) && n !== '.task-log.json');
  if (!files.length) return null;
  // 合并所有 cookie 文件为一个临时库（跳过注释与表头，保留每个文件的域名字段）
  const merged = [];
  for (const name of files) {
    try {
      const lines = fs.readFileSync(path.join(BASE, name), 'utf8')
        .split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#'));
      merged.push(...lines);
    } catch (e) { /* 单个文件读失败跳过 */ }
  }
  if (!merged.length) return null;
  const pool = path.join(BASE, '.cookie-pool.txt');
  try {
    fs.writeFileSync(pool, '# Netscape HTTP Cookie File (merged pool)\n' + merged.join('\n') + '\n');
    return pool;
  } catch (e) { return null; }
}

// ---------- yt-dlp 体检与自愈 ----------
function refreshYtdlpHealth() {
  let size = 0;
  try { size = fs.statSync(YTDL).size; } catch (e) { size = 0; }
  ytdlpHealth.ok = size >= YTDL_MIN_SIZE;
  ytdlpHealth.message = ytdlpHealth.ok ? '' : (size === 0
    ? '未找到 yt-dlp.exe，正在自动下载官方独立版（约 17MB）…'
    : `yt-dlp.exe 是 pip 启动器桩（仅 ${size} 字节，无法独立运行），正在自动下载官方独立版（约 17MB）…`);
  return ytdlpHealth.ok;
}

function repairYtdlp() {
  if (ytdlpHealth.checking || !fs.existsSync(FIX_SCRIPT)) return;
  ytdlpHealth.checking = true;
  console.log('[yt-dlp] ' + ytdlpHealth.message);
  const p = spawn(process.execPath, [FIX_SCRIPT], {
    cwd: BASE, windowsHide: true, stdio: 'ignore', detached: true
  });
  p.on('error', () => { ytdlpHealth.checking = false; });
  p.on('exit', () => {
    ytdlpHealth.checking = false;
    if (refreshYtdlpHealth()) console.log('[yt-dlp] 自愈完成，可以正常下载了。');
    else console.warn('[yt-dlp] 自动修复未完成，请检查网络/代理（默认 127.0.0.1:7897）。');
  });
  p.unref();
}

function ensureYtdlp() {
  if (refreshYtdlpHealth()) return true;
  repairYtdlp();
  return false;
}

// ---------------------------------------------------------------------------
// yt-dlp 输出解码
// 痛点：yt-dlp 在 Windows 上即便设了 PYTHONUTF8=1，偶发仍按系统编码(GBK)输出；
//       直接 buf.toString('utf8') 会把 GBK 字节当 UTF-8 解，中文变 Ϊʲô 之类乱码。
//       另外 data 事件可能把一个多字节字符切到两个 chunk，逐 chunk 解码会丢字符。
// 方案：缓存原始字节，按 \r/\n 切出完整行（这两个是 ASCII，不会落在多字节字符中间），
//       每行先按 UTF-8 解；若没解出中文、但字节里有高位字节，就按 GBK 重解——
//       GBK 解出中文说明原是 GBK 编码，用它替换。（不靠脆弱的乱码字符范围正则）
// ---------------------------------------------------------------------------
const _utf8Dec = new TextDecoder('utf-8', { fatal: false });
const _gbkDec = new TextDecoder('gbk', { fatal: false });
function decodeYtdlpLine(bytes) {
  const u = _utf8Dec.decode(bytes);
  // 情形 A：原字节不是合法 UTF-8（解码产生了 U+FFFD 替换符 �）→ 几乎必是
  // Windows 默认代码页 GBK（936）的输出。直接按 GBK 重解，解出中文即采用。
  // 这是第二轮乱码的根因：GBK 字节若恰好构成"非法 UTF-8 序列"，TextDecoder 会
  // 吐出 �（U+FFFD），而不是第一轮那种"合法 UTF-8 但错字"的 Ϊʲô 型乱码，
  // 之前用 0080-04FF 范围正则根本匹配不到 U+FFFD（65533），所以漏判。
  if (u.includes('\uFFFD')) {
    try { const g = _gbkDec.decode(bytes); if (/[\u4e00-\u9fff]/.test(g)) return g; } catch (e) {}
    return u;
  }
  if (/[\u4e00-\u9fff]/.test(u)) return u;            // UTF-8 已解出中文，正常
  // 情形 B：UTF-8 没解出中文，却出现 3+ 个连续非 ASCII 字符（0080-04FF）→ 典型的
  // "GBK 中文被当 UTF-8 误读"特征（如 为什么→Ϊʲô）。合法重音词（café）只有零星
  // 单个高位字符，凑不出连续 3 个，不会误触发。此时按 GBK 重解，解出中文即采用。
  if (/[\u0080-\u04ff]{3,}/.test(u)) {
    try { const g = _gbkDec.decode(bytes); if (/[\u4e00-\u9fff]/.test(g)) return g; } catch (e) {}
  }
  return u;
}

function startDownload(task) {
  // 抖音单独走 f2：yt-dlp 的 Douyin 提取器发的是无签名请求，被抖音 Argus 风控
  // 拦成 403 后抛一句硬编码的 "Fresh cookies needed"（与 cookie 无关，见 commit 902fc47）。
  if (isDouyinUrl(task.url)) return startDouyinDownload(task);

  // 体检：yt-dlp 缺失或只是启动器桩时先自愈，别把晦涩的 Python 报错甩给用户
  if (!refreshYtdlpHealth()) {
    task.status = 'error';
    task.percent = 0;
    task.lastError = ytdlpHealth.message + ' 稍等约半分钟后重试本条链接即可。';
    saveTaskState(task);
    repairYtdlp();
    return;
  }

  const args = [
    '-P', OUT_DIR,
    '-o', '%(title)s/%(title)s [%(id)s].%(ext)s',   // 每条视频自动建同名文件夹，视频+字幕都存里面
    '--newline',
    '--no-playlist',          // 单条链接默认不下整个列表，避免误下整集
    '--js-runtimes', 'node',  // YouTube 签名挑战需要 JS 运行时（node.exe 已放本目录）
    // 字幕：优先真人上传的简体中文字幕；ai-zh 是 B 站的 AI 字幕语言代码
    '--write-subs',
    '--write-auto-subs',
    '--sub-langs', 'zh-Hans,zh-CN,zh-Hans-zh,ai-zh',
    '--convert-subs', 'srt',
    '--embed-subs',
  ];
  // 代理与 ffmpeg 位置都是"有才传"，避免把空值/不存在的路径塞给 yt-dlp
  if (PROXY) args.unshift('--proxy', PROXY);
  if (FFMPEG) args.unshift('--ffmpeg-location', FFMPEG);

  // Cookie 池：目录里所有 cookies*.txt 自动合并，按域名生效；
  // 池为空时才尝试读浏览器（config.cookiesFromBrowser 可显式指定 chrome/edge/...）
  const cookiePool = buildCookiePool();
  if (cookiePool) {
    args.push('--cookies', cookiePool);
  } else if (CFG.cookiesFromBrowser && String(CFG.cookiesFromBrowser).trim()) {
    args.push('--cookies-from-browser', String(CFG.cookiesFromBrowser).trim());
  } else {
    const chromeCookies = 'C:\\Users\\joe\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies';
    const edgeCookies   = 'C:\\Users\\joe\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Cookies';
    if (fs.existsSync(chromeCookies)) {
      args.push('--cookies-from-browser', 'chrome');
    } else if (fs.existsSync(edgeCookies)) {
      args.push('--cookies-from-browser', 'edge');
    }
  }

  // 抖音网页版地址先规范化成 /video/<aweme_id>，否则 yt-dlp 报 Unsupported URL
  args.push(normalizeDouyinUrl(task.url));

  task.status = 'downloading';
  task.percent = 0;
  task.log = [];

  // PYTHONUTF8=1 强制 yt-dlp(Python) 用 UTF-8 输出，避免 Windows 管道下中文标题变 GBK 乱码
  const env = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
  const proc = spawn(YTDL, args, { cwd: BASE, windowsHide: true, env });
  task.proc = proc;

  // 处理一行 yt-dlp 输出：解析进度 / 文件名 / 合并 / 错误
  function handleLine(line) {
    const p = parseProgress(line);
    if (p) {
      task.percent = p.percent;
      task.size = p.size;
      task.speed = p.speed;
      task.eta = p.eta;
      broadcast(task);
    } else if (line.includes('[download] Destination:')) {
      task.filename = line.split('Destination:')[1].trim();
      saveTaskState(task);
      broadcast(task);
    } else if (line.includes('[Merger]') || line.includes('Merging')) {
      // [Merger] Merging formats into "最终文件.mp4" —— 用合并后的成品文件名替换下载中的临时名
      const m = line.match(/Merging formats into "(.+?)"/);
      if (m) task.filename = m[1];
      task.merging = true;
      saveTaskState(task);
      broadcast(task);
    } else if (line.toLowerCase().includes('error') || line.includes('ERROR')) {
      task.lastError = line.trim();
      saveTaskState(task);
      broadcast(task);
    }
  }

  // 缓存原始字节、按 \r/\n 切完整行再解码，避免 chunk 把多字节字符切开 + 兼容 GBK 输出
  let rawBuf = Buffer.alloc(0);
  const onData = (buf) => {
    rawBuf = Buffer.concat([rawBuf, buf]);
    let start = 0;
    const lines = [];
    for (let i = 0; i < rawBuf.length; i++) {
      const b = rawBuf[i];
      if (b === 0x0A || b === 0x0D) {
        if (i > start) lines.push(rawBuf.slice(start, i));
        start = i + 1;
        if (b === 0x0D && rawBuf[i + 1] === 0x0A) { i++; start = i + 1; }
      }
    }
    rawBuf = rawBuf.slice(start);   // 保留最后一段未结束的片段
    for (const lb of lines) {
      const line = decodeYtdlpLine(lb);
      if (!line) continue;
      task.log.push(line);
      if (task.log.length > 200) task.log.shift();
      handleLine(line);
    }
  };

  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);

  proc.on('close', (code) => {
    // 收尾：冲刷残留字节
    if (rawBuf.length) {
      const line = decodeYtdlpLine(rawBuf);
      rawBuf = Buffer.alloc(0);
      if (line) { task.log.push(line); handleLine(line); }
    }
    task.proc = null;
    if (code === 0) {
      task.status = 'done';
      task.percent = 100;
      // 安全网：如果 [Merger]/[Destination] 行因输出缓冲没被捕获到，
      // 就拿输出目录下最近改动的视频文件顶上，免得点打开按钮报"无文件"
      if (!task.filename) {
        task.filename = findLatestVideo();
      }
      // 用 URL 里的视频 ID 在目录里精确定位本次下载的视频（不依赖 task.filename，
      // 因为重下载已有视频时 filename 可能落到 .vtt 字幕文件上）
      const vp = resolveVideoByTask(task);
      // 预算 hasSub，让前端 UI 准确（有中文字幕就不再显示"生成字幕"按钮）
      task.hasSub = vp ? hasChineseSubForFile(vp) : false;
      saveTaskState(task);
      broadcast(task);
      // 自动字幕：仅在开启 AUTO_TRANSCRIBE 且确实没有中文字幕时才触发离线转写
      // （默认关闭：whisper large-v3 很吃资源会卡电脑；需要时手动点"🎙 生成字幕"即可）
      if (vp && AUTO_TRANSCRIBE && !task.hasSub && !task.startedAutoSub) {
        task.startedAutoSub = true;
        const subTask = {
          id: ++taskSeq, url: task.url, filename: vp,
          status: 'queued', percent: 0, log: []
        };
        tasks.set(subTask.id, subTask);
        saveTaskState(subTask);
        broadcast(subTask);
        startTranscribe(subTask);
      }
    } else {
      task.status = 'error';
      if (!task.lastError) task.lastError = `进程退出码 ${code}`;
      saveTaskState(task);
      broadcast(task);
    }
  });
}

// ---------------------------------------------------------------------------
// 抖音下载（f2）
// 背景：yt-dlp 2026.12 的 Douyin 提取器请求 aweme/detail 时不做签名，被平台
// Argus 风控返回 403，然后抛 "Fresh cookies (not necessarily logged in) are
// needed" —— 这句是硬编码兜底文案，喂真实 cookie 也一样（已实测 + 多源印证）。
// 因此抖音改走 f2（第三方库，自己算 a_bogus 签名），但抖音同时校验浏览器
// 指纹（Uifid），所以仍需一份"新鲜"的登录态 cookie。
//
// Cookie 从项目的 cookies 池自动取（任何 cookies*.txt 里 douyin.com 的行），
// 也可在 config.json 用 f2Cookie 直接给整串；f2 可执行文件路径用 f2 字段覆盖。
// ---------------------------------------------------------------------------
const F2_EXE = (() => {
  const cfg = CFG.f2 ? String(CFG.f2).trim() : '';
  if (cfg) return cfg;
  // 默认装在项目内 .f2-venv（跟项目一起管理；.gitignore 白名单天然排除）；
  // 其次兼容早先装在 E 盘的位置；最后才交给 PATH。
  const local = path.join(BASE, '.f2-venv', 'Scripts', 'f2.exe');
  if (fs.existsSync(local)) return local;
  const eDrive = 'E:\\F2\\venv\\Scripts\\f2.exe';
  return fs.existsSync(eDrive) ? eDrive : 'f2';
})();
const DOUYIN_COOKIE_HINT =
  '抖音需要一份新鲜的浏览器 Cookie（平台会校验浏览器指纹，程序自己读不到 Chrome 158+ 的加密库）：' +
  '用扩展「Get cookies.txt LOCALLY」在已打开的抖音页面导出，保存为 cookies-douyin.txt 放进项目目录，再重试即可。';

function isDouyinUrl(u) {
  try { return /(^|\.)douyin\.com$/i.test(new URL(String(u)).hostname); } catch (e) { return false; }
}

// 从 cookies*.txt 池里挑出属于该域名的 cookie，拼成 f2 -k 需要的 "k=v; k2=v2"
function cookieStringFor(host) {
  const seen = new Map();
  let names = [];
  try { names = fs.readdirSync(BASE).filter(n => /^cookies.*\.txt$/i.test(n)); } catch (e) {}
  for (const n of names) {
    let lines = [];
    try { lines = fs.readFileSync(path.join(BASE, n), 'utf8').split(/\r?\n/); } catch (e) { continue; }
    for (const line of lines) {
      if (!line || line.startsWith('#')) continue;
      const p = line.split('\t');
      if (p.length < 7) continue;
      const dom = String(p[0]).replace(/^\./, '').toLowerCase();
      if (host !== dom && !host.endsWith('.' + dom)) continue;
      if (p[5] && p[6]) seen.set(p[5], p[6]);
    }
  }
  return [...seen.entries()].map(([k, v]) => k + '=' + v).join('; ');
}

// 把 f2 的输出按行切好再解码（和 yt-dlp 一样处理 GBK / 半个多字节字符）
function pipeLines(proc, onLine) {
  let rawBuf = Buffer.alloc(0);
  const onData = (buf) => {
    rawBuf = Buffer.concat([rawBuf, buf]);
    let start = 0;
    const lines = [];
    for (let i = 0; i < rawBuf.length; i++) {
      const b = rawBuf[i];
      if (b === 0x0A || b === 0x0D) {
        if (i > start) lines.push(rawBuf.slice(start, i));
        start = i + 1;
        if (b === 0x0D && rawBuf[i + 1] === 0x0A) { i++; start = i + 1; }
      }
    }
    rawBuf = rawBuf.slice(start);
    for (const lb of lines) { const l = decodeYtdlpLine(lb); if (l) onLine(l); }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('close', () => {
    if (!rawBuf.length) return;
    const l = decodeYtdlpLine(rawBuf);
    rawBuf = Buffer.alloc(0);
    if (l) onLine(l);
  });
}

// 文件名净化：Windows 非法字符、控制字符、结尾的点与空格、超长截断
function safeName(s, max = 80) {
  let out = String(s || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/[\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  if (out.length > max) out = out.slice(0, max).trim();
  return out || 'douyin';
}

// 在目录里找最新的视频文件（f2 保存下来的成品）
function newestVideoIn(dir) {
  const exts = ['.mp4', '.webm', '.mkv', '.mov', '.m4v'];
  let best = null;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!exts.some(x => e.name.toLowerCase().endsWith(x))) continue;
      try {
        const st = fs.statSync(p);
        if (!best || st.mtimeMs > best.mtimeMs) best = { file: p, mtimeMs: st.mtimeMs };
      } catch (e) {}
    }
  };
  walk(dir);
  return best ? best.file : null;
}

// 把 f2 的输出文件映射成项目规范路径：<标题>/<标题> [aweme_id].ext
// f2 的命名模板是 昵称_作品ID_文案，这里从中拆出「文案」当标题（没有文案就用昵称）。
// 单独成函数是为了能被回归测试覆盖（文件名拆分是最容易出错的一环）。
function douyinDestPath(srcFile, awemeId, outDir) {
  const base = path.basename(String(srcFile)).replace(/\.[^.]+$/, '');
  const ext = path.extname(String(srcFile));
  // ID 优先从"整个路径"里找：万一 f2 把文案里的 / 变成了子目录，
  // 文件名部分就不含 ID 了，只认 basename 会丢掉 ID。
  const id = (String(srcFile).match(/(\d{15,})/) || [])[1] || String(awemeId || '');
  let title = base;
  if (id && base.includes(id)) {
    const parts = base.split('_');
    const i = parts.findIndex(x => x.includes(id));
    const after = i >= 0 ? parts.slice(i + 1).join('_') : '';
    const before = i > 0 ? parts.slice(0, i).join('_') : '';
    title = after || before || id;
  } else if (id && !base) {
    title = id;
  }
  title = safeName(title);
  const destDir = path.join(outDir, title);
  return { id, title, destDir, destFile: path.join(destDir, `${title} [${id || 'unknown'}]${ext}`) };
}

function startDouyinDownload(task) {
  task.status = 'downloading';
  task.percent = 0;
  task.log = [];
  task.kind = 'douyin';

  const awemeId = extractVideoId(task.url);
  const cookie = (CFG.f2Cookie && String(CFG.f2Cookie).trim()) || cookieStringFor('douyin.com');
  if (!cookie) {
    task.status = 'error';
    task.lastError = DOUYIN_COOKIE_HINT;
    saveTaskState(task); broadcast(task);
    return;
  }

  const tmpDir = path.join(OUT_DIR, '.f2tmp-' + task.id);
  try { fs.mkdirSync(tmpDir, { recursive: true }); } catch (e) {}

  // -M one：单个作品；-n：命名模板（昵称_作品ID_文案，服务端再按项目规范重命名）
  const args = [
    'dy', '-M', 'one',
    '-u', normalizeDouyinUrl(task.url),
    '-p', tmpDir,
    '-n', '{nickname}_{aweme_id}_{desc}',
    '-k', cookie,
  ];

  const env = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
  let proc;
  try {
    proc = spawn(F2_EXE, args, { cwd: BASE, windowsHide: true, env });
  } catch (e) {
    task.status = 'error'; task.lastError = '启动 f2 失败：' + e.message;
    saveTaskState(task); broadcast(task);
    return;
  }
  task.proc = proc;

  // f2 不输出可解析的总进度，至少把"已落盘多少 MB"反映到界面上，别让进度条干等
  const poll = setInterval(() => {
    const f = newestVideoIn(tmpDir);
    if (!f) return;
    try {
      task.size = (fs.statSync(f).size / 1048576).toFixed(1) + ' MiB';
      broadcast(task);
    } catch (e) {}
  }, 2000);
  const stopPoll = () => { clearInterval(poll); };

  proc.on('error', (e) => {
    stopPoll();
    task.status = 'error';
    task.lastError = `f2 启动失败（${F2_EXE}）：${e.message}`;
    saveTaskState(task); broadcast(task);
  });

  pipeLines(proc, (line) => {
    task.log.push(line);
    if (task.log.length > 200) task.log.shift();
    const pm = line.match(/(\d{1,3})%/);          // f2 若输出百分比就用它
    if (pm) { task.percent = Math.min(99, parseInt(pm[1], 10)); broadcast(task); }
    if (/403|Forbidden/i.test(line)) task.lastError = DOUYIN_COOKIE_HINT;
    else if (/\bERROR\b/.test(line) && !task.lastError) task.lastError = line.replace(/^\s*ERROR\s*/, '').trim();
  });

  proc.on('close', (code) => {
    stopPoll();
    task.proc = null;
    if (code === 0) {
      const src = newestVideoIn(tmpDir);
      if (!src) {
        task.status = 'error';
        task.lastError = task.lastError || 'f2 未产出视频文件（可能链接失效或需要更新 yt-dlp/f2）';
        saveTaskState(task); broadcast(task);
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
        return;
      }
      // 按项目规范落盘：<标题>/<标题> [aweme_id].ext
      const dest = douyinDestPath(src, awemeId, OUT_DIR);
      const destDir = dest.destDir;
      const destFile = dest.destFile;
      try {
        fs.mkdirSync(destDir, { recursive: true });
        fs.renameSync(src, destFile);
      } catch (e) {
        task.status = 'error';
        task.lastError = '保存文件失败：' + e.message;
        saveTaskState(task); broadcast(task);
        return;
      }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}

      task.status = 'done';
      task.percent = 100;
      task.filename = destFile;
      task.hasSub = hasChineseSubForFile(destFile);
      saveTaskState(task); broadcast(task);

      if (AUTO_TRANSCRIBE && !task.hasSub) {
        const subTask = { id: ++taskSeq, url: task.url, filename: destFile, status: 'queued', percent: 0, log: [] };
        tasks.set(subTask.id, subTask);
        saveTaskState(subTask); broadcast(subTask);
        startTranscribe(subTask);
      }
    } else {
      task.status = 'error';
      if (!task.lastError) task.lastError = `f2 退出码 ${code}。` + DOUYIN_COOKIE_HINT;
      saveTaskState(task); broadcast(task);
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
    }
  });
}

// ---------------------------------------------------------------------------
// 离线语音转文字（复用 listen 项目的 conda 环境 + large-v3 模型）
// 把视频/音频的语音转成简体中文字幕(SRT)，落进同名文件夹
// ---------------------------------------------------------------------------
// Python 解释器：config.python 优先；未配置时退回本机 listen 环境（历史默认），
// 再不行交给 PATH 里的 python。写了路径但文件不存在时告警并降级，不会静默失败。
const CONDA_LISTEN_PY = 'C:\\Users\\joe\\.conda\\envs\\listen\\python.exe';
const PYTHON = (() => {
  const cfg = CFG.python ? String(CFG.python).trim() : '';
  if (cfg) {
    if (!/[\\/]/.test(cfg) || fs.existsSync(cfg)) return cfg;   // 纯命令名（python/python3）交给 PATH
    console.warn('[转写] config.json 的 python 路径不存在：' + cfg + '，自动降级');
  }
  if (fs.existsSync(CONDA_LISTEN_PY)) return CONDA_LISTEN_PY;
  return process.platform === 'win32' ? 'python' : 'python3';
})();
// 转写子进程环境：把 whisperModel / language 真正传给 transcribe_video.py
// （脚本读的就是 ASD_WHISPER_MODEL / ASD_LANGUAGE，早先没人注入，配置形同虚设）
function pythonEnv() {
  const env = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
  if (CFG.whisperModel && String(CFG.whisperModel).trim()) {
    env.ASD_WHISPER_MODEL = path.resolve(BASE, String(CFG.whisperModel).trim());
  }
  if (CFG.language && String(CFG.language).trim()) {
    env.ASD_LANGUAGE = String(CFG.language).trim();
  }
  return env;
}
const TRANSCRIBE_SCRIPT = path.join(BASE, 'transcribe_video.py');

// ---------------------------------------------------------------------------
// 从 URL 里抽"站点视频 ID"，用来在下载目录里按 [ID] 精确认领文件。
// 早先写法是 url.match(/([A-Za-z0-9_-]{11})/) —— 只对 YouTube 的 11 位 ID 成立：
// B 站 BV 号是 12 位（BV1jm8s6GEQE），会被截成 BV1jm8s6GE，永远匹配不上磁盘上的
// [BV1jm8s6GEQE]，于是静默退化为"看 task.filename"，重下载时可能指到 .srt 上去。
// ---------------------------------------------------------------------------
function extractVideoId(rawUrl) {
  const s = String(rawUrl || '');
  try {
    const u = new URL(s);
    const v = u.searchParams.get('v');                       // YouTube: ?v=ID
    if (v && /^[A-Za-z0-9_-]{6,}$/.test(v)) return v;
    // 抖音/TikTok 网页版：从主页点开视频是个弹窗，页面地址不跳转，真实视频 ID 在 modal_id 里
    const mid = u.searchParams.get('modal_id');
    if (mid && /^\d{15,}$/.test(mid)) return mid;
    let m = u.pathname.match(/\/video\/(BV[0-9A-Za-z]{10})/i); // B 站: /video/BVxxxxxxxxxx
    if (m) return m[1];
    m = u.pathname.match(/\/(?:shorts|embed|live|v|reel|video)\/([A-Za-z0-9_-]{6,})/);
    if (m) return m[1];
    const seg = u.pathname.split('/').filter(Boolean).pop() || ''; // 兜底：末段路径
    if (/^[A-Za-z0-9_-]{6,}$/.test(seg)) return seg;
  } catch (e) { /* 不是标准 URL，走下面 */ }
  const m = s.match(/(BV[0-9A-Za-z]{10})/);                  // 裸 BV 号等
  return m ? m[1] : '';
}

// 抖音网页地址规范化：/user/<sec_uid>?modal_id=<aweme_id> 这种形态
// yt-dlp 的 Douyin extractor 不认（报 Unsupported URL），只认 /video/<aweme_id>。
// 从浏览器扩展一键发送当前页时，拿到的恰恰是前者，所以下载前统一改写。
function normalizeDouyinUrl(raw) {
  const s = String(raw || '');
  try {
    const u = new URL(s);
    if (!/(^|\.)douyin\.com$/i.test(u.hostname)) return s;
    const mid = u.searchParams.get('modal_id');
    if (mid && /^\d{15,}$/.test(mid)) return 'https://www.douyin.com/video/' + mid;
    return s;
  } catch (e) { return s; }
}

// 根据已完成任务的 filename 找到对应的视频文件绝对路径
function resolveVideoFile(task) {
  if (!task || !task.filename) return null;
  const p = path.resolve(BASE, task.filename);
  if (fs.existsSync(p) && /\.(webm|mp4|mkv|flv|mov|m4v|avi)$/i.test(p)) return p;
  return null;
}

// 从任务找视频文件：优先按 URL 里的视频 ID 在目录里精确查找本次下载的视频
// （不依赖 task.filename，因为下载完成时安全网可能误指其他视频）；filename 仅作后备
function resolveVideoByTask(task) {
  const id = task && task.url ? extractVideoId(task.url) : '';
  if (id) {
    const tag = '[' + id + ']';
    const exts = ['.webm', '.mp4', '.mkv', '.flv', '.mov', '.m4v', '.avi'];
    let found = null;
    const walk = (dir) => {
      if (found) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (e) { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        try {
          if (e.isDirectory()) { walk(p); continue; }
          if (!exts.some(x => e.name.toLowerCase().endsWith(x))) continue;
          if (e.name.includes(tag)) { found = p; return; }
        } catch (e) { /* ignore */ }
      }
    };
    walk(OUT_DIR);
    if (found) return found;
  }
  return resolveVideoFile(task);
}

function startTranscribe(task) {
  // 定位视频：/transcribe 已算出绝对路径时直接用；否则按视频 ID 精确定位，
  // 最后才退回 task.filename（避免 filename 落到 .srt 上导致"找不到视频"）
  const videoPath = (task.videoPath && fs.existsSync(task.videoPath))
    ? task.videoPath
    : (resolveVideoByTask(task) || resolveVideoFile(task));
  if (!videoPath) {
    task.status = 'error';
    task.lastError = '找不到对应的视频文件，无法生成字幕';
    saveTaskState(task);
    broadcast(task);
    return;
  }
  const existingSub = findChineseSubForFile(videoPath);
  if (existingSub) {
    // 已有中文字幕（YouTube 自带 zh-Hans-zh 等），无需再转写
    task.status = 'done';
    task.percent = 100;
    task.filename = videoPath;
    task.subtitle = existingSub;
    saveTaskState(task);
    broadcast(task);
    return;
  }

  task.status = 'transcribing';
  task.percent = 0;
  task.kind = 'transcribe';     // 标记任务类型，前端据此显示不同文案
  task.log = [];

  const env = pythonEnv();
  let proc;
  try {
    proc = spawn(PYTHON, [TRANSCRIBE_SCRIPT, videoPath], {
      cwd: BASE, windowsHide: true, env
    });
  } catch (e) {
    task.status = 'error';
    task.lastError = '启动转写进程失败（解释器：' + PYTHON + '）：' + e.message;
    saveTaskState(task);
    broadcast(task);
    return;
  }
  // spawn 异步错误（如解释器路径不存在）兜底，避免单个任务拖垮整个服务
  proc.on('error', (e) => {
    task.status = 'error';
    task.lastError = '转写进程错误：' + e.message;
    saveTaskState(task);
    broadcast(task);
  });
  task.proc = proc;

  // 转写脚本输出同样按行缓冲 + decodeYtdlpLine 解码（和下载任务一致），
  // 避免 GBK 输出或 chunk 切开多字节字符导致的中文字幕路径乱码
  const handleTranscribeLine = (line) => {
    task.log.push(line);
    if (task.log.length > 200) task.log.shift();
    const pm = line.match(/\[进度\]\s*(\d+)%/);
    if (pm) {
      task.percent = parseInt(pm[1], 10);
      broadcast(task);
    } else if (line.includes('[完成]')) {
      const cm = line.match(/->\s*(.+)$/);
      if (cm) task.subtitle = cm[1].trim();
      task.status = 'done';
      task.percent = 100;
      broadcast(task);
    } else if (line.includes('[错误]') || line.toLowerCase().includes('error') || line.includes('Traceback')) {
      task.lastError = line.trim();
      saveTaskState(task);
      broadcast(task);
    }
  };
  let rawBuf = Buffer.alloc(0);
  const onData = (buf) => {
    rawBuf = Buffer.concat([rawBuf, buf]);
    let start = 0;
    const lines = [];
    for (let i = 0; i < rawBuf.length; i++) {
      const b = rawBuf[i];
      if (b === 0x0A || b === 0x0D) {
        if (i > start) lines.push(rawBuf.slice(start, i));
        start = i + 1;
        if (b === 0x0D && rawBuf[i + 1] === 0x0A) { i++; start = i + 1; }
      }
    }
    rawBuf = rawBuf.slice(start);
    for (const lb of lines) {
      const line = decodeYtdlpLine(lb);
      if (line) handleTranscribeLine(line);
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);

  proc.on('close', (code) => {
    // 收尾：冲刷残留字节
    if (rawBuf.length) {
      const line = decodeYtdlpLine(rawBuf);
      rawBuf = Buffer.alloc(0);
      if (line) handleTranscribeLine(line);
    }
    task.proc = null;
    if (task.status !== 'done') {
      if (code === 0) {
        task.status = 'done';
        task.percent = 100;
      } else {
        task.status = 'error';
        if (!task.lastError) task.lastError = `进程退出码 ${code}`;
      }
    }
    saveTaskState(task);
    broadcast(task);
  });
}

// 兜底：在整个 OUT_DIR（含子文件夹）下找最近 mtime 的视频文件
// 因为现在输出模板是 标题/标题 [id].ext，视频常落在子文件夹里
function findLatestVideo() {
  const exts = ['.mp4', '.mkv', '.webm', '.flv', '.mov', '.m4a', '.mp3'];
  let best = null;
  try {
    const walk = (dir) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (e) { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        try {
          if (e.isDirectory()) { walk(p); continue; }
          if (!exts.some(x => e.name.toLowerCase().endsWith(x))) continue;
          const st = fs.statSync(p);
          if (!best || st.mtimeMs > best.mtimeMs) best = { name: p, mtimeMs: st.mtimeMs };
        } catch (e) { /* 忽略无权限文件 */ }
      }
    };
    walk(OUT_DIR);
    return best ? best.name : '';
  } catch (e) {
    return '';
  }
}

// ---------------------------------------------------------------------------
// 视频库：用 ffmpeg 取封面(第1秒)+时长+分辨率，结果缓存进 .thumbs/
// ---------------------------------------------------------------------------
const { execFile } = require('child_process');
// 本目录 ffmpeg/bin 只有 ffmpeg.exe，没有 ffprobe —— 直接解析 ffmpeg 输出取时长+分辨率
function ffprobeMeta(vidPath) {
  return new Promise((resolve) => {
    // ffmpeg 在没有输出文件时会"报错退出"，但元数据（Duration / 分辨率）在 stderr 里，
    // 所以这里忽略 err，只解析 stderr。早先同一命令被 execFile 调了两遍，白跑一次。
    execFile(FFMPEG_BIN, ['-hide_banner', '-i', vidPath], { timeout: 30000 }, (err, stdout, stderr) => {
      const out = stderr || '';
      const dm = out.match(/Duration:\s*(\d+):(\d+):(\d+)/);
      let duration = 0;
      if (dm) duration = (+dm[1]) * 3600 + (+dm[2]) * 60 + (+dm[3]);
      // 分辨率：行内形如 ", 1920x1080 [SAR..."，取第二个数字（高度）
      const vm = out.match(/Video:.*?(\d{2,5})x(\d{2,5})/);
      const height = vm ? parseInt(vm[2], 10) : 0;
      resolve(duration || height ? { duration, height } : null);
    });
  });
}
function makeThumb(vidPath, thumbName) {
  return new Promise((resolve) => {
    const out = path.join(THUMB_DIR, thumbName);
    if (fs.existsSync(out)) return resolve(true);   // 缓存命中
    execFile(FFMPEG_BIN, ['-y', '-ss', '1', '-i', vidPath, '-frames:v', '1',
      '-vf', 'scale=480:-1', '-q:v', '4', out], { timeout: 60000 }, (err) => {
      resolve(!err && fs.existsSync(out));
    });
  });
}
async function videoMeta(vidPath, baseName, dirName, hasSub) {
  // 用视频路径的哈希做缩略图文件名：编码无关、稳定、无碰撞，
  // 不会像旧的 [^\w-]→'_' 那样把中文全替成下划线
  const thumbName = crypto.createHash('md5').update(vidPath).digest('hex').slice(0, 16) + '.jpg';
  const [meta, thumbOk] = await Promise.all([ffprobeMeta(vidPath), makeThumb(vidPath, thumbName)]);
  const duration = meta ? meta.duration : 0;
  const height = meta ? meta.height : 0;
  return {
    // 标题：去掉结尾的 [ID]（ID 长度因站而异，YouTube 11 位、B 站 BV 12 位…，别写死位数）
    title: baseName.replace(/\s*\[[^\]]{4,}\]$/, ''),
    dir: dirName,
    file: path.basename(vidPath),
    duration, height, hasSub,
    thumb: thumbOk ? '/thumb?name=' + encodeURIComponent(thumbName) : ''
  };
}

// 中文字幕判定：文件语言码里含 zh（如 zh / zh-Hans / zh-CN / ai-zh / zh-Hans-zh / zh-Hant-zh 等）
// yt-dlp 下载的机翻字幕常见 xxx.zh-Hans-zh.srt，这类后缀不能漏判
function isChineseSub(baseName, f) {
  if (!/\.(srt|vtt)$/i.test(f)) return false;
  const n = f.replace(/\.(srt|vtt)$/i, '');
  if (!n.startsWith(baseName + '.')) return false;
  const lang = n.slice(baseName.length + 1).toLowerCase();
  return lang.includes('zh') || lang === 'chi';
}
// 给定视频文件路径，扫描同目录下是否有同名中文字幕；返回找到的字幕路径（找不到返回 null）
function findChineseSubForFile(videoPath) {
  const base = path.basename(videoPath).replace(/\.[^.]+$/, '');
  let files = [];
  try { files = fs.readdirSync(path.dirname(videoPath)); } catch (e) { return null; }
  return files.find(f => isChineseSub(base, f)) || null;
}
function hasChineseSubForFile(videoPath) {
  return !!findChineseSubForFile(videoPath);
}

// 把任务状态广播给所有 SSE 连接
const sseClients = new Set();
function broadcast(task) {
  const payload = sanitize(task);
  for (const res of sseClients) {
    sendSSE(res, 'task', payload);
  }
}
function sanitize(t) {
  // hasSub：下载完成时已按视频 ID 定位后预算过一次，直接用；
  // 没有预算值时（如转写任务 / 刚从持久化恢复）按 filename 现算
  let hasSub = typeof t.hasSub === 'boolean' ? t.hasSub : false;
  if (typeof t.hasSub !== 'boolean' && t.filename && /\.(webm|mp4|mkv)$/i.test(t.filename)) {
    hasSub = hasChineseSubForFile(t.filename);
  }
  return {
    id: t.id, url: t.url, status: t.status, percent: t.percent,
    size: t.size || '', speed: t.speed || '', eta: t.eta || '',
    filename: t.filename || '', merging: !!t.merging, lastError: t.lastError || '',
    kind: t.kind || '', subtitle: t.subtitle || '', hasSub
  };
}

// 打开文件 / 打开所在文件夹并选中。
// 用 execFile 传 argv，不再拼 `start "" "path"` 这种 shell 命令——
// 标题里带引号、& 、% 的文件名会直接把命令拆坏（Windows 视频标题里并不罕见）。
function openPath(filePath, mode) {
  const done = () => {};
  if (process.platform === 'darwin') {
    execFile('open', mode === 'file' ? [filePath] : ['-R', filePath], { windowsHide: true }, done);
    return;
  }
  if (process.platform !== 'win32') {
    execFile('xdg-open', [mode === 'file' ? filePath : path.dirname(filePath)], { windowsHide: true }, done);
    return;
  }
  if (mode === 'file') {
    // start 是 cmd 内建命令，第一个空参数是窗口标题占位，不能省
    execFile('cmd.exe', ['/c', 'start', '', filePath], { windowsHide: true }, done);
  } else {
    execFile('explorer.exe', ['/select,', filePath], { windowsHide: true }, done);
  }
}

const server = http.createServer((req, res) => {
  // CORS（本地用，允许所有）
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const url = req.url.split('?')[0];

  // ===================== 视频库 =====================
  // 列出媒体库全部视频（封面+时长+分辨率+字幕标记），首次访问时用 ffmpeg 生成封面并缓存
  if (url === '/library' && req.method === 'GET') {
    (async () => {
      const items = [];
      let dirs = [];
      try { dirs = fs.readdirSync(OUT_DIR, { withFileTypes: true }); } catch (e) {}
      for (const d of dirs) {
        if (!d.isDirectory() || d.name.startsWith('.')) continue;
        const dir = path.join(OUT_DIR, d.name);
        let files = [];
        try { files = fs.readdirSync(dir); } catch (e) { continue; }
        const vid = files.find(f => /\.(webm|mp4|mkv)$/i.test(f));
        if (!vid) continue;
        const vidPath = path.join(dir, vid);
        const baseName = vid.replace(/\.[^.]+$/, '');
        // 字幕检测：精确匹配同名前缀的中文字幕文件（zh/zh-Hans/zh-CN/ai-zh/zh-Hans-zh 等）
        const hasSub = files.some(f => isChineseSub(baseName, f));
        items.push(await videoMeta(vidPath, baseName, d.name, hasSub));
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, items }));
    })().catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    return;
  }

  // 缩略图文件服务（/thumb?name=xxx.jpg）
  if (url === '/thumb' && req.method === 'GET') {
    const name = decodeURIComponent((req.url.split('?name=')[1] || '').split('&')[0]);
    const p = path.join(THUMB_DIR, path.basename(name));
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) throw new Error('not a file');
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(fs.readFileSync(p));
    } catch (e) {
      res.writeHead(404); res.end();
    }
    return;
  }

  // SSE 进度流
  if (url === '/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    sseClients.add(res);
    // 初始推送当前所有任务
    for (const t of tasks.values()) sendSSE(res, 'task', sanitize(t));
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // 提交下载任务
  if (url === '/add' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      let urls = [];
      try { urls = JSON.parse(body).urls || []; } catch (e) {}
      urls = urls.map(u => String(u).trim()).filter(Boolean);
      const created = [];
      for (const u of urls) {
        const id = ++taskSeq;
        const task = { id, url: u, status: 'queued', percent: 0 };
        tasks.set(id, task);
        startDownload(task);
        created.push(id);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ids: created }));
    });
    return;
  }

  // 取消某个任务
  if (url === '/cancel' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      // 这里原来直接 JSON.parse(body).id —— 请求体不合法会在回调里抛未捕获异常，
      // Node 默认直接带崩整个服务。加一层兜底，坏请求只回 400。
      let id = null;
      try { id = JSON.parse(body).id; } catch (e) {}
      if (id == null) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'bad request body' }));
        return;
      }
      const t = tasks.get(id) || tasks.get(String(id));
      if (t && t.proc) { t.proc.kill('SIGTERM'); t.status = 'canceled'; broadcast(t); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // 用离线语音模型把视频音频转成中文字幕（复用 listen 项目的环境/模型）
  if (url === '/transcribe' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      // 注意别用 url 当局部变量名：外层 url 是 req.url（路由判断用的），遮蔽后极易改错
      let id = null, bodyUrl = '';
      try { ({ id, url: bodyUrl } = JSON.parse(body)); } catch (e) {}
      // 与 /open 同样的查找顺序：内存 -> 持久化按 id -> 持久化按 url
      // 注意：persistedTasks 的 key 来自 JSON（字符串），而前端传的 id 是数字，需同时尝试两种类型
      const idKey = String(id);
      let t = tasks.get(id) || tasks.get(idKey) || persistedTasks.get(id) || persistedTasks.get(idKey);
      if (!t && bodyUrl) {
        let match = null;
        for (const p of persistedTasks.values()) {
          if (p.url === bodyUrl && p.status === 'done') {
            if (!match || (p.savedAt && p.savedAt > match.savedAt)) match = p;
          }
        }
        if (match) t = match;
      }
      if (!t || t.status !== 'done' || !t.filename) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'task not done or no file' }));
        return;
      }
      // 找到视频文件绝对路径：按视频 ID 精确定位优先，找不到再退回 filename
      const videoPath = resolveVideoByTask(t) || resolveVideoFile(t);
      if (!videoPath) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'video file not found on disk' }));
        return;
      }
      const newId = ++taskSeq;
      const task = {
        id: newId, url: t.url, status: 'transcribing', percent: 0,
        kind: 'transcribe', filename: t.filename, videoPath
      };
      tasks.set(newId, task);
      startTranscribe(task);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: newId }));
    });
    return;
  }

  // 打开文件 / 所在文件夹（仅限已完成的任务，路径必须在本目录内，防目录穿越）
  if (url === '/open' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      let id = null, mode = 'folder', bodyUrl = '';
      try { ({ id, mode, url: bodyUrl } = JSON.parse(body)); } catch (e) {}
      // 查找顺序：内存里 → 持久化按 id → 持久化按 url 找最后一次匹配
      // （最后这个兜底是为了应对服务重启后 id 失效但磁盘文件还在的情况）
      // 注意 persistedTasks 的 key 来自 JSON（字符串），前端传的 id 是数字，需同时尝试两种类型
      const idKey = String(id);
      let t = tasks.get(id) || tasks.get(idKey) || persistedTasks.get(id) || persistedTasks.get(idKey);
      if (!t && bodyUrl) {
        let match = null;
        for (const p of persistedTasks.values()) {
          if (p.url === bodyUrl && p.status === 'done') {
            if (!match || (p.savedAt && p.savedAt > match.savedAt)) match = p;
          }
        }
        if (match) t = match;
      }
      if (!t || t.status !== 'done') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'task not done or no file' }));
        return;
      }
      // 优先按视频 ID 精确定位文件（避免下载完成时安全网误指其他视频）
      // 离线转写任务(mode=file)优先打开生成的 srt 字幕
      let filePath;
      if (t.kind === 'transcribe' && t.subtitle) {
        filePath = path.resolve(BASE, t.subtitle);
      } else {
        filePath = resolveVideoByTask(t) || path.resolve(BASE, t.filename);
      }
      const baseDir = path.resolve(BASE) + path.sep;
      if (!filePath.startsWith(baseDir)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'path outside base dir' }));
        return;
      }
      if (!fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'file missing on disk' }));
        return;
      }
      // folder 模式：资源管理器打开并选中该文件；file 模式：用默认播放器播放
      openPath(filePath, mode);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // 视频库：播放/打开文件夹（dir + file 定位，路径锁定在媒体库内）
  if (url === '/open-library' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      let dir = '', file = '', mode = 'folder';
      try { ({ dir, file, mode } = JSON.parse(body)); } catch (e) {}
      if (!dir || !file) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'missing dir/file' }));
        return;
      }
      const filePath = path.resolve(OUT_DIR, dir, path.basename(file));
      const baseDir = path.resolve(OUT_DIR) + path.sep;
      if (!filePath.startsWith(baseDir)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'path outside library' }));
        return;
      }
      if (!fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'file missing' }));
        return;
      }
      openPath(filePath, mode);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // 静态页面
  if (url === '/' || url === '/index.html') {
    try {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(BASE, 'index.html')));
    } catch (e) {
      res.writeHead(500); res.end('index.html missing');
    }
    return;
  }

  res.writeHead(404); res.end('Not found');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[ERROR] Port ${PORT} is already in use. Close the old download service window first, then restart.`);
  } else {
    console.error('[ERROR] Server failed to start:', err.message);
  }
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`yt-dlp download UI is running at http://127.0.0.1:${PORT}`);
  console.log(`Save directory: ${OUT_DIR}`);
  console.log(`Python (字幕转写): ${PYTHON}`);
  console.log(`抖音下载器 (f2): ${F2_EXE}`);
  console.log('Keep this window OPEN while using the UI. Close it to stop the service.');

  // 把生效端口写进 .runtime-port：托盘(tray.ps1)、一键启动(启动下载器.vbs) 读它，
  // 这样 config.json 改了 port 之后，外层的启动器不会还傻等 8731。
  try { fs.writeFileSync(path.join(BASE, '.runtime-port'), String(PORT)); } catch (e) {}

  // 启动即体检：yt-dlp 是 108KB 的 pip 桩或缺失时，后台自动拉官方独立版
  ensureYtdlp();
  // 每 30 秒复检一次，修复完成后无需重启服务
  setInterval(() => { if (!ytdlpHealth.ok) ensureYtdlp(); }, 30000).unref();
});
