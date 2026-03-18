#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
智能视频剪辑引擎 / Smart Video Editor Engine
============================================
基准版本: 新建文件 / Base version: New file

功能说明 / Description:
- FFmpeg 预处理: 格式统一、分辨率适配
- MoviePy 智能剪辑: 静默裁剪、片段提取、模板包装
- 多格式导出: B站长视频(16:9), 抖音/小红书短视频(9:16)

依赖 / Dependencies:
- moviepy>=2.0
- ffmpeg (系统安装)

修改记录 / Changelog:
- [2026-03-12] 初始版本创建 / Initial version created
"""

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path
from datetime import datetime

SCRIPT_DIR = Path(__file__).parent
PROJECT_ROOT = SCRIPT_DIR.parent.parent
CONFIG_DIR = SCRIPT_DIR.parent


def check_dependencies():
    """检查依赖 / Check dependencies"""
    # 检查 FFmpeg / Check FFmpeg
    try:
        result = subprocess.run(["ffmpeg", "-version"], capture_output=True, text=True)
        print("  ✅ FFmpeg 已安装")
    except FileNotFoundError:
        print("  ❌ FFmpeg 未安装! 请先安装: sudo apt install ffmpeg")
        return False

    # 检查 MoviePy / Check MoviePy
    try:
        import moviepy
        print(f"  ✅ MoviePy 已安装 (v{moviepy.__version__})")
    except ImportError:
        print("  ❌ MoviePy 未安装! 请运行: pip install moviepy")
        return False

    return True


def preprocess_video(input_path: str, output_path: str,
                     target_fps: int = 30,
                     target_resolution: str = "1920x1080") -> str:
    """
    FFmpeg 预处理: 统一格式、分辨率、帧率
    FFmpeg preprocessing: normalize format, resolution, framerate
    """
    width, height = target_resolution.split("x")

    cmd = [
        "ffmpeg", "-y",
        "-i", input_path,
        "-vf", f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
               f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black",
        "-r", str(target_fps),
        "-c:v", "libx264",
        "-preset", "medium",
        "-crf", "23",
        "-c:a", "aac",
        "-b:a", "128k",
        "-movflags", "+faststart",
        output_path
    ]

    print(f"  🔧 预处理中: {os.path.basename(input_path)}")
    print(f"     目标: {target_resolution} @ {target_fps}fps")

    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"  ❌ FFmpeg 错误: {result.stderr[-200:]}")
        return None

    print(f"  ✅ 预处理完成: {output_path}")
    return output_path


def detect_silence(input_path: str, threshold_db: float = -35,
                   min_duration: float = 2.0) -> list:
    """
    检测静默片段 / Detect silence segments
    返回 [(start, end), ...] 静默区间列表
    """
    cmd = [
        "ffmpeg", "-i", input_path,
        "-af", f"silencedetect=noise={threshold_db}dB:d={min_duration}",
        "-f", "null", "-"
    ]

    result = subprocess.run(cmd, capture_output=True, text=True)
    output = result.stderr

    silences = []
    import re
    starts = re.findall(r'silence_start: ([\d.]+)', output)
    ends = re.findall(r'silence_end: ([\d.]+)', output)

    for s, e in zip(starts, ends):
        silences.append((float(s), float(e)))

    return silences


def trim_silence(input_path: str, output_path: str,
                 threshold_db: float = -35,
                 min_duration: float = 2.0,
                 keep_padding: float = 0.3) -> str:
    """
    自动裁剪静默片段 / Auto-trim silence segments
    保留少量边界过渡 / Keep small padding for transitions
    """
    try:
        from moviepy import VideoFileClip, concatenate_videoclips
    except ImportError:
        print("  ❌ 需要 MoviePy: pip install moviepy")
        return None

    print(f"  🔇 检测静默片段 (阈值: {threshold_db}dB, 最短: {min_duration}s)")
    silences = detect_silence(input_path, threshold_db, min_duration)
    print(f"     发现 {len(silences)} 个静默片段")

    if not silences:
        print("  ℹ️  无静默片段，跳过裁剪")
        return input_path

    # 构建保留片段列表 / Build keep-segments list
    video = VideoFileClip(input_path)
    duration = video.duration

    keep_segments = []
    current_start = 0.0

    for silence_start, silence_end in silences:
        # 保留静默前的内容(加小边界) / Keep content before silence
        seg_end = min(silence_start + keep_padding, duration)
        if seg_end - current_start > 0.5:  # 最短保留0.5秒 / Min keep 0.5s
            keep_segments.append((current_start, seg_end))
        current_start = max(silence_end - keep_padding, 0)

    # 保留最后一段 / Keep last segment
    if current_start < duration - 0.5:
        keep_segments.append((current_start, duration))

    if not keep_segments:
        print("  ⚠️  裁剪后无有效片段，保留原视频")
        video.close()
        return input_path

    # 剪辑并拼接 / Cut and concatenate
    clips = []
    for start, end in keep_segments:
        clips.append(video.subclipped(start, end))

    final = concatenate_videoclips(clips, method="compose")

    trimmed_duration = sum(e - s for s, e in keep_segments)
    removed_duration = duration - trimmed_duration

    print(f"  ✂️  裁剪完成: {duration:.1f}s → {trimmed_duration:.1f}s "
          f"(去除 {removed_duration:.1f}s 静默)")

    final.write_videofile(output_path, codec="libx264", audio_codec="aac",
                          logger=None)
    video.close()
    final.close()
    for c in clips:
        c.close()

    return output_path


def add_branding(input_path: str, output_path: str,
                 watermark_path: str = None,
                 intro_path: str = None,
                 outro_path: str = None,
                 bgm_path: str = None) -> str:
    """
    添加品牌包装 / Add branding elements
    - 片头/片尾
    - 水印
    - 背景音乐
    """
    try:
        from moviepy import (VideoFileClip, ImageClip, AudioFileClip,
                             CompositeVideoClip, CompositeAudioClip,
                             concatenate_videoclips)
    except ImportError:
        print("  ❌ 需要 MoviePy: pip install moviepy")
        return None

    clips = []
    main_video = VideoFileClip(input_path)

    # 添加片头 / Add intro
    if intro_path and os.path.exists(intro_path):
        intro = VideoFileClip(intro_path)
        clips.append(intro)
        print(f"  🎬 添加片头: {os.path.basename(intro_path)}")

    # 主视频 / Main video
    if watermark_path and os.path.exists(watermark_path):
        # 添加水印 / Add watermark
        watermark = (ImageClip(watermark_path)
                     .resized(height=50)
                     .with_opacity(0.5)
                     .with_position(("right", "bottom"))
                     .with_duration(main_video.duration))
        main_with_wm = CompositeVideoClip([main_video, watermark])
        clips.append(main_with_wm)
        print(f"  💧 添加水印: {os.path.basename(watermark_path)}")
    else:
        clips.append(main_video)

    # 添加片尾 / Add outro
    if outro_path and os.path.exists(outro_path):
        outro = VideoFileClip(outro_path)
        clips.append(outro)
        print(f"  🎬 添加片尾: {os.path.basename(outro_path)}")

    # 拼接 / Concatenate
    final = concatenate_videoclips(clips, method="compose") if len(clips) > 1 else clips[0]

    # 添加 BGM / Add background music
    if bgm_path and os.path.exists(bgm_path):
        bgm = AudioFileClip(bgm_path).with_volume_scaled(0.15)  # 低音量BGM
        if bgm.duration < final.duration:
            # 循环BGM / Loop BGM
            bgm = bgm.looped(duration=final.duration)
        else:
            bgm = bgm.subclipped(0, final.duration)

        # 混合原声+BGM / Mix original audio + BGM
        if final.audio:
            mixed_audio = CompositeAudioClip([final.audio, bgm])
            final = final.with_audio(mixed_audio)
        print(f"  🎵 添加背景音乐: {os.path.basename(bgm_path)}")

    final.write_videofile(output_path, codec="libx264", audio_codec="aac",
                          logger=None)

    # 清理 / Cleanup
    main_video.close()
    final.close()
    print(f"  ✅ 品牌包装完成: {output_path}")
    return output_path


def export_short_video(input_path: str, output_path: str,
                       max_duration: float = 60.0,
                       resolution: str = "1080x1920") -> str:
    """
    导出短视频版本 (抖音/小红书, 9:16竖屏, ≤60s)
    Export short video version (Douyin/Xiaohongshu, 9:16 portrait, ≤60s)
    """
    width, height = resolution.split("x")

    try:
        from moviepy import VideoFileClip
    except ImportError:
        print("  ❌ 需要 MoviePy")
        return None

    video = VideoFileClip(input_path)

    # 裁剪到最大时长 / Trim to max duration
    if video.duration > max_duration:
        video = video.subclipped(0, max_duration)
        print(f"  ✂️  裁剪至 {max_duration}s")

    video.close()

    # FFmpeg 转换为竖屏 / FFmpeg convert to portrait
    cmd = [
        "ffmpeg", "-y",
        "-i", input_path,
        "-t", str(min(video.duration, max_duration)) if hasattr(video, 'duration') else str(max_duration),
        "-vf", f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
               f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black",
        "-c:v", "libx264",
        "-preset", "medium",
        "-crf", "23",
        "-c:a", "aac",
        output_path
    ]

    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode == 0:
        print(f"  ✅ 短视频导出: {output_path}")
        return output_path
    else:
        print(f"  ❌ 导出失败: {result.stderr[-200:]}")
        return None


def full_pipeline(input_path: str, output_dir: str, dry_run: bool = False):
    """
    完整剪辑流水线 / Full editing pipeline
    1. 预处理 → 2. 去静默 → 3. 品牌包装 → 4. 多格式导出
    """
    print("=" * 60)
    print("🎬 SVC 智能视频剪辑流水线")
    print("   Smart Video Editor Pipeline")
    print("=" * 60)
    print()

    if not os.path.exists(input_path):
        print(f"❌ 输入文件不存在: {input_path}")
        return

    os.makedirs(output_dir, exist_ok=True)
    base_name = Path(input_path).stem
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")

    if dry_run:
        print("🏃 DRY RUN 模式 — 仅检查环境，不执行剪辑")
        print()
        print("📋 检查依赖:")
        check_dependencies()
        print()
        print(f"📂 输入文件: {input_path}")
        print(f"   大小: {os.path.getsize(input_path) / 1024 / 1024:.1f} MB")
        print(f"📂 输出目录: {output_dir}")
        print()
        print("📋 流水线步骤:")
        print("  1️⃣  预处理 → 统一 1920x1080 @ 30fps")
        print("  2️⃣  静默裁剪 → 去除无操作片段")
        print("  3️⃣  品牌包装 → 水印/片头/片尾/BGM")
        print("  4️⃣  导出长视频 → B站版 (16:9)")
        print("  5️⃣  导出短视频 → 抖音/小红书版 (9:16, ≤60s)")
        print()
        print("✅ Dry run 完成，一切就绪！")
        return

    # 步骤1: 预处理 / Step 1: Preprocess
    print("\n1️⃣  预处理...")
    preprocessed = os.path.join(output_dir, f"{base_name}_preprocessed.mp4")
    preprocess_video(input_path, preprocessed)

    # 步骤2: 去静默 / Step 2: Trim silence
    print("\n2️⃣  静默裁剪...")
    trimmed = os.path.join(output_dir, f"{base_name}_trimmed.mp4")
    trim_silence(preprocessed, trimmed)

    # 步骤3: 品牌包装 / Step 3: Branding
    print("\n3️⃣  品牌包装...")
    watermark = str(PROJECT_ROOT / "media" / "svc-icon.png")
    branded = os.path.join(output_dir, f"{base_name}_branded.mp4")
    add_branding(trimmed, branded, watermark_path=watermark)

    # 步骤4: 导出长视频(B站) / Step 4: Export long video (Bilibili)
    print("\n4️⃣  导出B站长视频版...")
    bilibili_out = os.path.join(output_dir, f"SVC_bilibili_{timestamp}.mp4")
    preprocess_video(branded, bilibili_out, target_resolution="1920x1080")

    # 步骤5: 导出短视频(抖音/小红书) / Step 5: Export short video
    print("\n5️⃣  导出短视频版...")
    short_out = os.path.join(output_dir, f"SVC_short_{timestamp}.mp4")
    export_short_video(branded, short_out)

    print("\n" + "=" * 60)
    print("✅ 视频剪辑流水线完成！")
    print(f"   📁 输出目录: {output_dir}")
    print(f"   🎬 B站版: SVC_bilibili_{timestamp}.mp4")
    print(f"   📱 短视频版: SVC_short_{timestamp}.mp4")
    print("=" * 60)

    # 保存流水线日志 / Save pipeline log
    log = {
        "timestamp": timestamp,
        "input": input_path,
        "output_dir": output_dir,
        "outputs": {
            "bilibili": f"SVC_bilibili_{timestamp}.mp4",
            "short": f"SVC_short_{timestamp}.mp4",
        },
        "pipeline": ["preprocess", "trim_silence", "branding", "export_long", "export_short"]
    }
    log_path = os.path.join(output_dir, f"pipeline_log_{timestamp}.json")
    with open(log_path, "w", encoding="utf-8") as f:
        json.dump(log, f, indent=2, ensure_ascii=False)
    print(f"   📋 日志: {log_path}")


def main():
    parser = argparse.ArgumentParser(
        description="SVC 智能视频剪辑引擎 / Smart Video Editor Engine"
    )
    parser.add_argument("--input", "-i", required=True,
                        help="输入视频文件路径 / Input video file path")
    parser.add_argument("--output", "-o", default="./video_output",
                        help="输出目录 / Output directory (default: ./video_output)")
    parser.add_argument("--dry-run", action="store_true",
                        help="仅检查环境，不执行 / Check environment only")
    parser.add_argument("--check-deps", action="store_true",
                        help="仅检查依赖 / Check dependencies only")

    args = parser.parse_args()

    if args.check_deps:
        print("📋 检查依赖:")
        check_dependencies()
        return

    full_pipeline(args.input, args.output, dry_run=args.dry_run)


if __name__ == "__main__":
    main()
