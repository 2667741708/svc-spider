import { Client } from 'ssh2';
import { ServerConfig } from './configManager';
import * as fs from 'fs';

// [新增文件 / New File]
// 基准版本：无（全新文件）
// 新增原因：提供独立的 tmux 会话管理能力，供侧栏树视图调用，实现远程服务器 tmux 会话的列出/新建/删除/重命名
// Reason: Provide standalone tmux session management capability for the sidebar tree view,
//         enabling list/create/kill/rename of tmux sessions on remote servers

/**
 * tmux 会话信息 / tmux session info
 */
export interface TmuxSession {
    /** 会话名称 / session name */
    name: string;
    /** 会话中打开的窗口数量 / number of windows */
    windows: number;
    /** 创建时间字符串 / creation time string */
    created: string;
    /** 会话是否有客户端附着 / whether the session has a client attached */
    attached: boolean;
    // [新增 / Added] 会话当前活跃 pane 的工作目录
    // Current working directory of the session's active pane
    /** 会话当前活跃 pane 的工作目录 / Current working directory of the active pane */
    currentPath: string;
}

/**
 * tmux 会话管理器
 * 通过 SSH 执行 tmux 命令操作远程服务器上的会话
 * Manages tmux sessions on remote servers via SSH command execution
 */
export class TmuxManager {

    /**
     * 执行远程 SSH 命令并返回 stdout（内部工具方法）
     * Execute a remote SSH command and return stdout (internal helper)
     */
    private runSSHCommand(server: ServerConfig, command: string): Promise<string> {
        return new Promise(async (resolve, reject) => {
            const client = new Client();

            const config: Record<string, unknown> = {
                host: server.host,
                port: server.port,
                username: server.username,
                readyTimeout: 10000,
            };

            // 认证配置 / Auth config
            if (server.privateKeyPath) {
                try {
                    config.privateKey = await fs.promises.readFile(server.privateKeyPath, 'utf8');
                    if (server.password) { config.passphrase = server.password; }
                } catch {
                    reject(new Error(`无法读取私钥: ${server.privateKeyPath}`));
                    return;
                }
            } else if (server.password) {
                config.password = server.password;
            } else {
                const homeDir = process.env.HOME || process.env.USERPROFILE || '';
                const defaultKeys = [
                    `${homeDir}/.ssh/id_rsa`,
                    `${homeDir}/.ssh/id_ed25519`,
                    `${homeDir}/.ssh/id_ecdsa`
                ];
                let foundKey = false;
                for (const keyPath of defaultKeys) {
                    try {
                        await fs.promises.access(keyPath);
                        config.privateKey = await fs.promises.readFile(keyPath, 'utf8');
                        foundKey = true;
                        break;
                    } catch { /* continue */ }
                }
                if (!foundKey && process.env.SSH_AUTH_SOCK) {
                    config.agent = process.env.SSH_AUTH_SOCK;
                }
            }

            client.on('ready', () => {
                client.exec(command, (err, stream) => {
                    if (err) {
                        client.end();
                        reject(err);
                        return;
                    }

                    let stdout = '';
                    let stderr = '';

                    stream.on('data', (data: Buffer) => { stdout += data.toString(); });
                    stream.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
                    stream.on('close', (code: number) => {
                        client.end();
                        if (code === 0 || stdout) {
                            resolve(stdout);
                        } else {
                            // tmux ls 在无 session 时返回 code=1，stderr 含 "no server running"
                            // tmux ls returns code=1 with "no server running" when no sessions exist
                            if (stderr.includes('no server running') || stderr.includes('No such file')) {
                                resolve('');
                            } else {
                                reject(new Error(stderr || `命令退出码: ${code}`));
                            }
                        }
                    });
                });
            });

            client.on('error', (err) => { reject(err); });
            client.connect(config);
        });
    }

