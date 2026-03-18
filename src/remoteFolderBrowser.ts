// [修改说明 v0.1.9 / Change Note v0.1.9]
// 基准版本：v0.1.8 remoteFolderBrowser.ts (仅使用 QuickPick API)
// 修改内容：完全重写为 Webview Panel 实现。
//   1. browse() 现在创建一个 WebviewPanel 而非调用 showQuickPick
//   2. 通过 postMessage 协议与 HTML 前端通信
//   3. 支持 hover 时动态加载子目录预览（由前端触发 listDir 消息）
//   4. 新增二次确认：用户点击文件夹后可选择"进入"或"选为挂载点"
//   5. 保留原有导航逻辑（历史、后退/前进/上级）
// Baseline: v0.1.8 remoteFolderBrowser.ts (QuickPick only)
// Changes: Full rewrite using Webview Panel.
//   1. browse() now creates a WebviewPanel instead of showQuickPick
//   2. Communication with HTML frontend via postMessage protocol
//   3. Support dynamic preview loading on hover (frontend triggers listDir)
//   4. Added folder action confirm: user can "enter" or "select as mount point"
//   5. Retained original navigation logic (history, back/forward/parent)

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { SFTPConnection } from './sftpClient';

export interface RemoteFile {
    name: string;
    path: string;
    isDirectory: boolean;
    size?: number;
    modifiedTime?: number;
}

export class RemoteFolderBrowser {
    private currentPath: string = '/';
    private recentPaths: string[] = [];
    private dirCache: Map<string, RemoteFile[]> = new Map();

    constructor(
        private sftp: SFTPConnection,
        private remotePath: string = '/',
        recentPaths: string[] = [],
        private extensionUri?: vscode.Uri
    ) {
        this.recentPaths = recentPaths;
        if (this.recentPaths.length > 0 && (remotePath === '/' || remotePath === this.recentPaths[0])) {
            this.currentPath = this.recentPaths[0];
        } else {
            this.currentPath = remotePath;
        }
    }

    async browse(): Promise<string | undefined> {
        // 优先使用 Webview，如果 extensionUri 可用
        if (this.extensionUri) {
            return this.browseWithWebview();
        }
        // 降级：使用 QuickPick（兼容旧调用方式）
        return this.browseWithQuickPick();
    }

    // ── Webview 模式 ──────────────────────────────────
    private async browseWithWebview(): Promise<string | undefined> {
        return new Promise<string | undefined>((resolve) => {
            const panel = vscode.window.createWebviewPanel(
                'svcFolderBrowser',
                '📂 选择远程文件夹',
                vscode.ViewColumn.Active,
                {
                    enableScripts: true,
                    retainContextWhenHidden: true,
                    localResourceRoots: [
                        vscode.Uri.joinPath(this.extensionUri!, 'media')
                    ]
                }
            );

            // 加载 HTML
            const htmlPath = vscode.Uri.joinPath(this.extensionUri!, 'media', 'folderBrowserView.html');
            let htmlContent = fs.readFileSync(htmlPath.fsPath, 'utf-8');

            // 注入 CSP nonce
            const nonce = getNonce();

            panel.webview.html = htmlContent;

            let resolved = false;

            // 初始化：等待 Webview 发送 ready 后再发送
            // (防止 html 加载延迟导致 init 消息丢失)

            // 处理来自 Webview 的消息
            panel.webview.onDidReceiveMessage(async (msg) => {
                switch (msg.type) {
                    case 'ready': {
                        panel.webview.postMessage({
                            type: 'init',
                            currentPath: this.currentPath,
                            recentPaths: this.recentPaths
                        });
                        break;
                    }
                    case 'listDir': {
                        try {
                            // 检查缓存
                            if (this.dirCache.has(msg.path)) {
                                panel.webview.postMessage({
                                    type: 'dirList',
                                    path: msg.path,
                                    files: this.dirCache.get(msg.path)
                                });
                                return;
                            }
                            const files = await this.listDirectory(msg.path);
                            this.dirCache.set(msg.path, files);
                            panel.webview.postMessage({
                                type: 'dirList',
                                path: msg.path,
                                files
                            });
                        } catch (error) {
                            panel.webview.postMessage({
                                type: 'error',
                                message: error instanceof Error ? error.message : String(error)
                            });
                        }
                        break;
                    }
                    case 'selectFolder': {
                        if (!resolved) {
                            resolved = true;
                            panel.dispose();
                            resolve(msg.path);
                        }
                        break;
                    }
                    case 'cancel': {
                        if (!resolved) {
                            resolved = true;
                            panel.dispose();
                            resolve(undefined);
                        }
                        break;
                    }
                }
            });

            // 面板关闭时，如果还没 resolve，则返回 undefined
            panel.onDidDispose(() => {
                if (!resolved) {
                    resolved = true;
                    resolve(undefined);
                }
            });
        });
    }

