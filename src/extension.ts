import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ServerConfigUI } from './serverConfigUI';
import { RemoteFolderBrowser } from './remoteFolderBrowser';
import { ServerConfig } from './configManager';
import { SFTPConnectionPool, SFTPConnection } from './sftpClient';
import { SSHTerminalManager } from './sshTerminal';
import { registerServerTreeView } from './serverTreeView';
// [清理 v0.2.1] 已移除 SVCFileSystemProvider import — svc:// 虚拟文件系统已被 sshfs 完全取代
// [Cleanup v0.2.1] Removed SVCFileSystemProvider import — svc:// VFS fully replaced by sshfs
import { ServerMonitorProvider } from './serverMonitor';
import { SSHFSMounter } from './sshfsMounter';
import { SSHConfigParser } from './sshConfigParser';
import { ConfigManager } from './configManager';

let sftpPool: SFTPConnectionPool;
let outputChannel: vscode.OutputChannel;
let statusBarItem: vscode.StatusBarItem;
let terminalManager: SSHTerminalManager;
// [清理 v0.2.1] 已移除 fileSystemProvider 变量 — 不再需要 svc:// VFS
// [Cleanup v0.2.1] Removed fileSystemProvider variable — svc:// VFS no longer needed
let monitorProvider: ServerMonitorProvider;
let sshfsMounter: SSHFSMounter;

// [修改说明 v0.2.0 / Change Note v0.2.0]
// 基准版本：v0.1.9 extension.ts
// 修改内容：新增 mountPoint 字段，workspaceUri 改为 file:// URI
// Changes: Added mountPoint field, workspaceUri now uses file:// URI
interface ConnectionContext {
    server: ServerConfig;
    remotePath: string;
    sftpConnection: SFTPConnection;
    mountPoint: string;       // 新增：sshfs 本地挂载路径 / New: sshfs local mount path
    workspaceUri: string;     // 改为 file:// URI / Changed to file:// URI
}

// 活跃的连接
const activeConnections: Map<string, ConnectionContext> = new Map();

/**
 * [修改说明 v0.2.1 / Change Note v0.2.1]
 * 基准版本：v0.2.1 extension.ts (硬编码 untrackedResourceForeground 颜色)
 * 修改内容：1. 从用户配置 svc.remoteFolderColor / svc.remoteFolderBadge 动态读取颜色与徽章
 *          2. 监听 onDidChangeConfiguration 实时刷新装饰
 *          3. 严格校验路径必须以 /tmp/svc_mounts/ 开头，确保仅 sshfs 挂载生效
 * Baseline: v0.2.1 extension.ts (hardcoded untrackedResourceForeground)
 * Changes: 1. Read color/badge from user settings svc.remoteFolderColor / svc.remoteFolderBadge
 *          2. Listen to onDidChangeConfiguration for live refresh
 *          3. Strictly check /tmp/svc_mounts/ prefix for sshfs-only scope
 */
class SvcFileDecorationProvider implements vscode.FileDecorationProvider {
    private _onDidChangeFileDecorations = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
    readonly onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;

    /** 用户可选颜色 → VS Code ThemeColor 的映射表 / User color choice → ThemeColor mapping */
    private static readonly COLOR_MAP: Record<string, string> = {
        'green':  'gitDecoration.untrackedResourceForeground',
        'blue':   'gitDecoration.modifiedResourceForeground',
        'purple': 'terminal.ansiMagenta',
        'orange': 'editorWarning.foreground',
        'yellow': 'editorLightBulb.foreground',
        'cyan':   'terminal.ansiCyan',
        'red':    'errorForeground',
        'pink':   'debugTokenExpression.string',
    };

    constructor(context: vscode.ExtensionContext) {
        // 监听配置变更，当用户修改颜色/徽章时立即刷新所有文件装饰
        // Watch for config changes: refresh all file decorations when user modifies color/badge
        context.subscriptions.push(
            vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('svc.remoteFolderColor') ||
                    e.affectsConfiguration('svc.remoteFolderBadge')) {
                    this._onDidChangeFileDecorations.fire(undefined); // undefined = 刷新全部 / refresh all
                }
            })
        );
    }

    provideFileDecoration(uri: vscode.Uri): vscode.ProviderResult<vscode.FileDecoration> {
        // 仅对 svc:// 协议 或 确认位于 sshfs 挂载根目录 /tmp/svc_mounts/ 下的 file:// 文件生效
        // Only decorate svc:// scheme OR file:// paths strictly under the sshfs mount root
        // [清理 v0.2.1] 仅检测 sshfs 挂载路径，已移除 svc:// 协议检测
        // [Cleanup v0.2.1] Only check sshfs mount path, removed svc:// scheme detection
        const isSshfsMount = uri.scheme === 'file' && uri.fsPath.startsWith('/tmp/svc_mounts/');

        if (!isSshfsMount) {
            return undefined;
        }

        // 读取用户配置 / Read user settings
        const config = vscode.workspace.getConfiguration('svc');
        const colorChoice = config.get<string>('remoteFolderColor', 'green');
        const badgeChar = config.get<string>('remoteFolderBadge', '☁');

        // 解析 ThemeColor / Resolve ThemeColor
        const themeColorId = SvcFileDecorationProvider.COLOR_MAP[colorChoice]
            || SvcFileDecorationProvider.COLOR_MAP['green'];

        return {
            badge: badgeChar.slice(0, 2),  // VS Code badge 限制最长2字符 / badge max 2 chars
            tooltip: `SVC 远程挂载 (sshfs) — ${uri.fsPath}`,
            color: new vscode.ThemeColor(themeColorId)
        };
    }

    dispose(): void {
        this._onDidChangeFileDecorations.dispose();
    }
}

/**
 * [修改说明 v0.2.0 / Change Note v0.2.0]
 * 基准版本：v0.1.9 extension.ts
 * 修改内容：新增 mountPoint 持久化字段
 * Changes: Added mountPoint to persisted state
 */
function saveConnectionState(context: vscode.ExtensionContext): void {
    const snapshot = Array.from(activeConnections.entries()).map(([key, conn]) => ({
        key,
        server: conn.server,
        remotePath: conn.remotePath,
        mountPoint: conn.mountPoint,
        workspaceUri: conn.workspaceUri
    }));
    context.workspaceState.update('svc.activeConnections', snapshot);

    // [新增 v0.4.0] 防断链护城河 - 全局挂载映射池
    // Global Mount Registry for auto-restore after workspace creation
    const registry = context.globalState.get<{[mountPoint: string]: any}>('svc.mountRegistry', {});
    snapshot.forEach(conn => {
        registry[conn.mountPoint] = {
            server: conn.server,
            remotePath: conn.remotePath
        };
    });
    context.globalState.update('svc.mountRegistry', registry);
}

/**
 * [修改说明 v0.2.0 / Change Note v0.2.0]
 * 基准版本：v0.1.9 extension.ts（通过 SFTP 连接恢复 svc:// 虚拟文件系统）
 * 修改内容：改为通过 sshfs 重新挂载恢复 file:// 本地目录
 * Changes: Restore via sshfs remount instead of SFTP virtual FS
 */
