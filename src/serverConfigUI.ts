import * as vscode from 'vscode';
import { ConfigManager, ServerConfig } from './configManager';
import { SSHConfigParser } from './sshConfigParser';

export class ServerConfigUI {
    static async showAddServerDialog(context: vscode.ExtensionContext): Promise<ServerConfig | undefined> {
        // 第一阶段：智能解析
        const smartString = await vscode.window.showInputBox({
            prompt: '智能解析（可选）',
            placeHolder: '例如: root@192.168.1.100 -p 22 password 或直接回车跳过',
            ignoreFocusOut: true,
        });

        let parsedHost = '';
        let parsedUsername = '';
        let parsedPort = '';
        let parsedPassword = '';
        // [新增 / Added] SSH Config 别名解析时可能填充的额外字段
        let parsedName = '';           // SSH 别名作为显示名 / SSH alias as display name
        let parsedPrivateKeyPath = ''; // 从 SSH Config 获取的私钥路径 / Private key from SSH Config
        let parsedAuthType: 'password' | 'privateKey' | '' = '';

        if (smartString && smartString.trim()) {
            let str = smartString.trim();

            // [修改说明 / Change Note]
            // 基准版本：旧版 serverConfigUI.ts（智能解析仅支持 user@host 格式）
            // 修改原因：用户输入 "ssh c201" 或 "c201" 时，应查找 ~/.ssh/config 中的 Host 别名并自动解析
            // Reason: When user inputs "ssh c201" or just "c201", look up SSH config Host alias and resolve automatically

            // 去除前导 "ssh " 命令前缀（用户可能直接粘贴终端命令）
            // Strip leading "ssh " prefix (user may paste terminal command directly)
            if (str.toLowerCase().startsWith('ssh ')) {
                str = str.substring(4).trim();
            }

            // 第一步：尝试解析 user@host 格式
            const userHostMatch = str.match(/^([a-zA-Z0-9_\-.]+)@([a-zA-Z0-9_\-.]+)/);
            if (userHostMatch) {
                parsedUsername = userHostMatch[1];
                parsedHost = userHostMatch[2];
            } else {
                // 退步找 IP 地址
                const ipMatch = str.match(/(?:[0-9]{1,3}\.){3}[0-9]{1,3}/);
                if (ipMatch) {
                    parsedHost = ipMatch[0];
                }
            }

            // [新增 / Added] 如果未找到 IP/host，尝试将输入作为 SSH Config 别名查找
            // If no IP/host found, try looking up input as an SSH config alias
            if (!parsedHost) {
                // 提取第一个单词作为可能的别名
                const possibleAlias = str.split(/\s+/)[0];
                if (possibleAlias) {
                    try {
                        const sshHosts = await SSHConfigParser.parseConfig();
                        const matched = sshHosts.find(h => 
                            h.name.toLowerCase() === possibleAlias.toLowerCase()
                        );
                        if (matched) {
                            // 从 SSH Config 条目填充所有字段
                            // Populate all fields from SSH Config entry
                            parsedHost = matched.hostname || matched.name;
                            parsedUsername = matched.user || '';
                            parsedPort = matched.port ? String(matched.port) : '';
                            parsedName = matched.name;  // 使用别名作为显示名 / Use alias as display name
                            if (matched.identityFile) {
                                parsedPrivateKeyPath = matched.identityFile;
                                parsedAuthType = 'privateKey' as const;
                            }
                        }
                    } catch {
                        // SSH Config 解析失败时忽略，继续手动流程
                        // Ignore SSH config parse failure, continue with manual flow
                    }
                }
            }

            // 也对 user@host 格式中的 host 部分尝试 SSH Config 查找
            // Also try SSH Config lookup for the host part in user@host format
            if (parsedHost && !parsedHost.includes('.') && !parsedHost.match(/^[0-9]/)) {
                // host 看起来像别名（非 IP、非域名）
                // host looks like an alias (not IP, not FQDN)
                try {
                    const sshHosts = await SSHConfigParser.parseConfig();
                    const matched = sshHosts.find(h =>
                        h.name.toLowerCase() === parsedHost.toLowerCase()
                    );
                    if (matched) {
                        // 用实际主机名替换别名
                        // Replace alias with actual hostname
                        if (matched.hostname) { parsedHost = matched.hostname; }
                        if (!parsedUsername && matched.user) { parsedUsername = matched.user; }
                        if (!parsedPort && matched.port) { parsedPort = String(matched.port); }
                        if (!parsedName) { parsedName = matched.name; }
                        if (matched.identityFile && !parsedPrivateKeyPath) {
                            parsedPrivateKeyPath = matched.identityFile;
                            parsedAuthType = 'privateKey' as const;
                        }
                    }
                } catch { /* ignore */ }
            }

            // 第二步：解析端口 port
            const portMatch = str.match(/(?:-p|-P|port)\s*(\d{1,5})/i);
            if (portMatch && !parsedPort) {
                parsedPort = portMatch[1];
            }

            // 第三步：提取可能剩下的单词作为密码
            let remainStr = str;
            if (userHostMatch) { remainStr = remainStr.replace(userHostMatch[0], ''); }
            else if (parsedHost) { remainStr = remainStr.replace(parsedHost, ''); }
            if (portMatch) { remainStr = remainStr.replace(portMatch[0], ''); }

            remainStr = remainStr.trim();
            if (remainStr && !/\s/.test(remainStr) && !parsedPrivateKeyPath) {
                parsedPassword = remainStr;
            }
        }

        // 第二阶段：逐个字段确认

        const name = parsedName || parsedHost || await vscode.window.showInputBox({
            prompt: '服务器名称',
            placeHolder: '例如: 训练服务器',
            ignoreFocusOut: true,
            validateInput: (value) => {
                return value.trim() ? null : '服务器名称不能为空';
            }
        });
        if (!name) { return undefined; }

        const host = parsedHost ? parsedHost : await vscode.window.showInputBox({
            prompt: 'SSH 主机地址',
            placeHolder: '例如: 192.168.1.100 或 server.example.com',
            ignoreFocusOut: true,
            validateInput: (value) => {
                return value.trim() ? null : '主机地址不能为空';
            }
        });
        if (!host) { return undefined; }

        const portStr = parsedPort ? parsedPort : await vscode.window.showInputBox({
            prompt: 'SSH 端口',
            value: '22',
            ignoreFocusOut: true,
            validateInput: (value) => {
                const port = parseInt(value);
                return (!isNaN(port) && port > 0 && port < 65536) ? null : '请输入有效的端口号 (1-65535)';
            }
        });
        if (!portStr) { return undefined; }
        const port = parseInt(portStr);

        const username = parsedUsername ? parsedUsername : await vscode.window.showInputBox({
            prompt: 'SSH 用户名',
            placeHolder: '例如: root, ubuntu',
            ignoreFocusOut: true,
            validateInput: (value) => {
                return value.trim() ? null : '用户名不能为空';
            }
        });
        if (!username) { return undefined; }

        let authType: { value: 'password' | 'privateKey', label?: string } | undefined;
        if (parsedAuthType) {
            authType = { value: parsedAuthType };
        } else if (parsedPassword) {
            authType = { value: 'password' };
        } else {
            authType = await vscode.window.showQuickPick(
                [
                    { label: '密码认证', value: 'password' as const },
                    { label: '私钥认证', value: 'privateKey' as const }
                ],
                { placeHolder: '选择认证方式', ignoreFocusOut: true }
            );
        }
        if (!authType) { return undefined; }

        let password: string | undefined;
        let privateKeyPath: string | undefined;

        if (authType.value === 'password') {
            password = parsedPassword ? parsedPassword : await vscode.window.showInputBox({
                prompt: 'SSH 密码',
                password: true,
                ignoreFocusOut: true,
                validateInput: (value) => {
                    return value ? null : '密码不能为空';
                }
            });
            if (!password) { return undefined; }
        } else {
            // 优先使用从 SSH Config 解析到的私钥路径
            // Prefer private key path from SSH Config
            if (parsedPrivateKeyPath) {
                privateKeyPath = parsedPrivateKeyPath;
            } else {
                const keyPath = await vscode.window.showInputBox({
                    prompt: '私钥文件路径',
                    placeHolder: '例如: C:\\Users\\YourName\\.ssh\\id_rsa 或 ~/.ssh/id_rsa',
                    ignoreFocusOut: true,
                    validateInput: (value) => {
                        return value.trim() ? null : '私钥路径不能为空';
                    }
                });
                if (!keyPath) { return undefined; }
                privateKeyPath = keyPath;
            }
        }

        const defaultPath = username === 'root' ? '/root' : `/home/${username}`;
        const remotePath = await vscode.window.showInputBox({
            prompt: '远程工作目录（可选）',
            placeHolder: '例如: /home/user/projects',
            value: defaultPath,
            ignoreFocusOut: true
        });

        const server: ServerConfig = {
            id: Date.now().toString(),
            name,
            host,
            port,
            username,
            authType: authType.value,
            password,
            privateKeyPath,
            remotePath: remotePath || undefined
        };

        await ConfigManager.addServer(context, server);
        vscode.window.showInformationMessage(`服务器配置 "${name}" 已保存`);

        return server;
    }