    // ── QuickPick 降级模式（保留兼容） ────────────────
    private async browseWithQuickPick(): Promise<string | undefined> {
        // eslint-disable-next-line no-constant-condition
        while (true) {
            const items = await this.getQuickPickItems();

            const selected = await vscode.window.showQuickPick(items, {
                placeHolder: `当前路径: ${this.currentPath}`,
                ignoreFocusOut: true
            });

            if (!selected) {
                return undefined;
            }

            if (selected.action === 'select') {
                return this.currentPath;
            } else if (selected.action === 'parent') {
                const parent = this.getParentPath(this.currentPath);
                this.currentPath = parent;
            } else if (selected.action === 'home') {
                this.currentPath = '/';
            } else if (selected.action === 'enter') {
                if (selected.file) {
                    this.currentPath = selected.file.path;
                }
            } else if (selected.action === 'enter_history') {
                if (selected.detail) {
                    this.currentPath = selected.detail;
                }
            }
        }
    }

    private async getQuickPickItems(): Promise<QuickPickItem[]> {
        const items: QuickPickItem[] = [];

        items.push({
            label: '$(check) 选择此文件夹',
            description: this.currentPath,
            action: 'select'
        });

        // 最近访问
        if (this.recentPaths.length > 0) {
            items.push({ label: '最近访问', kind: vscode.QuickPickItemKind.Separator });
            for (const rp of this.recentPaths) {
                if (rp !== this.currentPath) {
                    items.push({
                        label: `$(history) ${rp}`,
                        description: '最近打开过',
                        action: 'enter_history',
                        detail: rp
                    });
                }
            }
        }

        items.push({ label: '导航', kind: vscode.QuickPickItemKind.Separator });

        if (this.currentPath !== '/') {
            items.push({
                label: '$(arrow-up) 上级目录',
                description: this.getParentPath(this.currentPath),
                action: 'parent'
            });
        }

        items.push({
            label: '$(home) 主目录',
            description: '/',
            action: 'home'
        });

        items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

        try {
            const files = await this.listDirectory(this.currentPath);
            const directories = files.filter(f => f.isDirectory);
            const regularFiles = files.filter(f => !f.isDirectory);

            items.push({ label: '📂 子文件夹 — 选中进入', kind: vscode.QuickPickItemKind.Separator });
            for (const dir of directories) {
                items.push({
                    label: `$(folder) ${dir.name}`,
                    description: '→ 点击进入',
                    detail: dir.path,
                    action: 'enter',
                    file: dir
                });
            }

            if (regularFiles.length > 0) {
                items.push({ label: `📄 文件 (${regularFiles.length})`, kind: vscode.QuickPickItemKind.Separator });
                for (const file of regularFiles) {
                    const sizeStr = file.size ? this.formatSize(file.size) : '';
                    items.push({
                        label: `$(file) ${file.name}`,
                        description: sizeStr,
                        action: 'none',
                        file: file
                    });
                }
            }
        } catch (error) {
            items.push({
                label: '$(error) 无法读取目录',
                description: error instanceof Error ? error.message : String(error),
                action: 'none'
            });
        }

        return items;
    }

    private async listDirectory(dirPath: string): Promise<RemoteFile[]> {
        // [修改 v0.2.3] 允许用户在搜索框直接粘贴本地映射路径 /tmp/svc_mounts/...
        // 尝试将其反向还原为真实的远程绝对路径 (Best-effort mapping)
        if (dirPath.startsWith('/tmp/svc_mounts/')) {
            const parts = dirPath.split('/');
            // /tmp/svc_mounts/serverName/sanitized_remote_path/subpath
            if (parts.length >= 5) {
                const sanitizedBase = parts[4];
                const recoveredBase = '/' + sanitizedBase.replace(/_/g, '/');
                const subPath = parts.length > 5 ? '/' + parts.slice(5).join('/') : '';
                dirPath = recoveredBase + subPath;
            }
        }

        const files = await this.sftp.listDirectory(dirPath);
        return files.map(file => ({
            name: file.name,
            path: file.path,
            isDirectory: file.type === 'd',
            size: file.size,
            modifiedTime: file.modifyTime
        }));
    }

    private getParentPath(p: string): string {
        if (p === '/') return '/';
        const parts = p.split('/').filter(part => part);
        parts.pop();
        return '/' + parts.join('/');
    }

    private formatSize(bytes: number): string {
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let size = bytes;
        let unitIndex = 0;
        while (size >= 1024 && unitIndex < units.length - 1) {
            size /= 1024;
            unitIndex++;
        }
        return `${size.toFixed(1)} ${units[unitIndex]}`;
    }
}

interface QuickPickItem extends vscode.QuickPickItem {
    action?: 'select' | 'back' | 'forward' | 'parent' | 'home' | 'enter' | 'enter_history' | 'none';
    file?: RemoteFile;
}

function getNonce(): string {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}
