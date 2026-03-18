#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
博客内容自动生成引擎 / Blog Content Auto-Generator Engine
=======================================================
基准版本: 新建文件 / Base version: New file

功能说明 / Description:
- 从插件的 package.json, README.md, CHANGELOG_修改记录.md 自动提取信息
- 生成三类博文: 产品介绍篇、安装教程篇、版本更新篇
- 输出 Markdown 和 HTML 格式到 blog_output/ 目录

修改记录 / Changelog:
- [2026-03-12] 初始版本创建 / Initial version created
"""

import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

# 项目根目录 / Project root directory
SCRIPT_DIR = Path(__file__).parent
PROJECT_ROOT = SCRIPT_DIR.parent
OUTPUT_DIR = PROJECT_ROOT / "blog_output"


def load_package_json() -> dict:
    """加载 package.json / Load package.json"""
    pkg_path = PROJECT_ROOT / "package.json"
    with open(pkg_path, "r", encoding="utf-8") as f:
        return json.load(f)


def load_readme() -> str:
    """加载 README.md / Load README.md"""
    readme_path = PROJECT_ROOT / "README.md"
    with open(readme_path, "r", encoding="utf-8") as f:
        return f.read()


def load_changelog() -> str:
    """加载 CHANGELOG / Load CHANGELOG"""
    changelog_path = PROJECT_ROOT / "CHANGELOG_修改记录.md"
    with open(changelog_path, "r", encoding="utf-8") as f:
        return f.read()


def markdown_to_html(md_content: str) -> str:
    """Markdown 转 HTML (简易版) / Simple Markdown to HTML conversion"""
    try:
        import markdown
        return markdown.markdown(md_content, extensions=['tables', 'fenced_code'])
    except ImportError:
        # 简易 Markdown → HTML 转换 / Fallback simple conversion
        html = md_content
        # 标题 / Headers
        html = re.sub(r'^### (.+)$', r'<h3>\1</h3>', html, flags=re.MULTILINE)
        html = re.sub(r'^## (.+)$', r'<h2>\1</h2>', html, flags=re.MULTILINE)
        html = re.sub(r'^# (.+)$', r'<h1>\1</h1>', html, flags=re.MULTILINE)
        # 粗体 / Bold
        html = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', html)
        # 代码块 / Code blocks
        html = re.sub(r'`([^`]+)`', r'<code>\1</code>', html)
        # 段落 / Paragraphs
        html = re.sub(r'\n\n', '</p><p>', html)
        html = f'<p>{html}</p>'
        return html


def generate_product_intro(pkg: dict, readme: str) -> str:
    """
    生成产品介绍篇 / Generate product introduction article
    主要面向 CSDN / 知乎 / 掘金
    """
    name = pkg.get("displayName", pkg.get("name", "SVC"))
    version = pkg.get("version", "0.0.0")
    description = pkg.get("description", "")
    keywords = pkg.get("keywords", [])
    repo_url = pkg.get("repository", {}).get("url", "")

    # 从 README 提取核心价值段落 / Extract core value section from README
    core_value = ""
    features = ""
    architecture = ""

    sections = re.split(r'^## ', readme, flags=re.MULTILINE)
    for section in sections:
        if '核心价值' in section:
            core_value = section.strip()
        elif '主要特性' in section:
            features = section.strip()
        elif '技术架构' in section:
            architecture = section.strip()

    today = datetime.now().strftime("%Y-%m-%d")

    article = f"""# {name} — AI 时代的多服务器上下文管理神器

> **一行不改，多机联动，让 AI 编程助手拥有全局视野**

