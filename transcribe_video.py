# -*- coding: utf-8 -*-
"""
音频/视频 -> 中文字幕(SRT) 离线转写脚本
========================================
复用 listen 项目的能力：
  - conda 环境 (faster-whisper 1.2.1, zhconv)，位于 LOCALAPPDATA 下的 listen 环境
  - 已下载的 large-v3 模型，位于 LOCALAPPDATA/Listen/models/faster-whisper-large-v3
  - 同一套 CUDA 准备 / GPU->CPU 回退逻辑（来自 listen/src/core/recognizer.py）

用法：
  python transcribe_video.py <视频或音频路径> [--out <输出srt路径>]

特性：
  - 用项目自带 ffmpeg 抽音频(16kHz mono wav 临时文件)
  - faster-whisper 内置 VAD 自动切句，输出带时间戳的 SRT（简体中文）
  - 不依赖 listen 的 GUI / 悬浮球（不会弹任何窗口）
  - 仅离线推理，不联网
  - 模型路径读取 LOCALAPPDATA 下的 Listen/models/faster-whisper-large-v3
"""
import os
import sys
import shutil
import subprocess
import argparse

# ----------------------------------------------------------------------------
# 路径配置（与 listen 项目保持一致）
# ----------------------------------------------------------------------------
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
FFMPEG = os.path.join(SCRIPT_DIR, "ffmpeg", "bin", "ffmpeg.exe")
MODEL_DIR = os.path.join(
    os.environ.get("LOCALAPPDATA", os.path.expanduser("~")),
    "Listen", "models", "faster-whisper-large-v3"
)
MODEL_SIZE = "large-v3"


# ----------------------------------------------------------------------------
# CUDA 准备逻辑（搬运自 listen/src/core/recognizer.py，运行前必须执行）
# ----------------------------------------------------------------------------
def _find_cuda_dll_dirs():
    candidates = []
    ollama = os.path.expandvars(r"%LOCALAPPDATA%\Programs\Ollama\lib\ollama")
    if os.path.isdir(ollama):
        for name in sorted(os.listdir(ollama)):
            if name.startswith("cuda_v"):
                candidates.append(os.path.join(ollama, name))
    cuda_toolkit = r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA"
    if os.path.isdir(cuda_toolkit):
        for name in sorted(os.listdir(cuda_toolkit), reverse=True):
            candidates.append(os.path.join(cuda_toolkit, name, "bin"))
    result = []
    for d in candidates:
        if os.path.isdir(d):
            dlls = [f for f in os.listdir(d) if f.startswith("cublas64") and f.endswith(".dll")]
            if dlls:
                result.append(d)
    return result


def _check_cuda():
    import ctypes
    try:
        ctypes.CDLL("nvcuda.dll")
        return True
    except OSError:
        return False


def _find_ctranslate2_dir():
    import importlib.util
    try:
        spec = importlib.util.find_spec("ctranslate2")
        if spec and spec.origin:
            return os.path.dirname(spec.origin)
        if spec and spec.submodule_search_locations:
            return spec.submodule_search_locations[0]
    except Exception:
        pass
    return None


def ensure_cuda_dlls():
    """确保 ctranslate2 目录有 cublas，返回是否检测到 GPU 驱动"""
    import ctypes
    if not _check_cuda():
        return False
    ct2_dir = _find_ctranslate2_dir()
    if ct2_dir is None:
        return False
    existing = [f for f in os.listdir(ct2_dir) if f.startswith("cublas64")]
    if existing:
        return True
    needed = ["cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll"]
    for cuda_dir in _find_cuda_dll_dirs():
        if not os.path.exists(os.path.join(cuda_dir, "cublas64_12.dll")):
            continue
        for dll in needed:
            src = os.path.join(cuda_dir, dll)
            dst = os.path.join(ct2_dir, dll)
            if os.path.exists(src) and not os.path.exists(dst):
                try:
                    shutil.copy2(src, dst)
                except Exception as e:
                    print(f"[CUDA] 复制 {dll} 失败: {e}")
        for dll in needed:
            dll_path = os.path.join(ct2_dir, dll)
            if os.path.exists(dll_path):
                try:
                    ctypes.CDLL(dll_path)
                except Exception:
                    pass
        return True
    return False


