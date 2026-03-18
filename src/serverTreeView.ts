// [修改说明 / Change Note]
// 基准版本：原始 serverTreeView.ts（无 tmux 功能，服务器子节点仅显示详情）
// 修改内容：
//   1. 新增 TmuxCategoryItem / TmuxSessionItem 树节点，展示远程 tmux 会话列表
//   2. ServerTreeItem / LocalSshTreeItem 展开时增加 "tmux 会话" 子分类
//   3. registerServerTreeView() 接收 activeConnections 和 terminalManager/outputChannel 引用，
//      并注册 tmux 增删改查命令
// Changes:
//   1. Added TmuxCategoryItem / TmuxSessionItem tree nodes for remote tmux session listing
//   2. ServerTreeItem / LocalSshTreeItem now show "tmux sessions" sub-category when expanded
//   3. registerServerTreeView() receives activeConnections & terminalManager/outputChannel refs,
//      and registers tmux CRUD commands

import * as vscode from 'vscode';
import { ConfigManager, ServerConfig } from './configManager';
import { SSHConfigParser, SSHConfigHost } from './sshConfigParser';
import { tmuxManager, TmuxSession } from './tmuxManager';
import { SSHTerminalManager } from './sshTerminal';

// 连接上下文接口（与 extension.ts 保持一致）
// Connection context interface (same as in extension.ts)
interface ConnectionContext {
    server: ServerConfig;
    remotePath: string;
    workspaceUri: string;
}


// 树项类型联合 / Tree item type union
type TreeItem = ServerTreeItem | ServerDetailItem | EmptyTreeItem | CategoryTreeItem
    | LocalSshTreeItem | TmuxCategoryItem | TmuxSessionItem | WorkspaceFolderItem;

/**
 * 服务器树视图数据提供者
 * Server tree view data provider
 */
export class ServerTreeDataProvider implements vscode.TreeDataProvider<TreeItem> {
    private _onDidChangeTreeData = new vscode.EventEmitter<TreeItem | undefined | void>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    /** 活跃连接引用，用于判断服务器是否已连接 / Active connections ref */
    private activeConnections: Map<string, ConnectionContext> | null = null;

    constructor(private context: vscode.ExtensionContext) {}

    /** 设置活跃连接引用 / Set active connections reference */
    setActiveConnections(connections: Map<string, ConnectionContext>): void {
        this.activeConnections = connections;
    }

    refresh(): void {
        this._onDidChangeTreeData.fire();
    }

    getTreeItem(element: TreeItem): vscode.TreeItem {
        return element;
    }