![SVC](https://img.shields.io/badge/VS%20Code-Extension-blue?logo=visualstudiocode) ![Version](https://img.shields.io/badge/version-{version}-green) ![License](https://img.shields.io/badge/License-MIT-yellow)

## 📌 你遇到过这些痛点吗？

作为科研人员或工程开发者，你是否经常遇到：

- 🔴 多台 GPU 服务器上跑着不同的实验，每次需要在不同的 VS Code 窗口间反复切换
- 🔴 AI 编程助手（Copilot、Cursor）只能看到当前连接的那一台服务器的文件
- 🔴 想让 AI 同时参考多台机器上的代码和日志，但做不到
- 🔴 手动在终端间 `scp` 文件、比对日志，上下文全靠脑子记

**如果你点了两个以上的头，SVC 就是你需要的工具。**

## 🧠 SVC 是什么？

**SVC (Server Virtual Connection)** 是一个 VS Code 扩展，它可以：

**同时将多台远程服务器的文件系统挂载到你的本地工作区**，以 `svc://` 虚拟文件系统的形式呈现。

这意味着：
- ✅ 你的 AI 编程助手现在能同时读取**所有服务器**上的文件
- ✅ 一个窗口管理所有远程节点，不再切换
- ✅ 零外部依赖，不需要安装 FUSE、WinFsp 或任何系统级工具
- ✅ 跨平台（Windows / macOS / Linux）开箱即用

## 🤔 和 Remote-SSH 有什么区别？

| 特性 | Remote-SSH (官方) | SVC |
|------|-----------------|-----|
| 同时连接多台服务器 | ❌ 一次只能连一台 | ✅ 同时挂载任意数量 |
| AI 全局上下文 | ❌ 只能看当前服务器 | ✅ 所有服务器文件对 AI 可见 |
| 切换服务器 | 需要断开重连 | 侧栏一键切换 |
| 系统依赖 | 需要在远程安装 vscode-server | 零依赖 |
| 资源占用 | 在远程服务器运行完整 VS Code | 仅 SFTP 连接，极轻量 |

## ✨ {features if features else "主要特性"}

{core_value if core_value else ""}

## {architecture if architecture else ""}

## 🚀 快速开始

1. 在 VS Code 扩展商店搜索 **SVC** 或手动安装 `.vsix` 文件
2. 左侧 Activity Bar 点击 SVC 图标
3. 添加你的远程服务器（支持密码和 SSH 密钥）
4. 选择要挂载的远程目录
5. 完成！现在所有远程文件都以 `svc://` 形式出现在资源管理器中

## 📥 安装方式

```bash
# 从 GitHub Release 下载最新 .vsix
# 然后在 VS Code 中: 扩展 → ... → 从 VSIX 安装
```

**GitHub**: {repo_url.replace('.git', '') if repo_url else 'https://github.com/2667741708/svc-vscode-extension'}

## 🏷️ 标签

{' '.join(['#' + kw for kw in keywords])} #VSCode扩展 #远程开发 #AI编程 #多服务器管理 #科研工具

---

*发布于 {today} | 版本 {version} | MIT License*
"""
    return article


def generate_tutorial(pkg: dict) -> str:
    """
    生成安装使用教程篇 / Generate installation tutorial article
    """
    name = pkg.get("displayName", "SVC")
    version = pkg.get("version", "0.0.0")
    repo_url = pkg.get("repository", {}).get("url", "").replace('.git', '')

    article = f"""# 【保姆级教程】{name} 安装与使用指南

> 5 分钟让你的 AI 编程助手同时看到所有服务器的文件

## 📋 前置条件

- VS Code 1.80.0 或更高版本
- 至少一台可通过 SSH 连接的远程服务器
- SSH 密钥或密码认证

## 📥 第一步：安装扩展

### 方式一：从 VSIX 文件安装（推荐）

1. 前往 [GitHub Release 页面]({repo_url}/releases) 下载最新的 `.vsix` 文件
2. 打开 VS Code
3. 按 `Ctrl+Shift+P` 打开命令面板
4. 输入 `Extensions: Install from VSIX...`
5. 选择下载的 `.vsix` 文件
6. 重启 VS Code

### 方式二：从源码构建

```bash
git clone {repo_url}.git
cd plugin_fuse
npm install
npm run compile
# 然后在 VS Code 中按 F5 启动调试
```

## 🖥️ 第二步：添加服务器

1. 打开 VS Code，左侧 Activity Bar 找到 **SVC 远程服务器** 图标
2. 点击顶部的 **+** 按钮添加服务器
3. 填写服务器信息：
   - **主机名/IP**: 比如 `192.168.1.100`
   - **端口**: 默认 `22`
   - **用户名**: 你的 SSH 用户名
   - **认证方式**: 密码或 SSH 私钥路径
4. 点击保存

💡 **快捷方式**：如果你已有 `~/.ssh/config`，可以直接点击 **"从 SSH Config 导入"**，一键导入所有已配置的服务器！

## 📁 第三步：连接并挂载

1. 在服务器列表中，点击目标服务器旁的 **🔌 连接** 按钮
2. 弹出远程文件夹浏览器，选择你要挂载的目录（比如 `/home/user/project`）
3. 点击确定
4. 文件将以 `svc://服务器名/路径` 的形式出现在左侧资源管理器中

**🔁 可以同时连接多台服务器！** 重复上述步骤添加更多服务器即可。

## 🖥️ 第四步：使用 SSH 终端

1. 在服务器列表中，点击服务器旁的 **终端** 图标
2. 自动打开一个 SSH 终端，直接在远程服务器上执行命令

💡 还支持 **tmux 会话管理**：
- 创建新 tmux 会话
- 附加到已有 tmux 会话
- 重命名/删除 tmux 会话

## 🧠 第五步：让 AI 看到所有服务器

挂载完成后，你的 AI 编程助手（Copilot、Cursor、Gemini 等）可以：

- 直接读取 `svc://` 路径下的所有文件
- 跨服务器引用函数和类定义
- 同时分析多台服务器上的日志
- 自动关联不同服务器上的相关代码

**无需任何额外配置，挂载即可用！**

## ❓ 常见问题

### Q: 和 Remote-SSH 冲突吗？
**A**: 不冲突。SVC 可以和 Remote-SSH 同时使用，互不影响。

### Q: 支持 Windows 吗？
**A**: 完全支持 Windows / macOS / Linux，零外部依赖。

### Q: 文件修改会保存到远程吗？
**A**: 是的，编辑后保存会通过 SFTP 实时写回远程服务器。

---

*版本 {version} | [GitHub]({repo_url}) | MIT License*
"""
    return article


def generate_changelog_post(pkg: dict, changelog: str) -> str:
    """
    生成版本更新篇 / Generate version update article
    """
    name = pkg.get("displayName", "SVC")
    version = pkg.get("version", "0.0.0")
    today = datetime.now().strftime("%Y-%m-%d")

    article = f"""# {name} v{version} 更新日志 — 持续进化中

> 每一次更新，都让你的多服务器开发体验更流畅

## 🗓️ 完整更新记录

{changelog}

---

## 📥 更新方式

1. 下载最新版本 `.vsix` 文件
2. VS Code 中: `Ctrl+Shift+P` → `Extensions: Install from VSIX...`
3. 选择新版本文件，VS Code 会自动更新

## ⭐ 支持项目

如果 SVC 对你有帮助，欢迎：
- 🌟 在 [GitHub](https://github.com/2667741708/svc-vscode-extension) 上 Star
- 🐛 提交 Issue 反馈
- 📢 分享给你的同事和同学

---

*更新于 {today}*
"""
    return article


def save_article(name: str, content: str, subdir: str = ""):
    """
    保存文章到 blog_output 目录 / Save article to blog_output directory
    同时生成 Markdown 和 HTML 版本
    """
    output_path = OUTPUT_DIR / subdir if subdir else OUTPUT_DIR
    output_path.mkdir(parents=True, exist_ok=True)

    # 保存 Markdown / Save Markdown
    md_path = output_path / f"{name}.md"
    with open(md_path, "w", encoding="utf-8") as f:
        f.write(content)
    print(f"  ✅ Markdown: {md_path}")

    # 保存 HTML / Save HTML
    html_content = markdown_to_html(content)
    html_full = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>{name}</title>
    <style>
        body {{ font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; line-height: 1.8; color: #333; }}
        h1 {{ color: #1a73e8; }}
        h2 {{ color: #333; border-bottom: 2px solid #eee; padding-bottom: 8px; }}
        code {{ background: #f4f4f4; padding: 2px 6px; border-radius: 4px; font-size: 0.9em; }}
        pre {{ background: #1e1e1e; color: #d4d4d4; padding: 16px; border-radius: 8px; overflow-x: auto; }}
        table {{ border-collapse: collapse; width: 100%; }}
        th, td {{ border: 1px solid #ddd; padding: 10px; text-align: left; }}
        th {{ background: #f8f9fa; }}
        blockquote {{ border-left: 4px solid #1a73e8; padding-left: 16px; color: #555; margin: 16px 0; }}
        img {{ max-width: 100%; }}
    </style>
</head>
<body>
{html_content}
</body>
</html>"""
    html_path = output_path / f"{name}.html"
    with open(html_path, "w", encoding="utf-8") as f:
        f.write(html_full)
    print(f"  ✅ HTML: {html_path}")


def main():
    """主入口 / Main entry point"""
    print("=" * 60)
    print("🚀 SVC 博客内容自动生成引擎")
    print("   Blog Content Auto-Generator Engine")
    print("=" * 60)
    print()

    # 加载数据 / Load data
    print("📖 加载项目数据...")
    pkg = load_package_json()
    readme = load_readme()
    changelog = load_changelog()
    print(f"  ✅ 插件: {pkg.get('displayName')} v{pkg.get('version')}")
    print()

    # 生成文章 / Generate articles
    print("📝 生成博客文章...")

    # 1. 产品介绍 / Product introduction
    print("\n1️⃣  产品介绍篇")
    intro = generate_product_intro(pkg, readme)
    save_article("01_product_intro", intro)

    # 2. 安装教程 / Tutorial
    print("\n2️⃣  安装使用教程篇")
    tutorial = generate_tutorial(pkg)
    save_article("02_tutorial", tutorial)

    # 3. 版本更新 / Changelog
    print("\n3️⃣  版本更新篇")
    changelog_post = generate_changelog_post(pkg, changelog)
    save_article("03_changelog", changelog_post)

    print("\n" + "=" * 60)
    print(f"✅ 完成！所有文章已保存到: {OUTPUT_DIR}")
    print(f"   共生成 3 篇文章 × 2 格式 = 6 个文件")
    print("=" * 60)

    # 列出生成的文件 / List generated files
    print("\n📂 生成的文件列表:")
    for f in sorted(OUTPUT_DIR.rglob("*")):
        if f.is_file():
            size_kb = f.stat().st_size / 1024
            print(f"  📄 {f.relative_to(PROJECT_ROOT)} ({size_kb:.1f} KB)")


if __name__ == "__main__":
    main()
