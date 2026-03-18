#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
多平台内容适配器 / Multi-Platform Content Adapter
================================================
基准版本: 新建文件 / Base version: New file

功能说明 / Description:
- 将生成的通用 Markdown 博文适配为各平台专用格式
- 支持: CSDN, 掘金, 知乎, 小红书, 博客园
- 小红书特殊处理: 生成精简图文笔记 (≤1000字 + 标签)

修改记录 / Changelog:
- [2026-03-12] 初始版本创建 / Initial version created
"""

import os
import re
from pathlib import Path
from datetime import datetime

SCRIPT_DIR = Path(__file__).parent
PROJECT_ROOT = SCRIPT_DIR.parent
OUTPUT_DIR = PROJECT_ROOT / "blog_output"


def adapt_csdn(md_content: str, title: str) -> str:
    """
    CSDN 适配 / Adapt for CSDN
    - 添加 CSDN 自定义分类头
    - 保留完整 Markdown (CSDN 原生支持)
    """
    header = f"""---
title: {title}
categories: [开发工具, VS Code扩展]
tags: [VS Code, SSH, 远程开发, AI编程, 多服务器]
description: SVC - 同时挂载多台远程服务器的 VS Code 扩展，让 AI 编程助手拥有全局视野
---

"""
    return header + md_content


def adapt_juejin(md_content: str, title: str) -> str:
    """
    掘金适配 / Adapt for Juejin
    - 掘金使用 Markdown，但有自己的 frontmatter 偏好
    - 添加掘金分类标签
    """
    header = f"""---
theme: smartblue
highlight: vs2015
---

"""
    # 掘金在文章末尾喜欢加互动引导 / Add engagement footer for Juejin
    footer = """

---