# ----------------------------------------------------------------------------
# 抽音频
# ----------------------------------------------------------------------------
def extract_audio(video_path, tmp_wav):
    if not os.path.exists(FFMPEG):
        raise RuntimeError(f"找不到 ffmpeg: {FFMPEG}")
    cmd = [
        FFMPEG, "-y", "-i", video_path,
        "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", tmp_wav,
    ]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0 or not os.path.exists(tmp_wav):
        raise RuntimeError("ffmpeg 抽音频失败:\n" + (r.stderr[-1500:] or r.stdout[-1500:]))


# ----------------------------------------------------------------------------
# SRT 时间格式化 + 输出
# ----------------------------------------------------------------------------
def srt_time(seconds):
    ms = int(round(seconds * 1000))
    h = ms // 3_600_000
    ms %= 3_600_000
    m = ms // 60_000
    ms %= 60_000
    s = ms // 1000
    ms %= 1000
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def write_srt(segments, out_path):
    def to_simplified(text):
        try:
            from zhconv import convert as _c
            return _c(text, "zh-cn")
        except Exception:
            return text

    with open(out_path, "w", encoding="utf-8") as f:
        idx = 0
        for seg in segments:
            text = (seg.text or "").strip()
            if not text:
                continue
            idx += 1
            start = getattr(seg, "start", None)
            end = getattr(seg, "end", None)
            if start is None or end is None:
                continue
            f.write(f"{idx}\n")
            f.write(f"{srt_time(start)} --> {srt_time(end)}\n")
            f.write(to_simplified(text) + "\n\n")
    return idx


