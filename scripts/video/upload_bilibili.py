#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
B站视频自动上传器 / Bilibili Video Auto-Uploader
=================================================
基准版本: 新建文件 / Base version: New file

功能说明 / Description:
- 通过 bilibili-api-python 自动上传视频到B站
- 支持 Cookie 认证登录
- 自动填充标题、简介、标签、分区
- 支持 dry-run 测试模式

依赖 / Dependencies:
- bilibili-api-python>=17.0

修改记录 / Changelog:
- [2026-03-12] 初始版本创建 / Initial version created
"""

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path
from datetime import datetime

SCRIPT_DIR = Path(__file__).parent
CONFIG_DIR = SCRIPT_DIR.parent


def load_config():
    """加载配置 / Load config"""
    config_path = CONFIG_DIR / "config.yaml"
    if not config_path.exists():
        config_path = CONFIG_DIR / "config.yaml.template"
    
    if config_path.exists():
        try:
            import yaml
            with open(config_path, "r", encoding="utf-8") as f:
                return yaml.safe_load(f)
        except ImportError:
            print("  ⚠️  pyyaml 未安装, 使用默认配置")
    
    return {
        "bilibili": {
            "tid": 95,  # 数码→软件分享 / Digital→Software sharing
            "tags": ["VS Code", "远程开发", "AI编程", "SSH", "开发工具"],
        }
    }


def get_default_video_meta(video_name: str) -> dict:
    """
    获取默认的视频元数据 / Get default video metadata
    """
    timestamp = datetime.now().strftime("%Y-%m-%d")
    
    return {
        "title": f"SVC - 让 AI 编程助手同时看到所有服务器 | VS Code 多服务器管理神器",
        "desc": (
            f"SVC (Server Virtual Connection) 是一个 VS Code 扩展，"
            f"它可以同时将多台远程服务器挂载到本地工作区，"
            f"让 AI 编程助手（Copilot/Cursor 等）拥有跨服务器的全局视野。\n\n"
            f"🔥 核心功能：\n"
            f"• 同时连接多台远程服务器\n"
            f"• 所有服务器文件对 AI 可见\n"
            f"• 内置 SSH 终端 + tmux 管理\n"
            f"• 零外部依赖，跨平台\n\n"
            f"📥 下载：github.com/2667741708/svc-vscode-extension\n\n"
            f"#VSCode #远程开发 #AI编程 #SSH #科研工具"
        ),
        "tags": ["VS Code", "远程开发", "AI编程", "SSH", "开发工具",
                 "多服务器", "科研工具", "深度学习"],
        "tid": 95,  # 科技→软件分享
    }


async def upload_video(video_path: str, meta: dict = None,
                       credential_path: str = None, dry_run: bool = False):
    """
    上传视频到B站 / Upload video to Bilibili

    Args:
        video_path: 视频文件路径
        meta: 视频元数据 (标题、简介、标签等)
        credential_path: Cookie 凭证文件路径
        dry_run: 是否为测试模式
    """
    if meta is None:
        meta = get_default_video_meta(os.path.basename(video_path))

    print("=" * 60)
    print("📺 SVC B站视频自动上传器")
    print("   Bilibili Video Auto-Uploader")
    print("=" * 60)
    print()

    print(f"📂 视频文件: {video_path}")
    if os.path.exists(video_path):
        size_mb = os.path.getsize(video_path) / 1024 / 1024
        print(f"   大小: {size_mb:.1f} MB")
    print(f"📝 标题: {meta['title']}")
    print(f"🏷️  标签: {', '.join(meta.get('tags', []))}")
    print(f"📂 分区ID: {meta.get('tid', 95)}")
    print()

    if dry_run:
        print("🏃 DRY RUN 模式 — 不会实际上传")
        print()
        
        # 检查依赖 / Check dependencies
        print("📋 检查依赖:")
        try:
            import bilibili_api
            print(f"  ✅ bilibili-api: 已安装")
        except ImportError:
            print(f"  ❌ bilibili-api: 未安装 → pip install bilibili-api-python")
        
        # 检查凭证 / Check credentials
        if credential_path and os.path.exists(credential_path):
            print(f"  ✅ 凭证文件: {credential_path}")
        else:
            print(f"  ⚠️  凭证文件未配置或不存在")
            print(f"     需要先通过浏览器登录B站，导出 Cookie")
            print(f"     推荐使用 bilibili-api 的二维码登录方式")
        
        # 检查视频文件 / Check video file
        if os.path.exists(video_path):
            print(f"  ✅ 视频文件: 存在 ({size_mb:.1f} MB)")
        else:
            print(f"  ❌ 视频文件: 不存在")
        
        print()
        print("📋 上传配置预览:")
        print(f"   标题: {meta['title']}")
        print(f"   简介: {meta['desc'][:100]}...")
        print(f"   标签: {meta.get('tags', [])}")
        print(f"   分区: {meta.get('tid', 95)}")
        print()
        print("✅ Dry run 完成")
        return

    # 实际上传流程 / Actual upload flow
    try:
        from bilibili_api import video_uploader, Credential
    except ImportError:
        print("❌ 请先安装: pip install bilibili-api-python")
        return

    # 加载凭证 / Load credentials
    if credential_path and os.path.exists(credential_path):
        with open(credential_path, "r") as f:
            cred_data = json.load(f)
        credential = Credential(
            sessdata=cred_data.get("sessdata", ""),
            bili_jct=cred_data.get("bili_jct", ""),
            buvid3=cred_data.get("buvid3", ""),
            dedeuserid=cred_data.get("dedeuserid", ""),
        )
    else:
        print("❌ 需要提供 B站登录凭证文件")
        print("   请创建 JSON 文件包含: sessdata, bili_jct, buvid3, dedeuserid")
        print("   或使用 bilibili-api 的二维码登录获取")
        return

    # 构建上传配置 / Build upload config
    print("📤 开始上传...")
    
    page = video_uploader.VideoUploadPage(
        path=video_path,
        title=meta["title"],
        description=meta.get("desc", ""),
    )

    uploader = video_uploader.VideoUploader(
        pages=[page],
        meta={
            "title": meta["title"],
            "desc": meta.get("desc", ""),
            "tid": meta.get("tid", 95),
            "tag": ",".join(meta.get("tags", [])),
            "copyright": 1,  # 1=自制 / original
        },
        credential=credential,
    )

    # 上传回调 / Upload callbacks
    @uploader.on("__ALL__")
    async def on_event(data):
        print(f"  📊 {data}")

    result = await uploader.start()
    
    print()
    print("=" * 60)
    print("✅ 上传完成！")
    if result:
        print(f"   🔗 视频ID: {result}")
    print("=" * 60)

    # 保存上传日志 / Save upload log
    log = {
        "timestamp": datetime.now().isoformat(),
        "video_path": video_path,
        "meta": meta,
        "result": str(result),
    }
    log_path = os.path.join(os.path.dirname(video_path) or ".",
                            f"upload_log_{datetime.now().strftime('%Y%m%d_%H%M%S')}.json")
    with open(log_path, "w", encoding="utf-8") as f:
        json.dump(log, f, indent=2, ensure_ascii=False)
    print(f"   📋 日志: {log_path}")


def main():
    parser = argparse.ArgumentParser(
        description="SVC B站视频自动上传器 / Bilibili Auto-Uploader"
    )
    parser.add_argument("--input", "-i",
                        help="视频文件路径 / Video file path")
    parser.add_argument("--title", "-t",
                        help="视频标题 / Video title")
    parser.add_argument("--credential", "-c",
                        help="B站凭证 JSON 文件 / Bilibili credential file")
    parser.add_argument("--dry-run", action="store_true",
                        help="测试模式 / Dry run mode")
    parser.add_argument("--login", action="store_true",
                        help="通过二维码登录获取凭证 / QR code login")

    args = parser.parse_args()

    if args.login:
        print("🔐 B站二维码登录（获取凭证）")
        print("   请安装 bilibili-api-python 后使用内置登录功能")
        print("   pip install bilibili-api-python")
        print("   参考: https://nemo2011.github.io/bilibili-api/")
        return

    if not args.input:
        if args.dry_run:
            args.input = "test.mp4"
        else:
            parser.error("请指定视频文件: --input <path>")

    meta = get_default_video_meta(os.path.basename(args.input))
    if args.title:
        meta["title"] = args.title

    asyncio.run(upload_video(
        args.input, meta,
        credential_path=args.credential,
        dry_run=args.dry_run
    ))


if __name__ == "__main__":
    main()