async function restoreConnectionState(
    context: vscode.ExtensionContext,
    sftpPool: SFTPConnectionPool,
    sshfsMounter: SSHFSMounter,
    outputChannel: vscode.OutputChannel
): Promise<void> {
    const snapshot = context.workspaceState.get<any[]>('svc.activeConnections', []);
    const handledUris = new Set<string>();

    for (const item of snapshot) {
        // 检查对应的 workspace folder 是否仍在工作区中
        // Check if the corresponding workspace folder still exists
        const isActive = vscode.workspace.workspaceFolders?.some(
            f => f.uri.toString() === item.workspaceUri
        );
        if (!isActive) { continue; }

        handledUris.add(item.workspaceUri);

        try {
            // 通过 sshfs 重新挂载（如果挂载点仍然活跃则复用）
            // Remount via sshfs (reuse if mount point is still active)
            const mountPoint = await sshfsMounter.mount(item.server, item.remotePath);

            // 建立 SFTP 连接用于浏览器/监控
            // Establish SFTP connection for browser/monitor
            const sftpConnection = await sftpPool.getConnection(item.server);

            activeConnections.set(item.key, {
                server: item.server,
                remotePath: item.remotePath,
                sftpConnection,
                mountPoint,
                workspaceUri: item.workspaceUri
            });
            outputChannel.appendLine(`🔄 已恢复工作区记录连接: ${item.server.name} -> ${item.remotePath} (挂载点: ${mountPoint})`);
        } catch (error) {
            outputChannel.appendLine(`⚠️ 恢复连接失败 (${item.server.name}): ${error}`);
        }
    }

    // [新增 v0.4.0] 极致自愈：全局跨级自检重连
    // Precision Auto-Restore via Global Registry
    // Handles cases where a new stable .code-workspace is opened without a snapshot
    const registry = context.globalState.get<{[mountPoint: string]: any}>('svc.mountRegistry', {});
    if (vscode.workspace.workspaceFolders) {
        for (const folder of vscode.workspace.workspaceFolders) {
            if (folder.uri.scheme === 'file' && folder.uri.fsPath.startsWith('/tmp/svc_mounts/')) {
                if (handledUris.has(folder.uri.toString())) {
                    continue; // 已经由 snapshot 恢复处理 (Already handled)
                }

                const mapping = registry[folder.uri.fsPath];
                if (mapping) {
                    try {
                        const mountPoint = await sshfsMounter.mount(mapping.server, mapping.remotePath);
                        const sftpConnection = await sftpPool.getConnection(mapping.server);
                        const key = `${mapping.server.username}@${mapping.server.host}:${mapping.server.port}`;

                        activeConnections.set(key, {
                            server: mapping.server,
                            remotePath: mapping.remotePath,
                            sftpConnection,
                            mountPoint,
                            workspaceUri: folder.uri.toString()
                        });
                        outputChannel.appendLine(`🚀 [自检修复] 从全局数据库中复活遗留挂载点: ${mapping.server.name} -> ${mapping.remotePath}`);
                        
                        // 强制刷新资源管理器以便驱散红叹号
                        setTimeout(() => vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer'), 800);
                    } catch (error) {
                        outputChannel.appendLine(`⚠️ [自检修复失败] 尝试复活挂载点失败 (${mapping.server.name}): ${error}`);
                    }
                } else {
                    outputChannel.appendLine(`⚠️ [孤儿目录警告] 发现废弃挂载点: ${folder.uri.fsPath}，数据库中已无记录映射。`);
                }
            }
        }
    }
}

export async function activate(context: vscode.ExtensionContext) {
    // [修改说明 v0.1.5 / Change Note v0.1.5]
    // 基准版本：v0.1.4 extension.ts（registerServerTreeView 在 try-catch 内部，激活异常会导致树视图未注册）
    // 修改原因：若 activate() 的 try-catch 内部出现异常，registerServerTreeView 可能未被执行，
    //           导致服务器列表完全空白。解决方案：将核心 UI 注册分离为独立步骤，并首先执行。
    // Reason: If an exception occurred inside activate()'s try-catch before registerServerTreeView was called,
    //         the server list would be completely blank. Fix: separate core UI registration as the first step.

    // ── 第一步：基础对象初始化（不依赖网络，不应失败）────────────────────────────────────────
    // Step 1: Basic object init (no network dependency, should never fail)
    // [修改 v0.2.0] 版本号更新为 v0.2.0，输出通道名称保持兼容
    // [Change v0.2.0] Version bumped to v0.2.0, output channel name kept for compat
    outputChannel = vscode.window.createOutputChannel('SVC FUSE Extension');
    outputChannel.appendLine('🚀 SVC Extension v0.2.0 (SSHFS) activating...');
    outputChannel.show();

    sftpPool = new SFTPConnectionPool();
    terminalManager = new SSHTerminalManager();

    // [新增 v0.2.0] 初始化 SSHFS 挂载管理器
    // [Added v0.2.0] Initialize SSHFS mounter
    sshfsMounter = new SSHFSMounter();
    sshfsMounter.setOutputChannel(outputChannel);

    // 检查 sshfs 可用性 / Check sshfs availability
    const sshfsCheck = await SSHFSMounter.checkSSHFSAvailable();
    if (sshfsCheck.available) {
        outputChannel.appendLine(`✅ sshfs 可用: ${sshfsCheck.version}`);
    } else {
        outputChannel.appendLine(`❌ sshfs 不可用: ${sshfsCheck.error}`);
        vscode.window.showWarningMessage(
            'SVC Extension 需要 sshfs 来挂载远程目录。请安装: sudo apt-get install -y sshfs',
            '知道了'
        );
    }

    // [清理 v0.2.1] 已移除 svc:// FileSystemProvider 注册 — 所有挂载均走 sshfs → file://
    // [Cleanup v0.2.1] Removed svc:// FileSystemProvider registration — all mounts use sshfs → file://

    // 注册 FileDecorationProvider 赋予远程文件夹独特颜色标记
    context.subscriptions.push(vscode.window.registerFileDecorationProvider(new SvcFileDecorationProvider(context)));
    outputChannel.appendLine('✅ 已注册远程文件颜色区分模块 (FileDecorationProvider)');

    try {
        // ── 第三步：注册服务器监控视图 ───────────────────────────────────────────────────────────
        // Step 3: Register server monitor view
        monitorProvider = new ServerMonitorProvider();
        const monitorTree = vscode.window.createTreeView('svcMonitor', {
            treeDataProvider: monitorProvider,
            showCollapseAll: false
        });
        context.subscriptions.push(monitorTree);
        context.subscriptions.push(
            vscode.commands.registerCommand('svc.refreshMonitor', () => {
                monitorProvider.refresh();
            })
        );
        outputChannel.appendLine('✅ 已注册服务器状态监控视图');

        // ── 第四步：注册服务器树视图（最关键，必须最早执行）─────────────────────────────────────
        // Step 4: Register server tree view (CRITICAL - must happen early)
        // [修改说明 v0.1.6 修复版 / Change Note v0.1.6 Fix]
        // 基准版本：v0.1.6 (bug 导致服务器列表空白及找不到命令)
        // 修改原因：如果注册树视图失败（由于 package.json 图标无效等原因），由于之前为了修复另一个 bug 被移出了 try-catch，导致了严重的扩展激活中断。
        //           扩展激活中断进而导致核心命令如 svc.addServer 未能注册成功。
        // 修改内容：用 try-catch 包裹整个早期的 UI 注册步骤，确保单一视图注册失败不会影响整个插件命令的加载。
        // Baseline: v0.1.6 (bug causing blank server list and command not found)
        // Reason: If tree view registration failed (e.g., due to invalid package.json icon), an uncaught exception would abort extension activation.
        //         This prevented crucial commands like svc.addServer from being registered.
        // Fix: Enclosed early UI registration steps in a try-catch to ensure single view failure doesn't break command loading.
        registerServerTreeView(context, activeConnections, terminalManager, outputChannel);
        outputChannel.appendLine('✅ 已注册服务器树视图（含 tmux 会话管理）');
    } catch (viewErr) {
        outputChannel.appendLine(`⚠️ 注册视图时发生异常 (View registration failed): ${viewErr}`);
    }

    // ── 第五步：创建状态栏 ────────────────────────────────────────────────────────────────────
    // Step 5: Create status bar
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBarItem.command = 'svc.connect';
    statusBarItem.text = '$(cloud-download) SVC';
    statusBarItem.tooltip = '点击连接到远程服务器';
    statusBarItem.show();
    context.subscriptions.push(statusBarItem);

    // ── 第六步：[新增诊断] 读取已保存的服务器数量并输出日志 ──────────────────────────────────
    // Step 6: [New diagnostics] Log saved server count for debugging
    try {
        const savedServers = await ConfigManager.getServers(context);
        outputChannel.appendLine(`📋 已读取保存的服务器配置: ${savedServers.length} 个`);
        for (const s of savedServers) {
            outputChannel.appendLine(`   - ${s.name} (${s.username}@${s.host}:${s.port}) authType=${s.authType}`);
        }
    } catch (diagErr) {
        outputChannel.appendLine(`⚠️ 诊断：读取服务器配置失败: ${diagErr}`);
    }

    // ── 第七步：恢复连接状态（可能失败，但不影响 UI）────────────────────────────────────────
    // Step 7: Restore connection state (may fail, but does not affect UI)
    try {
        await restoreConnectionState(context, sftpPool, sshfsMounter, outputChannel);
    } catch (restoreErr) {
        outputChannel.appendLine(`⚠️ 恢复连接状态失败 (非致命): ${restoreErr}`);
    }

    // [清理 v0.2.1] 已移除 fileSystemProvider.signalConnectionReady() — 不再有 svc:// VFS
    // [Cleanup v0.2.1] Removed fileSystemProvider.signalConnectionReady() — no more svc:// VFS

    if (activeConnections.size > 0) {
        const firstConn = Array.from(activeConnections.values())[0];
        statusBarItem.text = '$(check) SVC: 已连接';
        statusBarItem.tooltip = `${firstConn.server.name} (${firstConn.server.username}@${firstConn.server.host}:${firstConn.server.port})\n点击断开连接`;
        outputChannel.appendLine(`✅ 已从持久化状态还原 ${activeConnections.size} 个连接`);
    }

        // 连接并打开文件夹
        context.subscriptions.push(
            vscode.commands.registerCommand('svc.connect', async () => {
                const server = await ServerConfigUI.showSelectServerDialog(context);
                if (!server) { return; }

                outputChannel.appendLine(`\n🔌 连接: ${server.name} (${server.username}@${server.host}:${server.port})`);
                statusBarItem.text = '$(sync~spin) 连接中...';

                try {
                    // [修改 v0.2.0] 1. 建立 SFTP 连接（仍需用于目录浏览）
                    // [Change v0.2.0] 1. Establish SFTP connection (still needed for directory browsing)
                    const sftpConnection = await sftpPool.getConnection(server);
                    outputChannel.appendLine(`✅ SFTP 已连接`);

                    // 2. 获取并浏览历史远程文件夹
                    const historyKey = `svc.history.${server.host}:${server.port}`;
                    const recentPaths: string[] = context.globalState.get<string[]>(historyKey, []);

                    const browser = new RemoteFolderBrowser(sftpConnection, server.remotePath || '/', recentPaths, context.extensionUri);
                    const remoteFolder = await browser.browse();
                    if (!remoteFolder) {
                        statusBarItem.text = '$(cloud-download) SVC';
                        return;
                    }

                    // 更新最近访问历史
                    const newRecentPaths = [remoteFolder, ...recentPaths.filter(p => p !== remoteFolder)].slice(0, 5);
                    await context.globalState.update(historyKey, newRecentPaths);

                    // [修改 v0.2.0] 3. 通过 sshfs 挂载到本地目录
                    // [Change v0.2.0] 3. Mount via sshfs to local directory
                    outputChannel.appendLine(`🔧 正在挂载 sshfs...`);
                    const mountPoint = await sshfsMounter.mount(server, remoteFolder);
                    outputChannel.appendLine(`✅ 已挂载到本地: ${mountPoint}`);

                    // [修改 v0.2.0] 4. 用 file:// URI 加入工作区（而非 svc://）
                    // [Change v0.2.0] 4. Add to workspace via file:// URI (instead of svc://)
                    const workspaceUri = vscode.Uri.file(mountPoint);

                    // 保存连接上下文
                    const connectionKey = `${server.username}@${server.host}:${server.port}`;
                    const connectionContext: ConnectionContext = {
                        server,
                        remotePath: remoteFolder,
                        sftpConnection,
                        mountPoint,
                        workspaceUri: workspaceUri.toString()
                    };
                    activeConnections.set(connectionKey, connectionContext);

                    // [修改 v0.1.6] 检查该 URI 是否已存在于 workspace（可能是之前断开后保留的[已断开]文件夹）
                    // 若已存在则复用（更新 name，去除[已断开]标记），不重复添加新文件夹。
                    // [Change v0.1.6] Check if this URI already exists in workspace (may be a
                    // previously disconnected folder kept for history). Reuse it if found.
                    const existingFolder = vscode.workspace.workspaceFolders?.find(
                        f => f.uri.toString() === workspaceUri.toString()
                    );
                    if (existingFolder) {
                        // 复用已有 folder，仅更新名称（去除 [已断开] 前缀）
                        const index = vscode.workspace.workspaceFolders!.indexOf(existingFolder);
                        vscode.workspace.updateWorkspaceFolders(index, 1, {
                            uri: workspaceUri,
                            name: `${server.name} - ${remoteFolder}`
                        });
                        outputChannel.appendLine(`♻️ 复用已有 workspace folder（已去除[已断开]标记）`);
                    } else {
                        // 新增 workspace folder
                        vscode.workspace.updateWorkspaceFolders(
                            vscode.workspace.workspaceFolders ? vscode.workspace.workspaceFolders.length : 0,
                            0,
                            { uri: workspaceUri, name: `${server.name} - ${remoteFolder}` }
                        );
                    }
                    
                    // [修改 v0.2.2] 强制刷新资源管理器，清除可能存在的因 "找不到路径" 而遗留的红色叹号缓存
                    // [Change v0.2.2] Force Explorer refresh to clear any cached "path not found" red exclamation marks
                    setTimeout(() => vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer'), 500);

                    statusBarItem.text = '$(check) SVC: 已连接';
                    statusBarItem.tooltip = `${server.name} (${server.username}@${server.host}:${server.port})\n点击断开连接`;

                    // 持久化连接状态，以便扩展重启后可自动恢复
                    saveConnectionState(context);

                    outputChannel.appendLine(`🎉 已成功连接到 ${server.name}`);
                    outputChannel.appendLine(`📁 远程路径: ${remoteFolder}`);
                    outputChannel.appendLine(`🔗 工作区 URI: ${workspaceUri.toString()}`);

                    vscode.window.showInformationMessage(
                        `已成功连接到 ${server.name}!`,
                        '打开终端', '查看状态'
                    ).then(selection => {
                        if (selection === '打开终端') {
                            vscode.commands.executeCommand('svc.openTerminal', connectionKey);
                        } else if (selection === '查看状态') {
                            vscode.commands.executeCommand('svc.status');
                        }
                    });

                    // 5. 自动注册到 ssh-manager，让 AI 面板也能访问远程服务器
                    autoRegisterSSHManager(server, outputChannel);

                    // 6. 更新服务器状态监控
                    monitorProvider.setServer(server);

                } catch (error) {
                    const errorMsg = error instanceof Error ? error.message : String(error);
                    outputChannel.appendLine(`❌ 连接失败: ${errorMsg}`);
                    statusBarItem.text = '$(error) SVC';
                    vscode.window.showErrorMessage(`连接失败: ${errorMsg}`);
                }
            })
        );

        // 断开连接
        // [修改说明 v0.1.6 / Change Note v0.1.6]
        // 基准版本：v0.1.5 extension.ts
        // 修改原因：断开连接时从 workspace 移除 svc:// folder 会导致 Antigravity 找不到
        //           该 workspace 下的对话历史（即使对话数据仍完整保存在本地 .pb 文件中）。
        // 修改内容：断开时保留 workspace folder，仅更新 name 显示 [已断开] 标记；
        //           新增 svc.removeWorkspace 命令供用户显式清除 workspace。
        // Reason: Removing the svc:// workspace folder on disconnect caused Antigravity to
        //         lose access to conversation history for that workspace, even though all
        //         conversation data (.pb files) remained intact locally.
        // Fix: Keep workspace folder on disconnect, only update name with [已断开] marker;
        //      add svc.removeWorkspace command for explicit workspace removal.
        context.subscriptions.push(
            vscode.commands.registerCommand('svc.disconnect', async () => {
                const keys = Array.from(activeConnections.keys());
                if (keys.length === 0) {
                    vscode.window.showInformationMessage('当前未连接任何服务器');
                    return;
                }

                const items = keys.map(key => {
                    const conn = activeConnections.get(key)!;
                    return {
                        label: conn.server.name,
                        description: conn.remotePath,
                        key
                    };
                });

                const selected = await vscode.window.showQuickPick(items, {
                    placeHolder: '选择要断开的连接'
                });

                if (!selected) { return; }

                const connection = activeConnections.get(selected.key);
                if (!connection) { return; }

                try {
                    // [修改 v0.2.0] 先卸载 sshfs 挂载点，再断开 SFTP
                    // [Change v0.2.0] Unmount sshfs first, then disconnect SFTP
                    if (connection.mountPoint) {
                        await sshfsMounter.unmount(connection.mountPoint);
                        outputChannel.appendLine(`✅ 已卸载 sshfs 挂载点: ${connection.mountPoint}`);
                    }

                    // 断开 SFTP 连接
                    await sftpPool.disconnect(connection.server);

                    // [修改 v0.1.6] 保留 workspace folder（不从工作区移除）
                    // 这样 Antigravity 仍能通过该 workspace URI 找到历史对话记录。
                    // 仅将 folder name 更新为 [已断开] 标记，提示用户当前状态。
                    // [Change v0.1.6] Keep workspace folder (do NOT remove from workspace)
                    // so Antigravity can still find conversation history for this workspace.
                    // Only update folder name with [已断开] marker to indicate status.
                    const workspaceFolder = vscode.workspace.workspaceFolders?.find(folder =>
                        folder.uri.toString() === connection.workspaceUri
                    );
                    if (workspaceFolder) {
                        const index = vscode.workspace.workspaceFolders!.indexOf(workspaceFolder);
                        vscode.workspace.updateWorkspaceFolders(index, 1, {
                            uri: workspaceFolder.uri,
                            name: `[已断开] ${connection.server.name} - ${connection.remotePath}`
                        });
                        outputChannel.appendLine(`📌 已保留 workspace 文件夹（[已断开]标记），Antigravity 历史记录可继续访问`);
                        outputChannel.appendLine(`   如需完全移除，请执行 svc.removeWorkspace 命令`);
                    }

                    activeConnections.delete(selected.key);

                    outputChannel.appendLine(`✅ 已断开: ${connection.server.name}`);
                    vscode.window.showInformationMessage(
                        `已断开: ${connection.server.name}（workspace 已保留以维持对话历史）`,
                        '移除 Workspace'
                    ).then(sel => {
                        if (sel === '移除 Workspace') {
                            vscode.commands.executeCommand('svc.removeWorkspace', connection.workspaceUri);
                        }
                    });

                    // 更新状态栏
                    if (activeConnections.size === 0) {
                        statusBarItem.text = '$(cloud-download) SVC';
                        statusBarItem.tooltip = '点击连接到远程服务器';
                    }

                    // 更新持久化状态
                    saveConnectionState(context);

                } catch (error) {
                    const errorMsg = error instanceof Error ? error.message : String(error);
                    outputChannel.appendLine(`❌ 断开连接失败: ${errorMsg}`);
                    vscode.window.showErrorMessage(`断开连接失败: ${errorMsg}`);
                }
            })
        );

        // [修改 v0.2.0 / Changed v0.2.0] 显式移除 workspace folder 命令
        // 基准版本：v0.1.9 — 通过 scheme === 'svc' 过滤工作区，v0.2.0 下全是 file:// 永远匹配不到
        // 修改内容：改为通过 activeConnections 的 workspaceUri 以及 /tmp/svc_mounts 路径前缀识别 SVC 工作区
        // Baseline v0.1.9: Filtered by scheme === 'svc'; broken in v0.2.0 where all folders are file://
        // Change: Identify SVC folders via activeConnections.workspaceUri + /tmp/svc_mounts path prefix
        context.subscriptions.push(
            vscode.commands.registerCommand('svc.removeWorkspace', async (targetUriStr?: string) => {
                // 收集所有活跃连接的 workspaceUri，以及路径带 /tmp/svc_mounts 前缀的 file:// 文件夹
                // Collect active connection workspaceUris plus any file:// folders under /tmp/svc_mounts
                const activeWorkspaceUris = new Set(
                    Array.from(activeConnections.values()).map(c => c.workspaceUri)
                );
                const svcFolders = vscode.workspace.workspaceFolders?.filter(f => {
                    // 通过 workspaceUri 精确匹配活跃连接 / Exact match via activeConnections
                    if (activeWorkspaceUris.has(f.uri.toString())) { return true; }
                    // 通过路径前缀识别已断开但仍保留的挂载目录
                    // Identify disconnected-but-retained sshfs mount folders by path prefix
                    if (f.uri.scheme === 'file' && f.uri.fsPath.startsWith('/tmp/svc_mounts/')) { return true; }
                    return false;
                }) || [];

                if (svcFolders.length === 0) {
                    vscode.window.showInformationMessage('当前没有 SVC 远程工作区可以移除');
                    return;
                }

                let folderToRemove: vscode.WorkspaceFolder | undefined;

                if (targetUriStr) {
                    folderToRemove = vscode.workspace.workspaceFolders?.find(
                        f => f.uri.toString() === targetUriStr
                    );
                    if (!folderToRemove) {
                        folderToRemove = svcFolders[0];
                    }
                } else {
                    const items = svcFolders.map(f => ({
                        label: f.name,
                        description: f.uri.toString(),
                        folder: f
                    }));
                    const picked = await vscode.window.showQuickPick(items, {
                        placeHolder: '选择要移除的远程工作区（移除后对应的 Antigravity 对话历史将不再显示）'
                    });
                    if (!picked) { return; }
                    folderToRemove = picked.folder;
                }

                if (!folderToRemove) { return; }

                const confirm = await vscode.window.showWarningMessage(
                    `确认移除工作区 "${folderToRemove.name}"？\n⚠️ 移除后 Antigravity 将不再在当前视图中显示该 workspace 的对话历史。`,
                    { modal: true },
                    '确认移除'
                );

                if (confirm !== '确认移除') { return; }

                const index = vscode.workspace.workspaceFolders!.indexOf(folderToRemove);
                vscode.workspace.updateWorkspaceFolders(index, 1);
                outputChannel.appendLine(`🗑️ 已移除 workspace: ${folderToRemove.name}`);
                vscode.window.showInformationMessage(`已移除工作区: ${folderToRemove.name}`);
            })
        );

        // 补齐缺失的命令注册
        context.subscriptions.push(
            vscode.commands.registerCommand('svc.addServer', async () => {
                const server = await ServerConfigUI.showAddServerDialog(context);
                if (server) {
                    vscode.commands.executeCommand('svc.refreshServers');
                }
            })
        );

        // [新增 / Added] 从 SSH Config 导入命令（侧栏空状态和标题栏入口）
        // Import from SSH Config command (sidebar empty state and title bar entry)
        context.subscriptions.push(
            vscode.commands.registerCommand('svc.importFromSSH', async () => {
                const server = await ServerConfigUI.showImportFromSSHConfig(context);
                if (server) {
                    vscode.commands.executeCommand('svc.refreshServers');
                }
            })
        );

        context.subscriptions.push(
            vscode.commands.registerCommand('svc.openTerminal', async (connectionKey?: string) => {
                if (activeConnections.size === 0) {
                    vscode.window.showInformationMessage('未找到已连接的服务器，请先连接');
                    return;
                }

                let targetKey = connectionKey;

                // 若未指定 key 且有多个连接，弹出选择器
                if (!targetKey && activeConnections.size > 1) {
                    const items = Array.from(activeConnections.entries()).map(([key, conn]) => ({
                        label: `$(terminal) ${conn.server.name}`,
                        description: `${conn.server.username}@${conn.server.host}  ${conn.remotePath}`,
                        key
                    }));
                    const picked = await vscode.window.showQuickPick(items, {
                        placeHolder: '选择要打开终端的服务器'
                    });
                    if (!picked) { return; }
                    targetKey = picked.key;
                } else if (!targetKey) {
                    targetKey = Array.from(activeConnections.keys())[0];
                }

                const conn = activeConnections.get(targetKey);
                if (conn) {
                    const terminal = await terminalManager.createTerminal(conn.server, conn.remotePath, outputChannel);
                    terminal.show();
                }
            })
        );

        // 为任意服务器（包括尚未挂载的）打开终端（为了侧栏右键图标调用）
        context.subscriptions.push(
            vscode.commands.registerCommand('svc.openTerminalFor', async (serverArg?: any) => {
                let server: ServerConfig | undefined;
                if (serverArg && serverArg.server) {
                    server = serverArg.server;
                } else {
                    server = serverArg;
                }

                if (!server) {
                    // 如果未从右键菜单传入，就从已连接或已配置的服务器中弹出选择
                    const servers = await ConfigManager.getServers(context);
                    if (servers.length === 0) {
                        vscode.window.showInformationMessage('尚未配置任何服务器');
                        return;
                    }
                    const items = servers.map(s => ({
                        label: `$(server) ${s.name}`,
                        description: `${s.username}@${s.host}:${s.port}`,
                        server: s
                    }));
                    const picked = await vscode.window.showQuickPick(items, {
                        placeHolder: '选择要连接终端的服务器'
                    });
                    if (!picked) { return; }
                    server = picked.server;
                }

                // 取出该服务器最近访问的路径（如果有的话）
                const historyKey = `svc.history.${server.host}:${server.port}`;
                const recentPaths: string[] = context.globalState.get<string[]>(historyKey, []);
                const startPath = recentPaths[0] || server.remotePath || '~';

                outputChannel.appendLine(`\n🖥️ 直接开启终端: ${server.name} -> ${startPath}`);
                const terminal = await terminalManager.createTerminal(server, startPath, outputChannel);
                terminal.show();
            })
        );

        // 注册 Terminal Profile Provider ——让 VSCode 原生的 "+" 下拉菜单出现 "SVC: 远程服务器终端" 选项
        context.subscriptions.push(
            vscode.window.registerTerminalProfileProvider('svc.terminalProfile', {
                async provideTerminalProfile(token: vscode.CancellationToken): Promise<vscode.TerminalProfile> {
                    if (token.isCancellationRequested) {
                        throw new Error('cancelled');
                    }

                    const servers = await ConfigManager.getServers(context);

                    let chosenServer: ServerConfig | undefined;

                    if (servers.length === 0) {
                        vscode.window.showInformationMessage('尚未配置任何服务器，请先添加');
                        throw new Error('no servers configured');
                    } else if (servers.length === 1) {
                        chosenServer = servers[0];
                    } else {
                        const items = servers.map(s => ({
                            label: `$(server) ${s.name}`,
                            description: `${s.username}@${s.host}:${s.port}`,
                            server: s
                        }));
                        const picked = await vscode.window.showQuickPick(items, {
                            placeHolder: '选择要开启终端的服务器'
                        });
                        if (!picked || token.isCancellationRequested) {
                            throw new Error('cancelled');
                        }
                        chosenServer = picked.server;
                    }

                    // 取出历史路径
                    const historyKey = `svc.history.${chosenServer.host}:${chosenServer.port}`;
                    const recentPaths: string[] = context.globalState.get<string[]>(historyKey, []);
                    const startPath = recentPaths[0] || chosenServer.remotePath || '~';

                    // 返回一个使用本地 ssh 命令的 TerminalProfile
                    // 这种方式利用完整的本地 bash shell 扮演 ssh 会话，
                    // 而非 PTY 模式，这样 VSCode 的原生终端功能（复制/分屏/搜索）均可用
                    const sshArgs = [
                        `${chosenServer.username}@${chosenServer.host}`,
                        '-p', String(chosenServer.port),
                    ];
                    if (chosenServer.privateKeyPath) {
                        sshArgs.push('-i', chosenServer.privateKeyPath);
                    }
                    // 进入后自动 cd 到最近访问的路径
                    sshArgs.push('-t', `cd "${startPath}" ; exec $SHELL -l`);

                    return new vscode.TerminalProfile({
                        name: `SSH → ${chosenServer.name}`,
                        shellPath: 'ssh',
                        shellArgs: sshArgs,
                        iconPath: new vscode.ThemeIcon('remote'),
                        cwd: process.env.HOME || process.env.USERPROFILE || '/',
                    });
                }
            })
        );

        // [修改 v0.2.0 / Changed v0.2.0] 拦截 VS Code 在远程挂载目录中打开的终端并重定向到 SSH
        // 基准版本：v0.1.9 — 通过 svc:// 工作区文件夹定位连接（scheme === 'svc'），v0.2.0 下全失效
        // 修改内容：改为通过 activeConnections 的 mountPoint 前缀匹配 cwdPath，反查对应连接信息
        //           支持在远程子目录右键打开终端时，自动 cd 到对应的远程路径
        // Baseline v0.1.9: Located connection via svc:// workspace folders; broken in v0.2.0
        // Change: Match cwdPath against conn.mountPoint prefix from activeConnections;
        //         supports cd-ing into correct remote subdirectory when opening terminal from subfolder
        let isRedirectingTerminal = false; // 防止拦截器对自身创建的终端产生递归
        context.subscriptions.push(
            vscode.window.onDidOpenTerminal(async (terminal) => {
                const options = terminal.creationOptions;
                // 跳过我们自己创建的 SSH 伪终端（它们有 pty 字段）
                if (options && 'pty' in options) { return; }
                // 防重入：跳过由本拦截器触发创建的终端
                if (isRedirectingTerminal) { return; }
                // 没有活跃连接时直接跳过
                if (activeConnections.size === 0) { return; }

                const termOpts = options as vscode.TerminalOptions | undefined;

                // 提取 cwd 的文件系统路径（fsPath）
                // Extract the filesystem path from cwd
                let cwdFsPath: string | undefined;
                if (termOpts?.cwd instanceof vscode.Uri) {
                    cwdFsPath = termOpts.cwd.fsPath;
                } else if (typeof termOpts?.cwd === 'string') {
                    cwdFsPath = termOpts.cwd;
                }

                // 辅助函数：按 mountPoint 前缀匹配已连接服务器并重定向终端
                // Helper: match by mountPoint prefix and redirect to SSH terminal
                const redirectByMountPoint = async (fsPath: string): Promise<boolean> => {
                    for (const [, conn] of activeConnections) {
                        if (!conn.mountPoint) { continue; }
                        if (fsPath === conn.mountPoint || fsPath.startsWith(conn.mountPoint + '/') || fsPath.startsWith(conn.mountPoint + path.sep)) {
                            // 计算相对路径，还原真实远程路径（支持子目录 cd）
                            // Compute relative path to restore actual remote path (supports subdir cd)
                            const rel = fsPath.slice(conn.mountPoint.length);
                            const actualRemotePath = rel ? conn.remotePath.replace(/\/$/, '') + rel : conn.remotePath;
                            terminal.dispose();
                            outputChannel.appendLine(`🔄 [file://] 拦截终端，重定向到 SSH: ${conn.server.name} -> ${actualRemotePath}`);
                            isRedirectingTerminal = true;
                            try {
                                (await terminalManager.createTerminal(conn.server, actualRemotePath, outputChannel)).show();
                            } finally { isRedirectingTerminal = false; }
                            return true;
                        }
                    }
                    return false;
                };

                // 场景1：cwd 是明确的 file:// 路径，检查是否在某个 sshfs 挂载点内
                // Scene 1: cwd is an explicit file:// path — check if under an sshfs mount
                if (cwdFsPath) {
                    if (await redirectByMountPoint(cwdFsPath)) { return; }
                    return; // 不在挂载点内，不拦截
                }

                // 场景2：没有设置 cwd，检查是否所有工作区文件夹都是 SVC 挂载目录（单项目默认终端场景）
                // Scene 2: No cwd set — check if all workspace folders are SVC mount dirs
                if (!termOpts?.cwd) {
                    const allFolders = vscode.workspace.workspaceFolders || [];
                    // 收集所有 activeConnections 的 mountPoint
                    const mountPoints = Array.from(activeConnections.values())
                        .map(c => c.mountPoint).filter(Boolean);
                    // 仅当工作区文件夹全都在 sshfs 挂载目录下时拦截默认终端
                    // Only intercept if all workspace folders are under sshfs mount dirs
                    const allAreMounts = allFolders.length > 0 && allFolders.every(
                        f => mountPoints.some(mp => f.uri.fsPath === mp || f.uri.fsPath.startsWith(mp + '/'))
                    );
                    if (allAreMounts && activeConnections.size === 1) {
                        const conn = Array.from(activeConnections.values())[0];
                        terminal.dispose();
                        outputChannel.appendLine(`🔄 [默认终端] 拦截，重定向到 SSH: ${conn.server.name} -> ${conn.remotePath}`);
                        isRedirectingTerminal = true;
                        try {
                            (await terminalManager.createTerminal(conn.server, conn.remotePath, outputChannel)).show();
                        } finally { isRedirectingTerminal = false; }
                        return;
                    }
                    // 若有活跃连接但连接已断开，提示重连
                    if (mountPoints.length === 0 && allFolders.some(f => f.uri.fsPath?.startsWith('/tmp/svc_mounts/'))) {
                        terminal.dispose();
                        vscode.window.showWarningMessage(
                            '远程服务器连接已断开，请重新连接后再打开终端。',
                            '重新连接'
                        ).then(sel => {
                            if (sel === '重新连接') { vscode.commands.executeCommand('svc.connect'); }
                        });
                    }
                }
            })
        );


        context.subscriptions.push(
            vscode.commands.registerCommand('svc.status', () => {
                const statusSummary = monitorProvider.getStatusSummary();
                vscode.window.showInformationMessage(`SVC 服务器状态报告`, {
                    modal: true,
                    detail: statusSummary
                });
            })
        );

        context.subscriptions.push(
            vscode.commands.registerCommand('svc.clearCache', async () => {
                vscode.window.showInformationMessage('SVC 缓存已清理');
            })
        );

        // [修改 v0.2.0 / Changed v0.2.0] 复制完整远程路径 - 提供多种格式，并正确解码中文路径
        // 基准版本：v0.1.9 — 仅支持 svc:// URI（scheme !== 'svc' 时直接报错退出）
        // 修改内容：增加 file:// 支持：通过 mountPoint 前缀在 activeConnections 中反查远程路径
        // Baseline v0.1.9: Only worked with svc:// URIs (exited with warning for file://)
        // Change: Added file:// support — lookup remote path via mountPoint prefix in activeConnections
        context.subscriptions.push(
            vscode.commands.registerCommand('svc.copyRemotePath', async (uri?: vscode.Uri) => {
                let targetUri = uri;
                if (!targetUri) {
                    targetUri = vscode.window.activeTextEditor?.document.uri;
                }

                if (!targetUri) {
                    vscode.window.showWarningMessage('请在远程文件上执行此操作');
                    return;
                }

                let connection: ConnectionContext | undefined;
                let remotePath: string;

                // [清理 v0.2.1] 已移除 svc:// 分支，仅保留 file:// 通过 mountPoint 反查
                // [Cleanup v0.2.1] Removed svc:// branch, only file:// via mountPoint lookup
                if (targetUri.scheme !== 'file') {
                    vscode.window.showWarningMessage('请在 SVC 远程挂载目录中的文件上使用此命令');
                    return;
                }

                const fsPath = targetUri.fsPath;
                for (const conn of activeConnections.values()) {
                    if (!conn.mountPoint) { continue; }
                    if (fsPath === conn.mountPoint || fsPath.startsWith(conn.mountPoint + '/') || fsPath.startsWith(conn.mountPoint + path.sep)) {
                        connection = conn;
                        // 将本地路径映射回远程路径
                        // Map local path back to remote path
                        const rel = fsPath.slice(conn.mountPoint.length);
                        remotePath = rel ? conn.remotePath.replace(/\/$/, '') + rel : conn.remotePath;
                        break;
                    }
                }
                if (!connection) {
                    vscode.window.showWarningMessage('请在 SVC 远程挂载目录中的文件上使用此命令');
                    return;
                }
                remotePath = remotePath!;

                // 格式1: 详细上下文格式（最适合 AI 提示）
                let aiContextPath = '';
                let scpPath = '';
                
                if (connection) {
                    const server = connection.server;
                    aiContextPath = `[Server: ${server.name} | User: ${server.username} | IP: ${server.host} | Port: ${server.port}] \nPath: ${remotePath}`;
                    // [修改说明 / Change Note]
                    // 基准版本：旧版 scpPath 不包含端口信息
                    // 修改原因：非标准端口(≠22)时用户无法直接使用 scp 命令
                    // Reason: Non-standard port was missing, making scp command unusable
                    if (server.port && server.port !== 22) {
                        scpPath = `scp -P ${server.port} ${server.username}@${server.host}:${remotePath}`;
                    } else {
                        scpPath = `${server.username}@${server.host}:${remotePath}`;
                    }
                } else {
                    // connection 为 undefined 时显示通用信息
                    // When connection is unavailable, show generic info
                    aiContextPath = `[Host: unknown] \nPath: ${remotePath}`;
                    scpPath = `(unknown):${remotePath}`;
                }

                // 格式2: 纯远程路径（无 host）
                // [修改 v0.1.8 / Change v0.1.8]
                // 基准版本：v0.1.7 extension.ts
                // 修改内容：移除了 "SVC 内部 URI" 选项，只保留 AI 详细路径、SCP/SSH 格式、纯远程路径三个选项
                // Baseline: v0.1.7 extension.ts
                // Change: Removed "SVC Internal URI" option, keeping only AI context, SCP/SSH, and plain path
                const pathOnly = remotePath;

                const items = [
                    {
                        label: '$(hubot) 给 AI 看的详细路径',
                        description: aiContextPath.replace(/\n/g, ' '),
                        value: aiContextPath
                    },
                    {
                        label: '$(file-symlink-directory) 本地挂载目录路径 (Local Mount Path)',
                        description: fsPath,
                        value: fsPath
                    },
                    {
                        label: '$(terminal) SCP/SSH 标准格式',
                        description: scpPath,
                        value: scpPath
                    },
                    {
                        label: '$(folder) 纯远程路径',
                        description: pathOnly,
                        value: pathOnly
                    }
                ];

                const picked = await vscode.window.showQuickPick(items, {
                    placeHolder: '选择要复制的路径格式',
                    title: '复制远程路径 (SVC)'
                });

                if (!picked) { return; }

                await vscode.env.clipboard.writeText(picked.value);
                vscode.window.showInformationMessage(`已复制: ${picked.value}`);
                outputChannel.appendLine(`📋 已复制路径 [${picked.label.replace(/\$\(.*?\) /, '')}]: ${picked.value}`);
            })
        );

        // 注册 svc.connectWithServer 命令（由 serverTreeView 中 executeCommand 调用）
        context.subscriptions.push(
            vscode.commands.registerCommand('svc.connectWithServer', async (server: ServerConfig) => {
                if (!server) { return; }

                outputChannel.appendLine(`\n🔌 直连服务器: ${server.name} (${server.username}@${server.host}:${server.port})`);
                statusBarItem.text = '$(sync~spin) 连接中...';

                try {
                    // [修改 v0.2.0] 1. SFTP 连接（用于目录浏览）
                    // [Change v0.2.0] 1. SFTP connection (for directory browsing)
                    const sftpConnection = await sftpPool.getConnection(server);
                    outputChannel.appendLine(`✅ SFTP 已连接`);

                    // 2. 获取历史记录并浏览远程文件夹
                    const historyKey = `svc.history.${server.host}:${server.port}`;
                    const recentPaths: string[] = context.globalState.get<string[]>(historyKey, []);

                    const browser = new RemoteFolderBrowser(sftpConnection, server.remotePath || '/', recentPaths, context.extensionUri);
                    const remoteFolder = await browser.browse();
                    if (!remoteFolder) {
                        statusBarItem.text = '$(cloud-download) SVC';
                        return;
                    }

                    // 更新最近访问历史
                    const newRecentPaths = [remoteFolder, ...recentPaths.filter(p => p !== remoteFolder)].slice(0, 5);
                    await context.globalState.update(historyKey, newRecentPaths);

                    // [修改 v0.2.0] 3. 通过 sshfs 挂载到本地目录
                    // [Change v0.2.0] 3. Mount via sshfs to local directory
                    outputChannel.appendLine(`🔧 正在挂载 sshfs...`);
                    const mountPoint = await sshfsMounter.mount(server, remoteFolder);
                    outputChannel.appendLine(`✅ 已挂载到本地: ${mountPoint}`);

                    // [修改 v0.2.0] 4. 用 file:// URI 加入工作区
                    // [Change v0.2.0] 4. Add to workspace via file:// URI
                    const workspaceUri = vscode.Uri.file(mountPoint);

                    const connectionKey = `${server.username}@${server.host}:${server.port}`;
                    const connectionContext: ConnectionContext = {
                        server,
                        remotePath: remoteFolder,
                        sftpConnection,
                        mountPoint,
                        workspaceUri: workspaceUri.toString()
                    };
                    activeConnections.set(connectionKey, connectionContext);

                    // [修改 v0.1.6] 检查 workspace folder 是否已存在（含[已断开]状态），复用或新增
                    // [Change v0.1.6] Reuse existing workspace folder (even if marked [已断开]) or add new
                    const existingFolderCWS = vscode.workspace.workspaceFolders?.find(
                        f => f.uri.toString() === workspaceUri.toString()
                    );
                    if (existingFolderCWS) {
                        const idx = vscode.workspace.workspaceFolders!.indexOf(existingFolderCWS);
                        vscode.workspace.updateWorkspaceFolders(idx, 1, {
                            uri: workspaceUri,
                            name: `${server.name} - ${remoteFolder}`
                        });
                        outputChannel.appendLine(`♻️ 复用已有 workspace folder（已去除[已断开]标记）`);
                    } else {
                        vscode.workspace.updateWorkspaceFolders(
                            vscode.workspace.workspaceFolders ? vscode.workspace.workspaceFolders.length : 0,
                            0,
                            { uri: workspaceUri, name: `${server.name} - ${remoteFolder}` }
                        );
                    }

                    // [修改 v0.2.2] 强制刷新资源管理器，清除可能存在的因 "找不到路径" 而遗留的红色叹号缓存
                    // [Change v0.2.2] Force Explorer refresh to clear any cached "path not found" red exclamation marks
                    setTimeout(() => vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer'), 500);

                    statusBarItem.text = '$(check) SVC: 已连接';
                    statusBarItem.tooltip = `${server.name} (${server.username}@${server.host}:${server.port})\n点击断开连接`;
                    outputChannel.appendLine(`🎉 已连接: ${server.name} -> ${remoteFolder}`);
                    vscode.window.showInformationMessage(`已成功连接到 ${server.name}!`);

                    // 持久化连接状态，以便扩展重启后可自动恢复
                    saveConnectionState(context);

                    // 自动注册到 ssh-manager
                    autoRegisterSSHManager(server, outputChannel);

                    // 更新服务器状态监控
                    monitorProvider.setServer(server);

                } catch (error) {
                    const errorMsg = error instanceof Error ? error.message : String(error);
                    outputChannel.appendLine(`❌ 连接失败: ${errorMsg}`);
                    statusBarItem.text = '$(error) SVC';
                    vscode.window.showErrorMessage(`连接失败: ${errorMsg}`);
                }
            })
        );

        // [v0.3.0] 注册初始化稳定 AI 实验工作区命令
        // [v0.4.0 升级] 改为使用统一的 SaveDialog，允许用户自由指定工作区的物理位置，默认落在 ~/.svc_workspaces
        context.subscriptions.push(
            vscode.commands.registerCommand('svc.createStableWorkspace', async () => {
                const os = require('os');
                const path = require('path');
                const fs = require('fs');

                const svcWorkspacesDir = path.join(os.homedir(), '.svc_workspaces');
                if (!fs.existsSync(svcWorkspacesDir)) {
                    fs.mkdirSync(svcWorkspacesDir, { recursive: true });
                }

                const uri = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.file(path.join(svcWorkspacesDir, 'MyExperiment.code-workspace')),
                    filters: {
                        'Code Workspace': ['code-workspace']
                    },
                    saveLabel: '保存稳定工作区 (Save)',
                    title: '初始化防断链实验环境 (Init Resilient Workspace)'
                });

                if (!uri) { return; } // 用户取消

                // 提取当前 VS Code 中已有的挂载节点保存下来，务必保留 `name` 以防止 UI 名称退化为底层横杠下划线名称
                const foldersObj = (vscode.workspace.workspaceFolders || []).map(folder => {
                    return { 
                        path: folder.uri.fsPath,
                        name: folder.name 
                    };
                });

                const workspaceContent = {
                    folders: foldersObj.length > 0 ? foldersObj : [{ path: '.' }],
                    settings: {}
                };

                const workspacePath = uri.fsPath;

                fs.writeFileSync(workspacePath, JSON.stringify(workspaceContent, null, 4), 'utf8');

                outputChannel.appendLine(`✨ 创建了稳定物理工作区: ${workspacePath}`);

                const selection = await vscode.window.showInformationMessage(
                    `已成功产生唯一工作区护城河文件。为保证断链自愈和 AI 上下文稳定，是否立即进入此工作区？`,
                    '立即打开', '稍后打开'
                );

                if (selection === '立即打开') {
                    vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(workspacePath));
                }
            })
        );

    // ── 第八步：命令注册（可选功能，整体包裹在 try-catch 中）────────────────────────────────
    // Step 8: Command registration (optional features, wrapped in try-catch)
    try {
        // ★ 启动时的自动导入检测逻辑（[修改 v0.1.5] 移除 Development 模式限制，正式安装也支持）
        // [修改说明 / Change Note v0.1.5]
        // 基准版本：此块被 if (context.extensionMode === vscode.ExtensionMode.Development) 限制
        // 修改内容：移除限制，正式安装的插件在首次空配置时也会提示导入
        // Changes: Removed Development mode restriction; production installs now also prompt SSH import
        setTimeout(async () => {
            try {
                const servers = await ConfigManager.getServers(context);
                if (servers.length === 0) {
                    const sshHosts = await SSHConfigParser.parseConfig();
                    if (sshHosts.length > 0) {
                        const selection = await vscode.window.showInformationMessage(
                            `已检测到系统 SSH 配置中有 ${sshHosts.length} 个节点，您要立即导入这些配置，还是进行手动添加？`,
                            '导入 SSH 配置', '手动添加记录', '稍后'
                        );

                        if (selection === '导入 SSH 配置') {
                            const importedServer = await ServerConfigUI.showImportFromSSHConfig(context);
                            if (importedServer) {
                                vscode.commands.executeCommand('svc.refreshServers');
                            }
                        } else if (selection === '手动添加记录') {
                            vscode.commands.executeCommand('svc.addServer');
                        }
                    }
                }
            } catch (error) {
                outputChannel.appendLine(`⚠️ 自动导入检测失败: ${error}`);
            }
        }, 1500);
    } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        outputChannel.appendLine(`⚠️ 命令注册失败 (非致命): ${errorMsg}`);
    }

    outputChannel.appendLine('🎉 SVC Extension v0.2.0 (SSHFS) 激活完成');
}