    static async showSelectServerDialog(context: vscode.ExtensionContext): Promise<ServerConfig | undefined> {
        const servers = await ConfigManager.getServers(context);

        const items = [
            ...servers.map(s => ({
                label: s.name,
                description: `${s.username}@${s.host}:${s.port}`,
                detail: s.remotePath || '/',
                server: s
            })),
            {
                label: '$(add) 添加新服务器',
                description: '',
                detail: '手动配置新的 SSH 服务器',
                server: null as ServerConfig | null
            },
            {
                label: '$(file-code) 从 SSH Config 导入',
                description: '',
                detail: '从 ~/.ssh/config 导入服务器配置',
                server: 'import' as const
            }
        ];

        const placeholder = servers.length === 0 ? '尚未配置服务器，请选择操作' : '选择要连接的服务器';
        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: placeholder,
            ignoreFocusOut: true
        });

        if (!selected) { return undefined; }

        if (selected.server === null) {
            return await this.showAddServerDialog(context);
        }

        if (selected.server === 'import') {
            return await this.showImportFromSSHConfig(context);
        }

        return selected.server;
    }

    static async showImportFromSSHConfig(context: vscode.ExtensionContext): Promise<ServerConfig | undefined> {
        try {
            const sshHosts = await SSHConfigParser.parseConfig();

            if (sshHosts.length === 0) {
                vscode.window.showInformationMessage('未找到 SSH config 或没有可用的主机配置');
                return undefined;
            }

            const hostItems = sshHosts.map(h => ({
                label: h.name,
                description: h.hostname ? `${h.user || '?'}@${h.hostname}${h.port ? ':' + h.port : ''}` : '',
                detail: h.identityFile || '使用密码认证',
                host: h
            }));

            const selected = await vscode.window.showQuickPick(hostItems, {
                placeHolder: '选择要导入的 SSH 主机',
                ignoreFocusOut: true
            });

            if (!selected) { return undefined; }

            const h = selected.host;

            const password = await vscode.window.showInputBox({
                prompt: `${h.name} 的密码（使用私钥可留空）`,
                password: true,
                ignoreFocusOut: true
            });

            const username = h.user || 'root';
            const server: ServerConfig = {
                id: Date.now().toString(),
                name: h.name,
                host: h.hostname || h.name,
                port: h.port || 22,
                username: username,
                authType: h.identityFile ? 'privateKey' : 'password',
                password: password || undefined,
                privateKeyPath: h.identityFile,
                remotePath: username === 'root' ? '/root' : `/home/${username}`
            };

            await ConfigManager.addServer(context, server);
            vscode.window.showInformationMessage(`已导入: ${server.name}`);

            return server;
        } catch (error) {
            vscode.window.showErrorMessage(`导入失败: ${error}`);
            return undefined;
        }
    }

    static async showManageServersDialog(context: vscode.ExtensionContext): Promise<void> {
        const servers = await ConfigManager.getServers(context);

        if (servers.length === 0) {
            vscode.window.showInformationMessage('没有配置的服务器');
            return;
        }

        const items = servers.map(s => ({
            label: s.name,
            description: `${s.username}@${s.host}:${s.port}`,
            detail: s.remotePath || '/',
            server: s
        }));

        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: '选择要管理的服务器'
        });

        if (!selected) { return; }

        const action = await vscode.window.showQuickPick(
            [
                { label: '$(edit) 编辑', value: 'edit' },
                { label: '$(trash) 删除', value: 'delete' }
            ],
            { placeHolder: `管理服务器: ${selected.server.name}` }
        );

        if (!action) { return; }

        if (action.value === 'delete') {
            const confirm = await vscode.window.showWarningMessage(
                `确定要删除服务器 "${selected.server.name}" 吗？`,
                { modal: true },
                '删除'
            );
            if (confirm) {
                await ConfigManager.removeServer(context, selected.server.id);
                vscode.window.showInformationMessage(`服务器 "${selected.server.name}" 已删除`);
            }
        } else if (action.value === 'edit') {
            vscode.window.showInformationMessage('编辑功能即将推出');
            // TODO: 实现编辑功能
        }
    }
}
