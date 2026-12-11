# 视频下载工具 (yt-dlp)

已配置目录：`D:\000-me-work\video-downloading`

## 文件说明
- `yt-dlp.exe` — 主下载工具（youtube-dl 的活跃分支，对 B站/YouTube 支持最好，2026.8.19）
- `youtube-dl.exe` — 备用老版本（对 B站已失效，仅 YouTube 可能可用，先留着）
- `ffmpeg\bin\ffmpeg.exe` — 音视频合并组件（高清视频必需，否则只有画面没声音）
- `download.bat` — 命令行一键下载脚本（已配置走本地 VPN 代理 7897）
- `start.vbs` — **图形界面启动器（推荐双击这个）**，比 start.bat 更稳定
- `start.bat` — 图形界面启动器备用版
- `server.js` — 本地服务（在网页按钮与 yt-dlp.exe 之间搭桥，推送实时进度）
- `index.html` — 图形界面页面

## 网络要求
- 访问 YouTube 必须走代理（已内置 127.0.0.1:7897）
- B站一般直连也行，但脚本统一走了代理更稳
- 用前确认 VPN/代理软件已开启并保持 7897 端口监听

## 图形界面（推荐，免记命令）
1. 确认 VPN 代理已开（7897 端口）
2. **双击 `start.vbs`** —— 自动启动本地服务并打开浏览器界面
   （若 start.vbs 双击无效，改双击 `start.bat`）
3. 在界面里粘贴链接（每行一个，支持批量）→ 点「添加并下载」
4. 实时看到每条的进度条 / 速度 / 剩余时间，完成后视频存到本目录
5. 关闭弹出的黑色窗口即停止服务

> 注意：如果双击后黑窗口一闪而过，大概率是 8731 端口被之前的下载服务占用。
> 关掉之前没关干净的黑窗口即可；server.js 现在会明确提示端口冲突原因。

## 下载 YouTube（需手动配置一次 Cookie）
YouTube 会拦截未登录的下载，需导出一次浏览器 Cookie：
1. 在日常浏览器（已登录 Google 账号）装扩展「Get cookies.txt LOCALLY」
   （Chrome 应用商店搜 "Get cookies.txt LOCALLY"，Edge 扩展商店也有）
2. 打开 youtube.com，点扩展图标 → Export → 保存出 `cookies.txt`
3. 把 `cookies.txt` 复制到本目录：`D:\000-me-work\video-downloading\cookies.txt`
4. 完成，界面下载 YouTube 全自动
（Cookie 过期后重新导出覆盖一次即可；B站下载不需要 Cookie）

## 命令行方式（备用）
1. 确认 VPN 代理已开（7897 端口）
2. 双击 `download.bat`
3. 粘贴视频链接（B站 / YouTube 等），回车
4. 视频自动保存到本目录

## 命令行直用
```bat
yt-dlp.exe --proxy http://127.0.0.1:7897 -P "D:\000-me-work\video-downloading" "视频链接"
```

## 常用参数
- 仅下载音频转 mp3：`-x --audio-format mp3`
- 下载字幕：`--write-subs --sub-langs zh`
- 查看可选清晰度：`yt-dlp.exe -F "链接"`
- 下载整个播放列表：`-i "播放列表链接"`

## 升级 yt-dlp
```bat
python -m pip install --upgrade yt-dlp
```
然后重新把 Scripts 下的 yt-dlp.exe 复制到本目录覆盖即可。
