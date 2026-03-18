import * as vscode from 'vscode';
import { Client, ClientChannel } from 'ssh2';
import { ServerConfig } from './configManager';
import * as fs from 'fs';

/**
 * SSH 终端管理器
 * 提供远程 SSH 终端功能
 */
export class SSHTerminalManager {
    // [Mod] 移除原有的单例 PTY 缓存注释 - 这一直是正确的
    // 每次 createTerminal 均返回独立终端实例，避免多个面板共享 PTY

    /** 终端计数，用于生成唯一名字 / Terminal counter for unique naming */
    private terminalCount = 0;

    /**
     * 创建纯净 SSH 终端（每次调用均返回独立实例，不强制进入 tmux）
     * Create a clean SSH terminal (always returns an independent instance, no forced tmux attach)
     *
     * [修改说明 / Change Note]
     * 基准版本：旧版 sshTerminal.ts（强制 tmux attach 到固定 session）
     * 修改原因：旧逻辑导致每次开终端都进入同一 session，关闭 VS Code 终端面板会 kill整个 tmux session
     * Reason: Old logic forced attach to a fixed session, closing the panel would kill the entire tmux session
     */
    async createTerminal(
        server: ServerConfig,
        remotePath: string,
        outputChannel: vscode.OutputChannel
    ): Promise<vscode.Terminal> {
        this.terminalCount++;
        const sshTerminal = new SSHTerminal(server, remotePath, outputChannel);

        const terminal = vscode.window.createTerminal({
            name: `SSH: ${server.name} #${this.terminalCount}`,
            pty: sshTerminal
        });

        return terminal;
    }

    /**
     * 在新终端中 attach 到指定 tmux 会话
     * Attach to a specific tmux session in a new VS Code terminal
     *
     * [新增 / Added]
     * 供左侧面板点击 tmux 会话树节点时调用
     * Called when user clicks a tmux session node in the sidebar
     */
    async attachTmuxSession(
        server: ServerConfig,
        sessionName: string,
        outputChannel: vscode.OutputChannel
    ): Promise<vscode.Terminal> {
        this.terminalCount++;
        const sshTerminal = new SSHTerminal(server, undefined, outputChannel, sessionName);

        const terminal = vscode.window.createTerminal({
            name: `tmux: ${sessionName}@${server.name}`,
            pty: sshTerminal
        });

        return terminal;
    }

    /**
     * 释放资源（各终端的生命周期由 VS Code 独立管理）
     * Dispose resources (each terminal's lifecycle is managed independently by VS Code)
     */
    dispose(): void {
        // 每个终端独立管理自己的 SSH 连接，无需集中清理
    }
}

/**
 * SSH 伪终端实现
 * SSH Pseudoterminal implementation
 */
class SSHTerminal implements vscode.Pseudoterminal {
    private writeEmitter = new vscode.EventEmitter<string>();
    onDidWrite: vscode.Event<string> = this.writeEmitter.event;

    private closeEmitter = new vscode.EventEmitter<number>();
    onDidClose: vscode.Event<number> = this.closeEmitter.event;

    private sshClient: Client;
    private stream: ClientChannel | undefined;
    private dimensions: vscode.TerminalDimensions = { rows: 30, columns: 120 };

    /** PTY 是否仍然活跃（SSH 连接未关闭）/ Whether PTY is alive */
    public isAlive = true;

    /** 是否正在初始化中 / Initializing phase flag */
    private isInitializing = true;

    /**
     * @param server - 服务器配置 / server config
     * @param remotePath - 远程路径（如果为纯净 shell）/ remote path (for clean shell mode)
     * @param outputChannel - VS Code 输出通道 / VS Code output channel
     * @param tmuxSessionName - 如果指定此参数，则 attach 到该 tmux 会话而非纯净 shell
     *                          If specified, attach to this tmux session instead of a clean shell
     */
    constructor(
        private server: ServerConfig,
        private remotePath: string | undefined,
        private outputChannel: vscode.OutputChannel,
        private tmuxSessionName?: string  // [新增参数 / Added param] attach 模式的 session 名
    ) {
        this.sshClient = new Client();
    }

    async open(initialDimensions: vscode.TerminalDimensions | undefined): Promise<void> {
        if (initialDimensions) {
            this.dimensions = initialDimensions;
        }

        // 显示加载提示（初始化期间后续输出会被抑制）
        this.writeEmitter.fire('\r\n  🔄 正在连接到远程服务器...\r\n');

        try {
            await this.connect();
        } catch (error) {
            this.isInitializing = false;
            this.isAlive = false;
            this.writeEmitter.fire(`\r\n❌ SSH 连接失败: ${error}\r\n`);
            this.closeEmitter.fire(1);
        }
    }

