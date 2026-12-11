// fix-tasklog.js —— 修复 .task-log.json 里历史乱码的 filename
// 原理：乱码 filename 里的视频 ID（[xxx] 部分，纯 ASCII 不会乱）是可信的，
//       用它在磁盘 downloaded videos/ 里精确定位真实视频文件，重建正确 filename。
// 用法：node fix-tasklog.js   （自动备份 .task-log.json -> .task-log.json.bak）
const fs = require('fs');
const path = require('path');

const LOG_PATH = path.join(__dirname, '.task-log.json');
// 媒体库目录跟随 config.json 的 downloadDir（与 server.js 保持一致）
const CFG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); }
  catch (e) { return {}; }
})();
const OUT_DIR = CFG.downloadDir && String(CFG.downloadDir).trim()
  ? path.resolve(__dirname, String(CFG.downloadDir).trim())
  : path.join(__dirname, 'downloaded videos');

if (!fs.existsSync(LOG_PATH)) {
  console.log('未找到 .task-log.json，无需修复');
  process.exit(0);
}

const arr = JSON.parse(fs.readFileSync(LOG_PATH, 'utf8'));

// 视频 ID 在 yt-dlp 输出模板里永远是文件名末尾那个 [xxx]（标题里就算出现方括号也在它前面）。
// 注意别写死 {11}：YouTube 是 11 位，B 站 BV 号是 12 位（BV1jm8s6GEQE），写死位数会全部漏匹配。
const ID_RE = /\[([A-Za-z0-9_-]{6,})\]/g;
function lastId(s) {
  let m = null, last = null;
  ID_RE.lastIndex = 0;
  while ((m = ID_RE.exec(s)) !== null) last = m[1];
  return last;
}

// 1) 扫描磁盘，只保留视频扩展名文件，建 ID -> 绝对路径映射
const idMap = {};
const VIDEO_EXT = /\.(webm|mp4|mkv|flv|mov|m4v|avi)$/i;
function walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (!VIDEO_EXT.test(e.name)) continue;
    const id = lastId(e.name.replace(VIDEO_EXT, ''));
    if (id) idMap[id] = p;
  }
}
walk(OUT_DIR);

// 2) 备份
fs.writeFileSync(LOG_PATH + '.bak', fs.readFileSync(LOG_PATH));

// 3) 修复乱码条目
let fixed = 0, skipped = 0;
for (const t of arr) {
  const name = t.filename || '';
  if (!name.includes('\uFFFD')) continue;
  const id = lastId(name);
  if (id && idMap[id]) {
    const oldName = t.filename;
    t.filename = idMap[id];
    fixed++;
    console.log('修复: [' + id + ']');
    console.log('  旧: ' + JSON.stringify(oldName));
    console.log('  新: ' + JSON.stringify(t.filename));
  } else {
    skipped++;
    console.log('跳过(未匹配到视频): ' + JSON.stringify(name.slice(0, 80)));
  }
}

fs.writeFileSync(LOG_PATH, JSON.stringify(arr, null, 2));
console.log('--- 完成: 修复 ' + fixed + ' 条, 跳过 ' + skipped + ' 条; 备份在 .task-log.json.bak ---');
