// 回归测试：抖音抓流"只探 URL、不下载"（对应 04 的 TD-002，顺带守 TD-005 的成立前提）
// 用法：node _verify-douyin.js [视频页URL]
//   环境变量 DOUYIN_TEST_URL 可覆盖取样链接；VERIFY_TIMEOUT_MS 覆盖总超时（默认 150000）
// 为什么要有它：抓流逻辑一改，真验证要下 100MB/1 分钟；本用例只跑 CDP 抓地址 + 读一次响应头，
//   十秒内就能判断"正则还抓不抓得到"和"CDN 还认不认只带 Referer"，且绝不写 downloaded videos。
// 判据：
//   A1 进程退出码 0（抓到且 CDN 可用；2 = 抓到但 CDN 拒绝，1 = 没抓到）
//   A2 stdout 有 [轨道] video=有
//   A3 打了 [探针] video=<http(s) 流地址>，且形似 CDN 媒体地址
//   A4 CDN 返回 200/206（TD-005 前提未破）
//   A5 没有在输出目录留下任何文件
//   A6 音轨地址：有则校验其 CDN 也放行；无只记 WARN（部分视频音轨内嵌，不算失败）
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_URL = 'https://www.douyin.com/user/MS4wLjABAAAA0CrCDOHtxmelO7pE-BcZS8FeqnK2rqydTwkzCUPMd-cYoG15GzTj4OeZ4oKbRIOl?from_tab_name=main&modal_id=7717704896325611250';
const URL_ARG = process.argv[2] || process.env.DOUYIN_TEST_URL || DEFAULT_URL;
const TIMEOUT = Number(process.env.VERIFY_TIMEOUT_MS || 150000);
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-verify-'));

let fail = 0;
const ok = (name, extra) => console.log('OK  ' + name + (extra ? '  ' + extra : ''));
const bad = (name, extra) => { fail++; console.log('FAIL ' + name + (extra ? '  ' + extra : '')); };
const warn = (name, extra) => console.log('WARN ' + name + (extra ? '  ' + extra : ''));

console.log('--- 探针：' + URL_ARG.slice(0, 90));
console.log('--- 输出目录（应保持为空）：' + OUT_DIR);

const child = spawn(process.execPath, [path.join(__dirname, 'douyin-browser.js'), URL_ARG, OUT_DIR, '--probe'], {
  cwd: __dirname,
  windowsHide: true,
});

let out = '';
child.stdout.on('data', (c) => { out += c.toString('utf8'); });
child.stderr.on('data', (c) => { out += c.toString('utf8'); });

const killer = setTimeout(() => {
  try { child.kill('SIGKILL'); } catch (e) {}
}, TIMEOUT);

child.on('close', (code) => {
  clearTimeout(killer);
  const lines = out.split(/\r?\n/).filter(Boolean);
  for (const l of lines) console.log('  | ' + l);

  console.log('--- 判据 ---');
  if (code === 0) ok('A1 退出码 0');
  else bad('A1 退出码', String(code) + (code === 2 ? '（CDN 拒绝了带 Referer 的请求，TD-005 前提可能已破）' : '（没抓到流，先看上面的 [错误]/[探针]）'));

  const track = lines.find((l) => l.includes('[轨道]'));
  if (track && /video=有/.test(track)) ok('A2 抓到视频轨', track.trim());
  else bad('A2 抓到视频轨', track ? track.trim() : '没有 [轨道] 行');

  const vUrl = (lines.find((l) => /^\[探针\] video=/.test(l)) || '').replace('[探针] video=', '').trim();
  const vLooksCdn = /^https?:\/\//.test(vUrl) && /(media-video|\/video\/tos\/|\.mp4|\.m4s)/i.test(vUrl);
  if (vUrl && vLooksCdn) ok('A3 视频流地址形似 CDN', vUrl.slice(0, 100) + (vUrl.length > 100 ? '…' : ''));
  else bad('A3 视频流地址', vUrl ? '格式可疑：' + vUrl.slice(0, 100) : '没打印 [探针] video=');

  const cdn = lines.find((l) => /^\[探针\] cdn=/.test(l)) || '';
  if (/cdn=(200|206)\b/.test(cdn)) ok('A4 CDN 只认 Referer 仍成立', cdn.trim());
  else bad('A4 CDN 响应', cdn ? cdn.trim() : '没有 [探针] cdn= 行');

  const left = fs.existsSync(OUT_DIR) ? fs.readdirSync(OUT_DIR) : [];
  if (left.length === 0) ok('A5 未落盘任何媒体文件');
  else bad('A5 输出目录被写入', left.join(', '));

  const aUrl = (lines.find((l) => /^\[探针\] audio=/.test(l)) || '').replace('[探针] audio=', '').trim();
  const aCdn = lines.find((l) => /^\[探针\] cdn-audio=/.test(l)) || '';
  if (!aUrl) warn('A6 音轨', '未抓到独立音轨（音轨可能内嵌，不算失败）');
  else if (/cdn-audio=(200|206)\b/.test(aCdn)) ok('A6 音轨地址与 CDN 均正常');
  else bad('A6 音轨 CDN', aCdn ? aCdn.trim() : '有音轨地址但没有 cdn-audio 行');

  try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (e) {}
  console.log('--- 小结 ---');
  console.log(fail === 0 ? '全部通过' : fail + ' 项失败');
  process.exit(fail === 0 ? 0 : 1);
});

child.on('error', (e) => {
  clearTimeout(killer);
  console.log('FAIL 无法启动 douyin-browser.js：' + e.message);
  process.exit(1);
});