    async getChildren(element?: TreeItem): Promise<TreeItem[]> {
        if (!element) {
            // 根级别：显示分类 / Root level: show categories
            return [
                new CategoryTreeItem('SVC 已配置服务器', 'configured_servers', 'server-environment'),
                new CategoryTreeItem('本地 SSH 配置', 'local_ssh_servers', 'terminal-linux')
            ];
        } else if (element instanceof CategoryTreeItem) {
            if (element.id === 'configured_servers') {
                const servers = await ConfigManager.getServers(this.context);
                if (servers.length === 0) {
                    // [修改 / Changed] 空状态时显示两个选项
                    return [
                        new EmptyTreeItem('手动添加服务器', '输入主机/端口/密码', 'svc.addServer'),
                        new EmptyTreeItem('从 SSH Config 导入', '从 ~/.ssh/config 导入', 'svc.importFromSSH')
                    ];
                }
                return servers.map(server => new ServerTreeItem(server, this.context));
            } else if (element.id === 'local_ssh_servers') {
                const hosts = await SSHConfigParser.parseConfig();
                if (hosts.length === 0) {
                    return [new EmptyTreeItem('无本地 SSH 配置', '请在 ~/.ssh/config 中添加', undefined)];
                }
                return hosts.map(host => new LocalSshTreeItem(host));
            }
        } else if (element instanceof ServerTreeItem) {
            // [修改 / Changed] 服务器级别：显示服务器详情 + 工作区文件夹 + tmux 会话
            // Server level: show details + workspace folders + tmux sessions
            const children: TreeItem[] = [
                new ServerDetailItem('主机', element.server.host, 'server-environment'),
                new ServerDetailItem('端口', element.server.port.toString(), 'symbol-numeric'),
                new ServerDetailItem('用户名', element.server.username, 'account'),
                new ServerDetailItem('认证', element.server.authType === 'password' ? '密码' : '私钥', 'key'),
                new ServerDetailItem('路径', element.server.remotePath || '/', 'folder'),
            ];

            // [新增 / Added] 显示当前工作区中属于该服务器的所有文件夹
            // Show all workspace folders belonging to this server
            if (this.activeConnections) {
                const serverFolders: { remotePath: string; workspaceUri: string }[] = [];
                for (const conn of this.activeConnections.values()) {
                    if (conn.server.host === element.server.host &&
                        conn.server.port === element.server.port) {
                        serverFolders.push({
                            remotePath: conn.remotePath,
                            workspaceUri: conn.workspaceUri
                        });
                    }
                }

                if (serverFolders.length > 0) {
                    for (const folder of serverFolders) {
                        children.push(new WorkspaceFolderItem(
                            folder.remotePath,
                            element.server,
                            folder.workspaceUri
                        ));
                    }
                }
            }

            // tmux 会话分类节点（服务器级别，显示所有会话）
            // tmux sessions category (server level, shows all sessions)
            children.push(new TmuxCategoryItem(element.server));
            return children;

        } else if (element instanceof WorkspaceFolderItem) {
            // [新增 / Added] 工作区文件夹展开时显示 tmux 会话分类
            // Workspace folder expands to show tmux sessions
            return [new TmuxCategoryItem(element.server, element.remotePath)];

        } else if (element instanceof LocalSshTreeItem) {
            return [new TmuxCategoryItem(element.server)];

        } else if (element instanceof TmuxCategoryItem) {
            // [修改说明 / Change Note]
            // 基准版本：无条件调用 tmuxManager.listSessions() 显示所有会话
            // 修改内容：根据 TmuxCategoryItem.workDir 决定是否过滤
            //   - 有 workDir（工作区文件夹下）→ 调用 listSessionsForPath 按路径过滤
            //   - 无 workDir（服务器级别）→ 调用 listSessions 显示所有会话
            // Changes: Filter sessions by workDir when available (workspace folder context)
            //   - With workDir → call listSessionsForPath for path-filtered results
            //   - Without workDir (server level) → call listSessions for all sessions
            try {
                const sessions = element.workDir
                    ? await tmuxManager.listSessionsForPath(element.server, element.workDir)
                    : await tmuxManager.listSessions(element.server);
                if (sessions.length === 0) {
                    return [new EmptyTreeItem('无 tmux 会话', '右键可新建', undefined)];
                }
                return sessions.map(s => new TmuxSessionItem(s, element.server));
            } catch {
                return [new EmptyTreeItem('获取 tmux 会话失败', '请检查连接状态', undefined)];
            }
        }

        return [];
    }
}

/**
 * 服务器树项 / Server tree item
 */
class ServerTreeItem extends vscode.TreeItem {
    constructor(
        public readonly server: ServerConfig,
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        private context: vscode.ExtensionContext
    ) {
        super(server.name, vscode.TreeItemCollapsibleState.Collapsed);

        this.description = `${server.username}@${server.host}:${server.port}`;
        this.iconPath = new vscode.ThemeIcon('server');
        this.contextValue = 'server';

        this.command = {
            command: 'svc.treeItemClicked',
            title: '连接',
            arguments: [server]
        };
    }
}

/**
 * 服务器详情树项 / Server detail tree item
 */
class ServerDetailItem extends vscode.TreeItem {
    constructor(
        label: string,
        value: string,
        icon: string
    ) {
        super(`${label}: ${value}`, vscode.TreeItemCollapsibleState.None);
        this.iconPath = new vscode.ThemeIcon(icon);
        this.contextValue = 'serverDetail';
    }
}

/**
 * 空状态树项 / Empty state tree item
 */
class EmptyTreeItem extends vscode.TreeItem {
    constructor(message: string, description: string, commandName?: string) {
        super(message, vscode.TreeItemCollapsibleState.None);
        this.iconPath = new vscode.ThemeIcon('info');
        this.description = description;
        if (commandName) {
            this.command = {
                command: commandName,
                title: message
            };
        }
    }
}