# ----------------------------------------------------------------------------
# 主流程
# ----------------------------------------------------------------------------
def _start_parent_watchdog():
    """父进程死亡看门狗（2026-11-11 TomCat 批事故后加装）。

    事故链：backend 内存耗尽崩溃重启 3 次，每次在飞的转写器成孤儿，
    各抱 2-3GB 主机内存 + CUDA 上下文不放 → 内存更紧 → 崩得更勤（死亡螺旋）。
    本看门狗每 30 秒查一次父进程，死了就 os._exit 硬退（CUDA 上下文随进程释放）。

    激活方式：调用方（reference_library.run_process）注入环境变量
    GPU_TRANSCRIBE_PARENT_PID=<父进程PID>；手动运行不传变量则完全不生效。
    测试可另传 GPU_TRANSCRIBE_WATCHDOG_INTERVAL=<秒> 缩短轮询间隔。
    已知小坑：父 PID 被系统回收复用时会误判"还活着"（概率极低，可接受）。"""
    import ctypes
    import threading
    import time
    ppid = os.environ.get("GPU_TRANSCRIBE_PARENT_PID")
    if not ppid:
        return
    try:
        ppid = int(ppid)
        interval = float(os.environ.get("GPU_TRANSCRIBE_WATCHDOG_INTERVAL", "30"))
    except ValueError:
        return
    if ppid <= 0 or interval <= 0:
        return
    k = ctypes.windll.kernel32

    def _parent_alive(pid):
        h = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return False
        k.CloseHandle(h)
        return True

    def _watch():
        while True:
            if not _parent_alive(ppid):
                # 父已死：硬退。不走清理路径（模型已加载时清理反而拖时间），
                # 临时 wav 由操作者/重试路径覆盖，SRT 半成品会被重试完整重写。
                os._exit(3)
            time.sleep(interval)

    threading.Thread(target=_watch, daemon=True).start()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("--out", default=None, help="输出 srt 路径（默认与输入同目录同名）")
    args = ap.parse_args()

    _start_parent_watchdog()  # 模型加载前先上岗（加载本身要 20 秒+占显存）

    src = os.path.abspath(args.input)
    if not os.path.exists(src):
        print(f"[错误] 找不到输入文件: {src}")
        sys.exit(2)

    # 输出路径：与输入同目录，名为 <原名>.zh.srt
    if args.out:
        out_path = os.path.abspath(args.out)
    else:
        base, _ = os.path.splitext(src)
        out_path = base + ".zh.srt"

    # 已是 srt 则跳过
    if src.lower().endswith(".srt"):
        print("[提示] 输入已是 srt，无需转写。")
        sys.exit(0)

    has_gpu = ensure_cuda_dlls()
    print(f"[信息] GPU 驱动检测: {'有' if has_gpu else '无（将使用 CPU）'}")

    from faster_whisper import WhisperModel

    print(f"[信息] 加载模型: {MODEL_DIR}")
    if has_gpu:
        try:
            model = WhisperModel(MODEL_DIR, device="cuda", compute_type="float16",
                                 local_files_only=True)
            # 空推理验证 CUDA 真正可用
            list(model.transcribe(__import__("numpy").zeros(16000, dtype=__import__("numpy").float32),
                                  language="zh"))
            print("[信息] 使用 GPU (CUDA float16)", flush=True)
        except Exception as e:
            print(f"[警告] CUDA 不可用，回退 CPU: {e}", flush=True)
            model = WhisperModel(MODEL_DIR, device="cpu", compute_type="int8",
                                 local_files_only=True)
    else:
        model = WhisperModel(MODEL_DIR, device="cpu", compute_type="int8",
                             local_files_only=True)

    tmp_wav = src + ".tmp_extract.wav"
    is_audio_input = src.lower().endswith((".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac"))
    try:
        if is_audio_input:
            audio_path = src
        else:
            print("[信息] 用 ffmpeg 抽取音频...", flush=True)
            extract_audio(src, tmp_wav)
            audio_path = tmp_wav

        print("[信息] 开始转写(简体中文)...", flush=True)
        segments, info = model.transcribe(
            audio_path,
            language="zh",
            vad_filter=True,
            vad_parameters=dict(min_silence_duration_ms=500),
            beam_size=5,  # 2026-10-14 老大要求最高精度：AB 实测 beam=5 为质量基准（100%），beam=2 为 99.5% 但快 1.64 倍；按指令取精度优先
            temperature=0.0,
            # 2026-10-25 普朗特批次修复：影视解说视频含大量剧中音乐/英文原声段，
            # condition_on_previous_text=True（默认）在纯音乐段会产生"转写循环"——
            # 同一句重复 500+ 次直到结尾（实测 BV1Qcn7zME6j 533 次/BV1zPNK6aE6o 532 次）。
            # 关闭后每窗口独立解码，音乐段输出空段而非死循环；语义连贯性由 beam=5 保底。
            condition_on_previous_text=False,
            no_speech_threshold=0.6,
            compression_ratio_threshold=2.4,
            initial_prompt="以下是普通话的句子，使用简体中文。",
        )
        # 注意：必须先把生成器耗完并收集，才能安全清理临时文件
        # faster-whisper 1.2.1 无 progress_callback 参数，转写结果是逐段生成器，
        # 这里边消费边按 info.duration 打印 [进度] X%（调用方 reference_library 会解析）
        total_duration = getattr(info, 'duration', 0) or 0
        seg_list = []
        for seg in segments:
            seg_list.append(seg)
            if total_duration:
                print(f"[进度] {int(seg.end / total_duration * 100)}%", flush=True)
        count = write_srt(seg_list, out_path)
        print(f"[完成] 共 {count} 条字幕 -> {out_path}", flush=True)
        if count == 0:
            print("[警告] 未识别出任何字幕，可能音频无语音内容。", flush=True)
    finally:
        if not is_audio_input and os.path.exists(tmp_wav):
            try:
                os.remove(tmp_wav)
            except Exception:
                pass


if __name__ == "__main__":
    main()