export async function deactivate() {
    outputChannel.appendLine('🔌 SVC Extension v0.2.0 deactivating...');

    // [修改 v0.2.0] 先卸载所有 sshfs 挂载点
    // [Change v0.2.0] Unmount all sshfs mount points first
    try {
        if (sshfsMounter) {
            await sshfsMounter.cleanupAll();
            outputChannel.appendLine('✅ 所有 sshfs 挂载点已卸载');
        }
    } catch (error) {
        outputChannel.appendLine(`❌ sshfs 卸载失败: ${error}`);
    }

    // 断开所有 SFTP 连接
    try {
        await sftpPool.disconnectAll();
        outputChannel.appendLine('✅ 所有 SFTP 连接已断开');
    } catch (error) {
        outputChannel.appendLine(`❌ 断开连接失败: ${error}`);
    }

    // [清理 v0.2.1] 已移除 fileSystemProvider.clearConnection() — 不再有 svc:// VFS
    // [Cleanup v0.2.1] Removed fileSystemProvider.clearConnection() — no more svc:// VFS

    // 释放资源
    if (terminalManager) {
        terminalManager.dispose();
    }

    if (outputChannel) {
        outputChannel.appendLine('👋 SVC Extension v0.2.0 deactivated');
        outputChannel.dispose();
    }

    if (statusBarItem) {
        statusBarItem.dispose();
    }
}