/**
 * 分类目录树项 / Category tree item
 */
class CategoryTreeItem extends vscode.TreeItem {
    constructor(
        public readonly label: string,
        public readonly id: string,
        icon: string
    ) {
        super(label, vscode.TreeItemCollapsibleState.Expanded);
        this.iconPath = new vscode.ThemeIcon(icon);
        this.contextValue = 'category';
    }
}

/**
 * 本地 SSH 配置树项 / Local SSH config tree item
 */
class LocalSshTreeItem extends vscode.TreeItem {
    public readonly server: ServerConfig;

    constructor(public readonly hostInfo: SSHConfigHost) {
        // [修改 / Changed] 从 None 改为 Collapsed，使其可展开以显示 tmux 子节点
        // Changed from None to Collapsed to allow expanding for tmux child nodes
        super(hostInfo.name, vscode.TreeItemCollapsibleState.Collapsed);

        const targetHost = hostInfo.hostname || hostInfo.name;
        const targetUser = hostInfo.user || process.env.USER || 'root';
        const targetPort = hostInfo.port || 22;

        this.description = `${targetUser}@${targetHost}:${targetPort}`;
        this.iconPath = new vscode.ThemeIcon('terminal');
        this.contextValue = 'localSshHost';

        this.server = {
            id: `local_ssh_${hostInfo.name}`,
            name: hostInfo.name,
            host: targetHost,
            port: targetPort,
            username: targetUser,
            authType: hostInfo.identityFile ? 'privateKey' : 'password',
            privateKeyPath: hostInfo.identityFile,
            remotePath: undefined
        };

        this.command = {
            command: 'svc.treeItemClicked',
            title: '连接',
            arguments: [this.server]
        };
    }
}

/**
 * [新增 / Added]
 * 工作区文件夹树项（显示当前工作区中已打开的远程文件夹）
 * Workspace folder tree item (shows opened remote folders in workspace)
 */
class WorkspaceFolderItem extends vscode.TreeItem {
    constructor(
        public readonly remotePath: string,
        public readonly server: ServerConfig,
        public readonly workspaceUri: string
    ) {
        // 取路径最后一段作为显示名
        // Use last path segment as display name
        const folderName = remotePath.split('/').filter(s => s).pop() || remotePath;
        super(folderName, vscode.TreeItemCollapsibleState.Collapsed);

        this.description = remotePath;
        this.iconPath = new vscode.ThemeIcon('folder-opened');
        this.contextValue = 'workspaceFolder';
        this.tooltip = `工作区文件夹: ${remotePath}\n服务器: ${server.name}`;
    }
}

/**
 * [修改 / Changed]
 * tmux 会话分类树项（"tmux 会话" 折叠节点）
 * tmux sessions category tree item ("tmux 会话" collapsible node)
 * 新增可选 workDir 属性，用于新建会话时指定工作目录
 * Added optional workDir property for specifying work directory when creating new sessions
 */
class TmuxCategoryItem extends vscode.TreeItem {
    public readonly workDir?: string;

    constructor(public readonly server: ServerConfig, workDir?: string) {
        super('tmux 会话', vscode.TreeItemCollapsibleState.Collapsed);
        this.iconPath = new vscode.ThemeIcon('window');
        this.contextValue = 'tmuxCategory';
        this.workDir = workDir;
        this.tooltip = `查看 ${server.name} 上的 tmux 会话`;
    }
}

/**
 * [新增 / Added]
 * tmux 会话树项（单个 session 节点）
 * tmux session tree item (single session node)
 */
class TmuxSessionItem extends vscode.TreeItem {
    public readonly sessionName: string;
    public readonly server: ServerConfig;

    constructor(session: TmuxSession, server: ServerConfig) {
        super(session.name, vscode.TreeItemCollapsibleState.None);

        this.sessionName = session.name;
        this.server = server;

        const attachedIcon = session.attached ? '🟢' : '⚪';
        this.description = `${attachedIcon} ${session.windows} 窗口 | ${session.created}`;
        this.iconPath = new vscode.ThemeIcon(session.attached ? 'debug-start' : 'terminal');
        this.contextValue = 'tmuxSession';
        this.tooltip = `会话: ${session.name}\n窗口数: ${session.windows}\n创建时间: ${session.created}\n状态: ${session.attached ? '已附着' : '未附着'}`;

        // 点击 → attach 到该 session / Click → attach to this session
        this.command = {
            command: 'svc.tmux.attach',
            title: '进入 tmux 会话',
            arguments: [this]
        };
    }
}

