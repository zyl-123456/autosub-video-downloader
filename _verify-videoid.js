// 回归测试：视频 ID 抽取 + 按 [ID] 精确定位文件（验证完自动清理，不碰真实媒体库）
// 用法：node _verify-videoid.js
// 说明：函数体是从 server.js 源码里"实时截取"的，不复制粘贴，改了 server.js 这里自动跟着测。
const fs = require('fs');
const os = require('os');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
function cutFn(name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('未找到函数 ' + name + '（改名了？同步更新本测试）');
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) return src.slice(start, i + 1); }
  }
  throw new Error('函数 ' + name + ' 花括号不配平');
}

// 临时媒体库：真文件 + 一个"旧正则会误匹配"的 11 位诱饵
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-verify-'));
const BASE = __dirname;
fs.mkdirSync(path.join(OUT_DIR, '假标题'), { recursive: true });
fs.mkdirSync(path.join(OUT_DIR, '诱饵'), { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, '假标题', '假标题 [BV1jm8s6GEQE].mp4'), '');
fs.writeFileSync(path.join(OUT_DIR, '诱饵', '诱饵 [BV1jm8s6GE].mp4'), '');

const code = [cutFn('extractVideoId'), cutFn('normalizeDouyinUrl'), cutFn('safeName'),
  cutFn('douyinDestPath'), cutFn('resolveVideoFile'), cutFn('resolveVideoByTask')].join('\n');
const mod = new Function('fs', 'path', 'OUT_DIR', 'BASE', code +
  '\nreturn { extractVideoId, normalizeDouyinUrl, douyinDestPath, resolveVideoByTask };')(fs, path, OUT_DIR, BASE);

const idCases = [
  ['https://www.bilibili.com/video/BV1jm8s6GEQE?', 'BV1jm8s6GEQE'],
  ['https://www.bilibili.com/video/BV1jm8s6GEQE/?p=2&spm_id_from=333', 'BV1jm8s6GEQE'],
  ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
  ['https://youtu.be/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
  ['https://www.youtube.com/shorts/abc123XYZ_-', 'abc123XYZ_-'],
  ['https://www.douyin.com/video/7301234567890123456', '7301234567890123456'],
  // 抖音"主页 + 弹窗"形态：真实 ID 在 modal_id，不在路径里
  ['https://www.douyin.com/user/MS4wLjABAAAA0CrCDOHtxmelO7pE?from_tab_name=main&modal_id=7717704896325611250', '7717704896325611250'],
  ['https://v.douyin.com/iRNBho6u/', 'iRNBho6u'],
  ['BV1jm8s6GEQE', 'BV1jm8s6GEQE'],
  ['not a url at all', '']
];
let fail = 0;
console.log('--- extractVideoId ---');
for (const [inp, want] of idCases) {
  const got = mod.extractVideoId(inp);
  const ok = got === want;
  if (!ok) fail++;
  console.log((ok ? 'OK  ' : 'FAIL') + '  ' + inp.slice(0, 72) + '  ->  ' + JSON.stringify(got) + (ok ? '' : '  期望 ' + JSON.stringify(want)));
}

console.log('--- normalizeDouyinUrl（抖音弹窗地址应改写成 /video/<id>） ---');
const normCases = [
  ['https://www.douyin.com/user/MS4wLjABAAAA0CrCDOHtxmelO7pE?from_tab_name=main&modal_id=7717704896325611250',
   'https://www.douyin.com/video/7717704896325611250'],
  ['https://www.douyin.com/video/7301234567890123456', 'https://www.douyin.com/video/7301234567890123456'],
  ['https://www.bilibili.com/video/BV1jm8s6GEQE', 'https://www.bilibili.com/video/BV1jm8s6GEQE']
];
for (const [inp, want] of normCases) {
  const got = mod.normalizeDouyinUrl(inp);
  const ok = got === want;
  if (!ok) fail++;
  console.log((ok ? 'OK  ' : 'FAIL') + '  ' + got);
}

console.log('--- douyinDestPath（f2 输出 -> 项目规范命名） ---');
const dyCases = [
  // f2 模板：昵称_作品ID_文案
  ['某人_7717704896325611250_这条视频讲了什么.mp4', '7717704896325611250', '这条视频讲了什么'],
  // 文案为空：退回昵称
  ['某人_7717704896325611250.mp4', '7717704896325611250', '某人'],
  // 文案里有 Windows 非法字符：应被净化
  ['某人_7717704896325611250_a*b:c?d.mp4', '7717704896325611250', 'a b c d'],
  // 极端情况：f2 把文案里的 / 变成了子目录，文件名不含 ID —— ID 仍要从整个路径里找到
  ['某人_7717704896325611250_前/后.mp4', '7717704896325611250', '后'],
];
const outBase = path.join(OUT_DIR, 'lib');
for (const [file, wantId, wantTitle] of dyCases) {
  const d = mod.douyinDestPath(file, '', outBase);
  const ok = d.id === wantId && d.title === wantTitle && d.destFile.includes(`[${wantId}]`);
  if (!ok) fail++;
  console.log((ok ? 'OK  ' : 'FAIL') + '  ' + file + '  ->  ' + d.title + ' [' + d.id + ']' +
    (ok ? '' : `  期望标题 ${JSON.stringify(wantTitle)}`));
}

console.log('--- resolveVideoByTask（真文件 [BV1jm8s6GEQE] + 11 位诱饵 [BV1jm8s6GE]） ---');
const resolved = mod.resolveVideoByTask({ url: 'https://www.bilibili.com/video/BV1jm8s6GEQE?', filename: '' });
const okBili = !!resolved && resolved.includes('[BV1jm8s6GEQE]');
if (!okBili) fail++;
console.log((okBili ? 'OK  ' : 'FAIL') + '  B 站链接定位到: ' + path.basename(resolved || '(null)'));

try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (e) {}
console.log('--- 小结 ---');
console.log(fail === 0 ? '全部通过' : fail + ' 项失败');
process.exit(fail === 0 ? 0 : 1);
