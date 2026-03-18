#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
一键编排发布入口 / One-Click Orchestrator
=========================================
基准版本: 新建文件 / Base version: New file

功能说明 / Description:
- 博客: 生成博文 + 平台适配
- 视频: 预处理 → 剪辑 → 字幕 → 包装 → 上传
- 全部: 一键完成所有流程

使用方法 / Usage:
  python publish_all.py blog      # 仅生成博文
  python publish_all.py video     # 仅视频流水线
  python publish_all.py all       # 全部
  python publish_all.py --dry-run # 测试模式

修改记录 / Changelog:
- [2026-03-12] 初始版本创建 / Initial version created
"""

import argparse
import json
import os
import sys
from datetime import datetime
from pathlib import Path

SCRIPT_DIR = Path(__file__).parent
PROJECT_ROOT = SCRIPT_DIR.parent

# 将 scripts 加入 Python 路径 / Add scripts to Python path
sys.path.insert(0, str(SCRIPT_DIR))


def load_config() -> dict:
    """加载配置 / Load config"""
    config_path = SCRIPT_DIR / "config.yaml"
    if not config_path.exists():
        config_path = SCRIPT_DIR / "config.yaml.template"

    if config_path.exists() and config_path.suffix in ('.yaml', '.yml'):
        try:
            import yaml
            with open(config_path, "r", encoding="utf-8") as f:
                return yaml.safe_load(f) or {}
        except ImportError:
            print("  ⚠️  pyyaml 未安装，使用默认配置")

    return {}


def run_blog_pipeline(dry_run: bool = False):
    """
    执行博客内容生成流水线 / Run blog content generation pipeline
    """
    print()
    print("╔══════════════════════════════════════════════════╗")
    print("║  📝 阶段 1: 博客内容生成                         ║")
    print("╚══════════════════════════════════════════════════╝")
    print()

    if dry_run:
        print("🏃 DRY RUN — 检查环境")
        print("  ✅ package.json: 存在" if (PROJECT_ROOT / "package.json").exists() else "  ❌ package.json")
        print("  ✅ README.md: 存在" if (PROJECT_ROOT / "README.md").exists() else "  ❌ README.md")
        print("  ✅ CHANGELOG: 存在" if (PROJECT_ROOT / "CHANGELOG_修改记录.md").exists() else "  ❌ CHANGELOG")
        return True

    # 步骤1: 生成博客 / Step 1: Generate blog posts
    print("━" * 50)
    print("📝 步骤 1.1: 生成博客文章")
    print("━" * 50)
    import blog_generator
    blog_generator.main()

    # 步骤2: 平台适配 / Step 2: Platform adaptation
    print()
    print("━" * 50)
    print("🔄 步骤 1.2: 多平台内容适配")
    print("━" * 50)
    import platform_adapters
    platform_adapters.process_all_articles()

    return True


def run_video_pipeline(video_input: str = None, dry_run: bool = False):
    """
    执行视频处理流水线 / Run video processing pipeline
    """
    print()
    print("╔══════════════════════════════════════════════════╗")
    print("║  🎬 阶段 2: 视频自动化流水线                     ║")
    print("╚══════════════════════════════════════════════════╝")
    print()

    if not video_input:
        print("⚠️  未指定视频文件，跳过视频流水线")
        print("   使用 --video <path> 指定输入视频")
        return False

    output_dir = str(PROJECT_ROOT / "video_output")

    # 步骤1: 智能剪辑 / Step 1: Smart editing
    print("━" * 50)
    print("🎬 步骤 2.1: 智能视频剪辑")
    print("━" * 50)
    from video.auto_editor import full_pipeline
    full_pipeline(video_input, output_dir, dry_run=dry_run)

    if dry_run:
        return True

    # 步骤2: AI 字幕 / Step 2: AI subtitles
    print()
    print("━" * 50)
    print("🎤 步骤 2.2: AI 自动字幕")
    print("━" * 50)
    from video.auto_subtitle import subtitle_pipeline
    # 对剪辑后的B站版视频添加字幕 / Add subtitles to Bilibili version
    bilibili_videos = list(Path(output_dir).glob("SVC_bilibili_*.mp4"))
    if bilibili_videos:
        latest = str(sorted(bilibili_videos)[-1])
        subtitle_pipeline(latest, output_dir, model="medium", language="zh")

    return True


def run_upload_pipeline(video_dir: str = None, credential: str = None,
                        dry_run: bool = False):
    """
    执行上传分发流水线 / Run upload distribution pipeline
    """
    print()
    print("╔══════════════════════════════════════════════════╗")
    print("║  📤 阶段 3: 自动分发                             ║")
    print("╚══════════════════════════════════════════════════╝")
    print()

    if not video_dir:
        video_dir = str(PROJECT_ROOT / "video_output")

    # B站上传 / Bilibili upload
    bilibili_videos = list(Path(video_dir).glob("SVC_bilibili_*.mp4"))
    if bilibili_videos:
        latest = str(sorted(bilibili_videos)[-1])
        print("━" * 50)
        print("📺 步骤 3.1: B站视频上传")
        print("━" * 50)

        import asyncio
        from video.upload_bilibili import upload_video
        asyncio.run(upload_video(latest, credential_path=credential,
                                 dry_run=dry_run))
    else:
        print("  ⚠️  未找到B站版视频，跳过上传")

    # 文字平台发布提示 / Text platform hints
    print()
    print("━" * 50)
    print("📋 步骤 3.2: 文字平台手动发布指引")
    print("━" * 50)
    print()

    blog_dir = PROJECT_ROOT / "blog_output"
    platforms_guide = {
        "csdn": ("CSDN", "https://editor.csdn.net/md/"),
        "juejin": ("掘金", "https://juejin.cn/editor/drafts/new"),
        "zhihu": ("知乎", "https://zhuanlan.zhihu.com/write"),
        "xiaohongshu": ("小红书", "https://creator.xiaohongshu.com/publish/publish"),
        "segmentfault": ("思否", "https://segmentfault.com/write"),
    }

    for platform_id, (name, url) in platforms_guide.items():
        platform_dir = blog_dir / platform_id
        if platform_dir.exists():
            files = list(platform_dir.glob("*.md"))
            if files:
                print(f"  📌 {name}:")
                print(f"     发布链接: {url}")
                print(f"     内容文件:")
                for f in files:
                    print(f"       📄 {f.name}")
                print()

    return True


def print_summary(results: dict):
    """打印总结 / Print summary"""
    print()
    print("╔══════════════════════════════════════════════════╗")
    print("║  📊 执行总结                                     ║")
    print("╚══════════════════════════════════════════════════╝")
    print()

    for step, success in results.items():
        icon = "✅" if success else "⚠️"
        print(f"  {icon} {step}")

    # 列出生成的所有文件 / List all generated files
    print()
    print("📂 生成的文件:")

    blog_dir = PROJECT_ROOT / "blog_output"
    if blog_dir.exists():
        total = 0
        for f in blog_dir.rglob("*"):
            if f.is_file():
                total += 1
        print(f"  📝 博客文件: {total} 个 ({blog_dir})")

    video_dir = PROJECT_ROOT / "video_output"
    if video_dir.exists():
        total = 0
        for f in video_dir.rglob("*"):
            if f.is_file():
                total += 1
        print(f"  🎬 视频文件: {total} 个 ({video_dir})")


def main():
    parser = argparse.ArgumentParser(
        description="SVC 内容分发一键编排 / Content Distribution Orchestrator",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
使用示例 / Usage Examples:
  python publish_all.py blog              # 仅生成博文
  python publish_all.py video -v demo.mp4 # 仅视频流水线
  python publish_all.py all -v demo.mp4   # 全部
  python publish_all.py blog --dry-run    # 测试模式
        """
    )
    parser.add_argument("action", nargs="?", default="blog",
                        choices=["blog", "video", "all"],
                        help="执行动作 / Action (default: blog)")
    parser.add_argument("--video", "-v",
                        help="输入视频文件路径 / Input video path")
    parser.add_argument("--credential", "-c",
                        help="B站凭证文件 / Bilibili credential file")
    parser.add_argument("--dry-run", action="store_true",
                        help="测试模式 / Dry run mode")

    args = parser.parse_args()

    print("=" * 60)
    print("🚀 SVC 内容分发一键编排系统")
    print("   Content Distribution Orchestrator")
    print(f"   {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    print("=" * 60)

    if args.dry_run:
        print("🏃 DRY RUN 模式启动")

    results = {}

    if args.action in ("blog", "all"):
        results["博客内容生成"] = run_blog_pipeline(dry_run=args.dry_run)

    if args.action in ("video", "all"):
        results["视频自动化流水线"] = run_video_pipeline(
            video_input=args.video, dry_run=args.dry_run)
        results["自动分发"] = run_upload_pipeline(
            credential=args.credential, dry_run=args.dry_run)

    print_summary(results)

    print()
    print("=" * 60)
    print("✅ 全部流程执行完毕！")
    print("=" * 60)


if __name__ == "__main__":
    main()