/**
 * 注册服务器树视图
 * Register server tree view
 *
 * [修改说明 / Change Note]
 * 基准版本：原始 registerServerTreeView（不接收外部引用，无 tmux 命令）
 * 修改内容：新增 activeConnections / terminalManager / outputChannel 参数并注册 tmux 命令
 * Changes: Added activeConnections / terminalManager / outputChannel params and tmux commands
 */
export function registerServerTreeView(
    context: vscode.ExtensionContext,
    activeConnections: Map<string, ConnectionContext>,
    terminalManager: SSHTerminalManager,
    outputChannel: vscode.OutputChannel
): void {
    const treeDataProvider = new ServerTreeDataProvider(context);
    treeDataProvider.setActiveConnections(activeConnections);

    const treeView = vscode.window.createTreeView('svcServers', {
        treeDataProvider,
        showCollapseAll: true
    });

    // 刷新命令 / Refresh command
    context.subscriptions.push(
        vscode.commands.registerCommand('svc.refreshServers', () => {
            treeDataProvider.refresh();
        })
    );

    // 树项点击 / Tree item click
    context.subscriptions.push(
        vscode.commands.registerCommand('svc.treeItemClicked', async (server: ServerConfig) => {
            vscode.commands.executeCommand('svc.connectToServer', server);
        })
    );

    // 编辑服务器 / Edit server
    context.subscriptions.push(
        vscode.commands.registerCommand('svc.editServer', async (item: ServerTreeItem) => {
            const server = item.server;

            const name = await vscode.window.showInputBox({
                prompt: '服务器名称',
                value: server.name,
                ignoreFocusOut: true
            });
            if (!name) { return; }

            const host = await vscode.window.showInputBox({
                prompt: 'SSH 主机地址',
                value: server.host,
                ignoreFocusOut: true
            });
            if (!host) { return; }

            const portStr = await vscode.window.showInputBox({
                prompt: 'SSH 端口',
                value: server.port.toString(),
                ignoreFocusOut: true
            });
            if (!portStr) { return; }

            const username = await vscode.window.showInputBox({
                prompt: 'SSH 用户名',
                value: server.username,
                ignoreFocusOut: true
            });
            if (!username) { return; }

            const defaultPath = username === 'root' ? '/root' : `/home/${username}`;
            const remotePath = await vscode.window.showInputBox({
                prompt: '远程工作目录',
                value: server.remotePath || defaultPath,
                ignoreFocusOut: true
            });

            const updatedServer: ServerConfig = {
                ...server,
                name,
                host,
                port: parseInt(portStr),
                username,
                remotePath: remotePath || undefined
            };

            await ConfigManager.updateServer(context, updatedServer);
            treeDataProvider.refresh();
            vscode.window.showInformationMessage(`服务器 "${name}" 已更新`);
        })
    );

    // 删除服务器 / Delete server
    context.subscriptions.push(
        vscode.commands.registerCommand('svc.deleteServer', async (item: ServerTreeItem) => {
            const server = item.server;

            const confirm = await vscode.window.showWarningMessage(
                `确定要删除服务器 "${server.name}" 吗？`,
                { modal: true },
                '删除', '取消'
            );

            if (confirm === '删除') {
                await ConfigManager.removeServer(context, server.id);
                treeDataProvider.refresh();
                vscode.window.showInformationMessage(`服务器 "${server.name}" 已删除`);
            }
        })
    );

    // 连接到服务器 / Connect to server
    context.subscriptions.push(
        vscode.commands.registerCommand('svc.connectToServer', async (arg: any) => {
            let server: ServerConfig | undefined;
            if (arg && arg.server) {
                server = arg.server;
            } else {
                server = arg;
            }
            if (server) {
                vscode.commands.executeCommand('svc.connectWithServer', server);
            }
        })
    );

    // ========================= [新增 tmux 命令 / Added tmux commands] =========================

    // 进入 tmux 会话 / Attach to tmux session
    context.subscriptions.push(
        vscode.commands.registerCommand('svc.tmux.attach', async (item: TmuxSessionItem) => {
            if (!item) { return; }
            try {
                outputChannel.appendLine(`🔗 正在 attach 到 tmux 会话: ${item.sessionName}@${item.server.name}`);
                const terminal = await terminalManager.attachTmuxSession(
                    item.server, item.sessionName, outputChannel
                );
                terminal.show();
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`进入 tmux 会话失败: ${msg}`);
                outputChannel.appendLine(`❌ tmux attach 失败: ${msg}`);
            }
        })
    );

    // 新建 tmux 会话 / Create new tmux session
    context.subscriptions.push(
        vscode.commands.registerCommand('svc.tmux.new', async (item: TmuxCategoryItem) => {
            if (!item) { return; }

            const name = await vscode.window.showInputBox({
                prompt: '输入新的 tmux 会话名称',
                placeHolder: '例如: work、debug、train_exp1',
                validateInput: (val) => {
                    if (!val.trim()) { return '名称不能为空'; }
                    if (/[.:]/.test(val)) { return '名称不能包含 . 或 :'; }
                    return null;
                }
            });
            if (!name) { return; }

            try {
                // [修改 / Changed] 优先使用 TmuxCategoryItem 上的 workDir（来自工作区文件夹上下文）
                // Prefer workDir from TmuxCategoryItem (from workspace folder context)
                let workDir: string | undefined = item.workDir;
                if (!workDir) {
                    // 退步从活跃连接中查找
                    for (const conn of activeConnections.values()) {
                        if (conn.server.host === item.server.host) {
                            workDir = conn.remotePath;
                            break;
                        }
                    }
                }

                await tmuxManager.newSession(item.server, name, workDir);
                outputChannel.appendLine(`✅ 已创建 tmux 会话: ${name}@${item.server.name}`);
                vscode.window.showInformationMessage(`已创建 tmux 会话: ${name}`);
                treeDataProvider.refresh();
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`创建 tmux 会话失败: ${msg}`);
            }
        })
    );

    // 刷新 tmux 会话列表 / Refresh tmux sessions
    context.subscriptions.push(
        vscode.commands.registerCommand('svc.tmux.refresh', () => {
            treeDataProvider.refresh();
        })
    );

    // 重命名 tmux 会话 / Rename tmux session
    context.subscriptions.push(
        vscode.commands.registerCommand('svc.tmux.rename', async (item: TmuxSessionItem) => {
            if (!item) { return; }

            const newName = await vscode.window.showInputBox({
                prompt: `重命名 tmux 会话: ${item.sessionName}`,
                value: item.sessionName,
                validateInput: (val) => {
                    if (!val.trim()) { return '名称不能为空'; }
                    if (/[.:]/.test(val)) { return '名称不能包含 . 或 :'; }
                    return null;
                }
            });
            if (!newName || newName === item.sessionName) { return; }

            try {
                await tmuxManager.renameSession(item.server, item.sessionName, newName);
                outputChannel.appendLine(`✅ 已重命名 tmux 会话: ${item.sessionName} → ${newName}`);
                vscode.window.showInformationMessage(`已重命名: ${item.sessionName} → ${newName}`);
                treeDataProvider.refresh();
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`重命名失败: ${msg}`);
            }
        })
    );

    // 删除 tmux 会话 / Kill tmux session
    context.subscriptions.push(
        vscode.commands.registerCommand('svc.tmux.kill', async (item: TmuxSessionItem) => {
            if (!item) { return; }

            const confirm = await vscode.window.showWarningMessage(
                `确定要删除 tmux 会话 "${item.sessionName}" 吗？\n这将终止会话中所有进程。`,
                { modal: true },
                '删除', '取消'
            );

            if (confirm !== '删除') { return; }

            try {
                await tmuxManager.killSession(item.server, item.sessionName);
                outputChannel.appendLine(`🗑️ 已删除 tmux 会话: ${item.sessionName}@${item.server.name}`);
                vscode.window.showInformationMessage(`已删除 tmux 会话: ${item.sessionName}`);
                treeDataProvider.refresh();
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`删除失败: ${msg}`);
            }
        })
    );

    context.subscriptions.push(treeView);
}
