#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AI 自动字幕生成器 / AI Auto-Subtitle Generator
===============================================
基准版本: 新建文件 / Base version: New file

功能说明 / Description:
- 使用 OpenAI Whisper 本地模型进行语音识别
- FFmpeg 提取音轨 → Whisper 转录 → SRT 字幕生成
- 支持中英文双语字幕
- 可选: MoviePy 烧录硬字幕到视频

依赖 / Dependencies:
- openai-whisper>=20231117
- ffmpeg (系统安装)

修改记录 / Changelog:
- [2026-03-12] 初始版本创建 / Initial version created
"""

import argparse
import os
import subprocess
import sys
from datetime import timedelta
from pathlib import Path


def extract_audio(video_path: str, audio_path: str) -> str:
    """
    FFmpeg 提取音轨 / Extract audio track with FFmpeg
    """
    cmd = [
        "ffmpeg", "-y",
        "-i", video_path,
        "-vn",  # 不要视频 / No video
        "-acodec", "pcm_s16le",
        "-ar", "16000",  # Whisper 推荐采样率 / Whisper recommended sample rate
        "-ac", "1",  # 单声道 / Mono
        audio_path
    ]

    print(f"  🎤 提取音轨: {os.path.basename(video_path)}")
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"  ❌ 音轨提取失败: {result.stderr[-200:]}")
        return None

    print(f"  ✅ 音轨已保存: {audio_path}")
    return audio_path


def transcribe_with_whisper(audio_path: str, model_name: str = "medium",
                            language: str = "zh") -> dict:
    """
    使用 Whisper 进行语音转录 / Transcribe with Whisper
    
    Args:
        audio_path: 音频文件路径
        model_name: 模型大小 (tiny/base/small/medium/large)
        language: 语言代码 (zh=中文, en=英文)
    
    Returns:
        Whisper 转录结果 (含 segments 和时间戳)
    """
    try:
        import whisper
    except ImportError:
        print("  ❌ Whisper 未安装! 请运行: pip install openai-whisper")
        return None

    print(f"  🧠 加载 Whisper 模型: {model_name}")
    model = whisper.load_model(model_name)

    print(f"  🔊 开始转录 (语言: {language})...")
    result = model.transcribe(
        audio_path,
        language=language,
        verbose=False,
        word_timestamps=True
    )

    print(f"  ✅ 转录完成: {len(result['segments'])} 个片段")
    return result


def format_timestamp_srt(seconds: float) -> str:
    """
    格式化时间戳为 SRT 格式 / Format timestamp for SRT
    00:01:23,456
    """
    td = timedelta(seconds=seconds)
    total_seconds = int(td.total_seconds())
    hours = total_seconds // 3600
    minutes = (total_seconds % 3600) // 60
    secs = total_seconds % 60
    millis = int((seconds - int(seconds)) * 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def generate_srt(segments: list, output_path: str) -> str:
    """
    从 Whisper segments 生成 SRT 字幕文件
    Generate SRT subtitle file from Whisper segments
    """
    srt_content = []
    for i, seg in enumerate(segments, 1):
        start = format_timestamp_srt(seg["start"])
        end = format_timestamp_srt(seg["end"])
        text = seg["text"].strip()

        srt_content.append(f"{i}")
        srt_content.append(f"{start} --> {end}")
        srt_content.append(text)
        srt_content.append("")  # 空行分隔 / Blank line separator

    srt_text = "\n".join(srt_content)

    with open(output_path, "w", encoding="utf-8") as f:
        f.write(srt_text)

    print(f"  ✅ SRT 字幕已保存: {output_path}")
    return output_path


def burn_subtitles(video_path: str, srt_path: str, output_path: str,
                   font_size: int = 24, font_name: str = "Noto Sans CJK SC",
                   margin_v: int = 30) -> str:
    """
    FFmpeg 烧录硬字幕到视频 / Burn hard subtitles into video with FFmpeg
    
    使用 FFmpeg subtitles filter 而不是 MoviePy，兼容性更好
    """
    # 需要转义 SRT 路径中的特殊字符 / Escape special chars in SRT path
    srt_escaped = srt_path.replace("\\", "/").replace(":", "\\:")

    cmd = [
        "ffmpeg", "-y",
        "-i", video_path,
        "-vf", (f"subtitles='{srt_escaped}'"
                f":force_style='Fontsize={font_size},"
                f"FontName={font_name},"
                f"PrimaryColour=&H00FFFFFF,"
                f"OutlineColour=&H00000000,"
                f"Outline=2,"
                f"MarginV={margin_v},"
                f"Alignment=2'"),
        "-c:v", "libx264",
        "-preset", "medium",
        "-crf", "23",
        "-c:a", "copy",
        output_path
    ]

    print(f"  🔤 烧录字幕到视频...")
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"  ⚠️  FFmpeg 字幕烧录失败，尝试备选方案...")
        print(f"     错误: {result.stderr[-200:]}")
        # 备选方案: 不烧录字幕，只生成 SRT 文件 / Fallback: just keep SRT
        return None

    print(f"  ✅ 带字幕视频: {output_path}")
    return output_path


def subtitle_pipeline(video_path: str, output_dir: str = None,
                      model: str = "medium", language: str = "zh",
                      burn: bool = False, dry_run: bool = False):
    """
    完整字幕流水线 / Full subtitle pipeline
    1. 提取音轨 → 2. Whisper 转录 → 3. 生成 SRT → 4. (可选)烧录字幕
    """
    print("=" * 60)
    print("🎤 SVC 视频 AI 自动字幕生成器")
    print("   AI Auto-Subtitle Generator")
    print("=" * 60)
    print()

    if not os.path.exists(video_path):
        print(f"❌ 视频文件不存在: {video_path}")
        return

    if output_dir is None:
        output_dir = os.path.dirname(video_path) or "."
    os.makedirs(output_dir, exist_ok=True)

    base_name = Path(video_path).stem

    if dry_run:
        print("🏃 DRY RUN 模式")
        print(f"  📂 输入: {video_path}")
        print(f"  🧠 Whisper 模型: {model}")
        print(f"  🌐 语言: {language}")
        print(f"  🔤 烧录字幕: {'是' if burn else '否'}")
        print()

        # 检查依赖 / Check deps
        print("📋 检查依赖:")
        try:
            import whisper
            print(f"  ✅ Whisper: 已安装")
        except ImportError:
            print(f"  ❌ Whisper: 未安装 → pip install openai-whisper")

        try:
            subprocess.run(["ffmpeg", "-version"], capture_output=True)
            print(f"  ✅ FFmpeg: 已安装")
        except FileNotFoundError:
            print(f"  ❌ FFmpeg: 未安装")

        print("\n✅ Dry run 完成")
        return

    # 步骤1: 提取音轨 / Step 1: Extract audio
    print("1️⃣  提取音轨...")
    audio_path = os.path.join(output_dir, f"{base_name}_audio.wav")
    if not extract_audio(video_path, audio_path):
        return

    # 步骤2: Whisper 转录 / Step 2: Transcribe
    print("\n2️⃣  Whisper AI 语音识别...")
    result = transcribe_with_whisper(audio_path, model_name=model, language=language)
    if not result:
        return

    # 打印识别文本预览 / Print text preview
    full_text = result.get("text", "")
    preview = full_text[:200] + "..." if len(full_text) > 200 else full_text
    print(f"  📝 识别文本预览: {preview}")

    # 步骤3: 生成 SRT / Step 3: Generate SRT
    print("\n3️⃣  生成 SRT 字幕文件...")
    srt_path = os.path.join(output_dir, f"{base_name}.srt")
    generate_srt(result["segments"], srt_path)

    # 步骤4: 烧录字幕(可选) / Step 4: Burn subtitles (optional)
    if burn:
        print("\n4️⃣  烧录硬字幕...")
        subtitled_path = os.path.join(output_dir, f"{base_name}_subtitled.mp4")
        burn_subtitles(video_path, srt_path, subtitled_path)

    # 清理临时音频 / Cleanup temp audio
    if os.path.exists(audio_path):
        os.remove(audio_path)

    print("\n" + "=" * 60)
    print("✅ 字幕生成完成！")
    print(f"   📄 SRT 字幕: {srt_path}")
    print("=" * 60)


def main():
    parser = argparse.ArgumentParser(
        description="SVC 视频 AI 自动字幕生成器 / AI Auto-Subtitle Generator"
    )
    parser.add_argument("--input", "-i", required=True,
                        help="输入视频文件 / Input video file")
    parser.add_argument("--output", "-o",
                        help="输出目录 / Output directory")
    parser.add_argument("--model", "-m", default="medium",
                        choices=["tiny", "base", "small", "medium", "large"],
                        help="Whisper 模型大小 / Model size (default: medium)")
    parser.add_argument("--language", "-l", default="zh",
                        help="语言代码 / Language code (default: zh)")
    parser.add_argument("--burn", action="store_true",
                        help="烧录硬字幕到视频 / Burn hard subtitles")
    parser.add_argument("--dry-run", action="store_true",
                        help="仅检查环境 / Check environment only")

    args = parser.parse_args()
    subtitle_pipeline(args.input, args.output, args.model,
                      args.language, args.burn, args.dry_run)


if __name__ == "__main__":
    main()