> 💬 **欢迎留言交流！** 如果这篇文章对你有帮助，请点个赞 👍 收藏 ⭐ 关注 ➕
> 
> 🔗 **项目地址**：[GitHub - SVC](https://github.com/2667741708/svc-vscode-extension)
"""
    return header + md_content + footer


def adapt_zhihu(md_content: str, title: str) -> str:
    """
    知乎适配 / Adapt for Zhihu
    - 知乎 Markdown 支持有限，需简化语法
    - 去除某些不支持的 badge 图片
    - 添加知乎风格的开头引导
    """
    content = md_content
    # 去除 badge 图标 (知乎不好处理) / Remove badges
    content = re.sub(r'!\[.*?\]\(https://img\.shields\.io/.*?\)', '', content)
    # 去除 HTML 标签 / Remove HTML tags
    content = re.sub(r'<[^>]+>', '', content)

    # 知乎风格引导 / Zhihu-style intro
    intro = f"""**{title}**

*本文较长，建议收藏后慢慢看。如果觉得有帮助，欢迎点赞支持 ❤️*

---

"""
    return intro + content


def adapt_xiaohongshu(md_content: str, title: str, pkg_info: dict = None) -> str:
    """
    小红书适配 / Adapt for Xiaohongshu (RED)
    - 精简图文笔记风格 (≤1000字)
    - 大量 emoji + 标签
    - 简短有力的文案
    - 适合配合截图使用
    """
    version = pkg_info.get("version", "0.0.0") if pkg_info else "0.1.6"

    note = f"""✨ 程序员必备神器！一个 VS Code 插件搞定多服务器管理 ✨

🔥 还在多个窗口间反复切换服务器？
🔥 还在手动 scp 传文件、肉眼比对日志？
🔥 AI 编程助手只能看到一台机器的代码？

👉 试试 SVC (Server Virtual Connection)！

💡 它能做什么：
📌 同时连接多台远程服务器，一个窗口全看到
📌 所有服务器的文件自动对 AI 可见（Copilot/Cursor 等）
📌 内置 SSH 终端 + tmux 会话管理
📌 零依赖安装，Win/Mac/Linux 通吃
📌 科研 & 开发双场景，真正打破信息孤岛

🆚 和 Remote-SSH 的区别：
✅ Remote-SSH 一次只连一台 → SVC 同时连 N 台
✅ AI 只看到当前服务器 → SVC 让 AI 看到所有服务器
✅ 切换需要断开重连 → SVC 侧栏一键切换

🎯 特别适合：
• 深度学习多 GPU 实验管理
• 分布式系统开发调试
• 跨服务器日志分析
• 科研数据跨节点比对

📥 安装方式：
VS Code 扩展商店搜 "SVC" 或 GitHub 下载 .vsix 文件

🔗 GitHub: github.com/2667741708/svc-vscode-extension

---

#VSCode #程序员 #远程开发 #AI编程 #开发工具 #效率工具 
#SSH #服务器管理 #深度学习 #科研工具 #多服务器 
#码农日常 #程序员必备 #开源项目 #生产力工具
"""
    return note


def adapt_segmentfault(md_content: str, title: str) -> str:
    """
    思否(SegmentFault)适配 / Adapt for SegmentFault
    - 标准 Markdown，加标签
    """
    header = f"""<!--
标签: VS Code, 远程开发, SSH, AI编程, 开发工具
-->

"""
    return header + md_content


def process_all_articles():
    """
    处理所有已生成的文章，为每个平台生成适配版本
    Process all generated articles and create platform-specific versions
    """
    print("=" * 60)
    print("🔄 多平台内容适配器")
    print("   Multi-Platform Content Adapter")
    print("=" * 60)
    print()

    # 加载 package.json 获取插件信息 / Load package info
    import json
    pkg_path = PROJECT_ROOT / "package.json"
    with open(pkg_path, "r", encoding="utf-8") as f:
        pkg = json.load(f)

    # 查找所有已生成的 Markdown 文章 / Find all generated Markdown articles
    md_files = sorted(OUTPUT_DIR.glob("*.md"))
    if not md_files:
        print("⚠️  blog_output/ 中没有找到 Markdown 文件")
        print("   请先运行 blog_generator.py 生成文章")
        return

    platforms = {
        "csdn": ("CSDN", adapt_csdn),
        "juejin": ("掘金", adapt_juejin),
        "zhihu": ("知乎", adapt_zhihu),
        "xiaohongshu": ("小红书", None),  # 特殊处理 / Special handling
        "segmentfault": ("思否", adapt_segmentfault),
    }

    for md_file in md_files:
        article_name = md_file.stem
        content = md_file.read_text(encoding="utf-8")

        # 提取标题 / Extract title
        title_match = re.search(r'^# (.+)$', content, re.MULTILINE)
        title = title_match.group(1) if title_match else article_name

        print(f"\n📄 处理: {article_name}")

        for platform_id, (platform_name, adapter_func) in platforms.items():
            platform_dir = OUTPUT_DIR / platform_id
            platform_dir.mkdir(parents=True, exist_ok=True)

            if platform_id == "xiaohongshu":
                # 小红书只对产品介绍生成笔记 / Only generate XHS note for product intro
                if "intro" in article_name:
                    adapted = adapt_xiaohongshu(content, title, pkg)
                    out_path = platform_dir / f"{article_name}_笔记.md"
                    out_path.write_text(adapted, encoding="utf-8")
                    print(f"  ✅ {platform_name}: {out_path.name}")
            else:
                adapted = adapter_func(content, title)
                out_path = platform_dir / f"{article_name}.md"
                out_path.write_text(adapted, encoding="utf-8")
                print(f"  ✅ {platform_name}: {out_path.name}")

    # 额外生成小红书系列笔记 / Generate additional XHS notes
    print("\n📱 生成小红书附加图文笔记...")
    xhs_dir = OUTPUT_DIR / "xiaohongshu"
    xhs_dir.mkdir(parents=True, exist_ok=True)

    # 功能亮点系列笔记 / Feature highlight notes
    xhs_feature_note = """🎯 科研人专属！这个 VS Code 插件解决了我多年的痛点

做深度学习的同学看过来 👀

以前跑实验：
❌ 服务器A训练、服务器B测试、服务器C存数据
❌ 三个 VS Code 窗口来回切
❌ AI 助手只能看到一台机器的代码
❌ 对比日志要手动 scp + diff

现在用 SVC：
✅ 一个窗口挂载所有服务器
✅ AI 同时看到所有节点的代码和日志
✅ 内置 tmux 管理，实验再也不怕断连
✅ 零配置，装上就用

真的是科研效率神器 🚀

评论区告诉我你管理几台服务器？👇

#深度学习 #科研日常 #AI训练 #GPU服务器 #程序员 
#效率工具 #VSCode #研究生日常 #博士日常
"""
    (xhs_dir / "02_feature_highlight_笔记.md").write_text(xhs_feature_note, encoding="utf-8")
    print("  ✅ 小红书: 02_feature_highlight_笔记.md")

    print("\n" + "=" * 60)
    print("✅ 所有平台适配完成！")
    print()

    # 汇总 / Summary
    print("📊 生成文件汇总:")
    for platform_id, (platform_name, _) in platforms.items():
        platform_dir = OUTPUT_DIR / platform_id
        if platform_dir.exists():
            files = list(platform_dir.glob("*.md"))
            print(f"  📁 {platform_name} ({platform_id}/): {len(files)} 个文件")
            for f in files:
                print(f"      📄 {f.name}")


if __name__ == "__main__":
    process_all_articles()