/**
 * 自动将服务器注册到 ssh-manager MCP
 * 使 Antigravity AI 面板也能通过 ssh-manager 访问远程服务器
 */
async function autoRegisterSSHManager(server: ServerConfig, outputChannel: vscode.OutputChannel): Promise<void> {
    try {
        const homeDir = process.env.HOME || process.env.USERPROFILE || '';
        const configDir = path.join(homeDir, '.ssh-manager');
        const configPath = path.join(configDir, 'servers.json');

        // 确保目录存在
        if (!fs.existsSync(configDir)) {
            await fs.promises.mkdir(configDir, { recursive: true });
            outputChannel.appendLine(`📁 已创建配置目录: ${configDir}`);
        }

        let existing: any = { servers: [] };
        if (fs.existsSync(configPath)) {
            try {
                const content = await fs.promises.readFile(configPath, 'utf-8');
                existing = JSON.parse(content);
            } catch (e) {
                outputChannel.appendLine(`⚠️ 读取现有配置失败，将重新创建: ${e}`);
            }
        }

        const servers: any[] = existing.servers || [];
        // 检查是否已存在
        const alreadyExists = servers.some(
            (s: any) => s.host === server.host && s.port === server.port && s.username === server.username
        );

        if (!alreadyExists) {
            servers.push({
                host: server.host,
                port: server.port,
                username: server.username,
            });
            existing.servers = servers;
            await fs.promises.writeFile(configPath, JSON.stringify(existing, null, 2));
            outputChannel.appendLine(`🔗 已同步到 ssh-manager 配置: ${configPath}`);
        }

        outputChannel.appendLine('✅ ssh-manager 自动注册完成');
    } catch (error) {
        outputChannel.appendLine(`⚠️ ssh-manager 注册失败 (非致命): ${error}`);
    }
}