    private async connect(): Promise<void> {
        const config: Record<string, unknown> = {
            host: this.server.host,
            port: this.server.port,
            username: this.server.username,
            readyTimeout: 20000,
        };

        // 配置认证
        if (this.server.privateKeyPath) {
            try {
                config.privateKey = await fs.promises.readFile(this.server.privateKeyPath, 'utf8');
                if (this.server.password) {
                    config.passphrase = this.server.password;
                }
            } catch (error) {
                throw new Error(`无法读取私钥: ${error}`);
            }
        } else if (this.server.password) {
            config.password = this.server.password;
        } else {
            // 回退尝试加载默认私钥或 ssh-agent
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
                    try {
                        config.privateKey = await fs.promises.readFile(keyPath, 'utf8');
                        foundKey = true;
                        break;
                    } catch (e) {
                        // ignore
                    }
                } catch {
                    // ignore file not found
                }
            }

            if (!foundKey && process.env.SSH_AUTH_SOCK) {
                config.agent = process.env.SSH_AUTH_SOCK;
            }
        }

        return new Promise((resolve, reject) => {
            this.sshClient.on('ready', () => {
                this.outputChannel.appendLine(`✅ SSH 终端已连接: ${this.server.name}`);

                this.sshClient.shell({
                    rows: this.dimensions.rows,
                    cols: this.dimensions.columns,
                    term: 'xterm-256color'
                }, (err: Error | undefined, stream: ClientChannel) => {
                    if (err) {
                        reject(err);
                        return;
                    }

                    this.stream = stream;

                    // 将远程输出写入终端（初始化期间抑制输出）
                    stream.on('data', (data: Buffer) => {
                        if (this.isInitializing) {
                            // 初始化阶段：抑制 SSH 登录横幅、tmux/cd 命令回显
                            return;
                        }
                        this.writeEmitter.fire(data.toString());
                    });

                    stream.on('close', () => {
                        this.isAlive = false;
                        this.isInitializing = false;
                        this.closeEmitter.fire(0);
                    });

                    stream.stderr.on('data', (data: Buffer) => {
                        if (this.isInitializing) { return; }
                        this.writeEmitter.fire(data.toString());
                    });

                    // [修改说明 / Change Note]
                    // 基准版本：旧版 sshTerminal.ts（硬编码 tmux new-session -d -s svc_term_... && tmux attach）
                    // 修改原因：
                    //   1. 固定 session 名导致每次都 attach 同一会话，用户体验差
                    //   2. 关闭 VS Code 终端面板时 stream.end() 会结束 shell，从而 kill 整个 tmux session
                    // Change reason:
                    //   1. Fixed session name caused every terminal to attach the same session
                    //   2. Closing VS Code terminal panel called stream.end() which killed the entire tmux session
                    //
                    // 新逻辑：
                    //   - 若构造函数传入 tmuxSessionName，则 attach 到指定 session（由侧栏点击触发）
                    //   - 否则，创建纯净 shell 并 cd 到目标路径（打开终端不再强制进 tmux）
                    // New logic:
                    //   - If tmuxSessionName is provided, attach to that session (triggered by sidebar click)
                    //   - Otherwise, create a clean shell and cd to target path
                    setTimeout(() => {
                        const finishInit = () => {
                            this.isInitializing = false;
                            this.writeEmitter.fire('\x1b[2J\x1b[H'); // 清屏 / clear screen
                            stream.write('clear\n');
                        };

                        if (this.tmuxSessionName) {
                            // Attach 模式：进入指定 tmux session
                            // Attach mode: attach to the specified tmux session
                            stream.write(`tmux attach-session -t "${this.tmuxSessionName}"\n`);
                            setTimeout(finishInit, 800);
                        } else {
                            // 普通模式：纯净 shell，cd 到目标路径
                            // Clean shell mode: cd to the target path
                            if (this.remotePath) {
                                stream.write(`cd "${this.remotePath}" 2>/dev/null\n`);
                            }
                            setTimeout(finishInit, 500);
                        }
                    }, 500);

                    resolve();
                });
            });

            this.sshClient.on('error', (err: Error) => {
                this.outputChannel.appendLine(`❌ SSH 错误: ${err.message}`);
                reject(err);
            });

            this.sshClient.connect(config);
        });
    }

    close(): void {
        this.isAlive = false;
        if (this.stream) {
            this.stream.end();
        }
        this.sshClient.end();
    }

    handleInput(data: string): void {
        if (this.stream) {
            this.stream.write(data);
        }
    }

    setDimensions(dimensions: vscode.TerminalDimensions): void {
        this.dimensions = dimensions;
        if (this.stream) {
            this.stream.setWindow(dimensions.rows, dimensions.columns, 0, 0);
        }
    }

    dispose(): void {
        this.close();
    }
}