    /**
     * 列出远程服务器上所有 tmux 会话
     * List all tmux sessions on the remote server
     * @returns 会话列表，tmux 未安装或无会话时返回空数组
     *          Session list; returns empty array if tmux not installed or no sessions
     */
    // [修改说明 / Change Note]
    // 基准版本：原始 listSessions（仅查询 session_name/session_windows/session_created/session_attached）
    // 修改内容：新增 #{pane_current_path} 输出字段，记录每个会话活跃 pane 的当前工作目录
    // Changes: Added #{pane_current_path} output field to track active pane's current working directory
    async listSessions(server: ServerConfig): Promise<TmuxSession[]> {
        try {
            // 使用 -F 机器可读格式，避免默认输出的解析问题
            // Use -F machine-readable format to avoid parsing issues with default output
            // [修改 / Changed] 新增 #{pane_current_path} 获取会话活跃 pane 的当前路径
            // Added #{pane_current_path} to get the active pane's current path
            const output = await this.runSSHCommand(
                server,
                `tmux list-sessions -F '#{session_name}\t#{session_windows}\t#{session_created}\t#{session_attached}\t#{pane_current_path}' 2>/dev/null || true`
            );

            if (!output.trim()) { return []; }

            return output.trim().split('\n')
                .filter(line => line.trim())
                .map(line => {
                    const parts = line.split('\t');
                    return {
                        name: parts[0] || '',
                        windows: parseInt(parts[1] || '0', 10),
                        created: parts[2]
                            ? new Date(parseInt(parts[2], 10) * 1000).toLocaleString('zh-CN')
                            : '',
                        attached: parts[3] === '1',
                        // [新增 / Added] 解析 pane_current_path
                        currentPath: parts[4] || ''
                    };
                })
                .filter(s => s.name);
        } catch {
            return [];
        }
    }

    /**
     * [新增 / Added]
     * 列出远程服务器上属于指定工作目录的 tmux 会话
     * List tmux sessions on the remote server that belong to a specific working directory
     * @param server 服务器配置 / server config
     * @param workDir 工作目录路径 / working directory path
     * @returns 过滤后的会话列表 / Filtered session list
     *
     * 过滤逻辑：会话的 currentPath 以 workDir 为前缀即视为属于该工作目录
     * Filter logic: session's currentPath starts with workDir prefix
     */
    async listSessionsForPath(server: ServerConfig, workDir: string): Promise<TmuxSession[]> {
        const allSessions = await this.listSessions(server);
        // 标准化路径：确保 workDir 末尾无斜杠，便于前缀匹配
        // Normalize path: ensure workDir has no trailing slash for prefix matching
        const normalizedDir = workDir.replace(/\/+$/, '');
        return allSessions.filter(s => {
            const sessionDir = s.currentPath.replace(/\/+$/, '');
            // 精确匹配或子目录匹配
            // Exact match or subdirectory match
            return sessionDir === normalizedDir || sessionDir.startsWith(normalizedDir + '/');
        });
    }

    /**
     * 在远程服务器上新建 tmux 会话（后台分离模式）
     * Create a new detached tmux session on the remote server
     */
    async newSession(server: ServerConfig, name: string, workDir?: string): Promise<void> {
        // 合法化会话名（tmux 名称不允许包含 . 和 :）
        // Sanitize session name (tmux names cannot contain . or :)
        const safeName = name.replace(/[.:]/g, '_');
        const cdPart = workDir ? `-c "${workDir}"` : '';

        // [修改说明 / Change Note]
        // 基准版本：仅执行 tmux new-session
        // 修改原因：用户反馈普通 tmux 会话无法滚轮查看历史输出
        // Reason: User reported that regular tmux sessions don't support mouse wheel scrolling
        // 新增：创建后自动设置 mouse on（支持滚轮翻看历史）和 history-limit 100000（大历史缓冲区）
        // Added: Auto-set mouse on (wheel scroll support) and history-limit 100000 (large history buffer)
        await this.runSSHCommand(
            server,
            `tmux new-session -d -s "${safeName}" ${cdPart} && tmux set-option -t "${safeName}" mouse on && tmux set-option -t "${safeName}" history-limit 100000 2>&1`
        );
    }

    /**
     * 删除远程 tmux 会话 / Kill a tmux session on the remote server
     */
    async killSession(server: ServerConfig, name: string): Promise<void> {
        await this.runSSHCommand(server, `tmux kill-session -t "${name}" 2>&1`);
    }

    /**
     * 重命名远程 tmux 会话 / Rename a tmux session on the remote server
     */
    async renameSession(server: ServerConfig, oldName: string, newName: string): Promise<void> {
        const safeName = newName.replace(/[.:]/g, '_');
        await this.runSSHCommand(server, `tmux rename-session -t "${oldName}" "${safeName}" 2>&1`);
    }
}

/** 全局单例 / Global singleton for reuse by tree view provider */
export const tmuxManager = new TmuxManager();
