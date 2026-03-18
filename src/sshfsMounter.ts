/**
 * sshfsMounter.ts — SSHFS 本地挂载管理器
 * 
 * [新增文件 v0.2.0 / New file v0.2.0]
 * 用途：通过调用系统 sshfs 命令将远程目录挂载到本地路径，
 *       使 VS Code 以 file:// 方式访问远程文件，解决 svc:// 虚拟文件系统
 *       导致 Antigravity workspace hash 不稳定的问题。
 * Purpose: Mount remote directories locally via sshfs so VS Code accesses
 *          them as file:// URIs, fixing Antigravity workspace hash instability
 *          caused by the svc:// virtual filesystem scheme.
 * 
 * 依赖 / Dependencies:
 *   - sshfs (系统命令 / system binary)
 *   - fusermount3 (系统命令 / system binary)
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { execFile, ChildProcess } from 'child_process';
import { promisify } from 'util';
import { ServerConfig } from './configManager';

const execFileAsync = promisify(execFile);

/**
 * 单个挂载点的元信息
 * Metadata for a single mount point
 */
export interface MountInfo {
    server: ServerConfig;
    remotePath: string;
    mountPoint: string;
    mountedAt: number;  // timestamp
}

/**
 * SSHFS 挂载管理器
 * 
 * 负责：
 * 1. 计算本地挂载路径（基于服务器名+远程路径的确定性映射）
 * 2. 调用 sshfs 挂载远程目录
 * 3. 调用 fusermount3 卸载
 * 4. 检测已有挂载点状态
 * 5. 扩展退出时清理所有挂载
 */
export class SSHFSMounter {
    /** 挂载根目录 / Root directory for all mount points */
    private static readonly MOUNT_ROOT = '/tmp/svc_mounts';

    /** 活跃的挂载点 / Active mount points */
    private activeMounts: Map<string, MountInfo> = new Map();

    /** 输出通道 / Output channel for logging */
    private outputChannel: vscode.OutputChannel | null = null;

    setOutputChannel(channel: vscode.OutputChannel): void {
        this.outputChannel = channel;
    }

    private log(msg: string): void {
        this.outputChannel?.appendLine(msg);
    }

    /**
     * 计算本地挂载路径
     * 格式: /tmp/svc_mounts/<server_name>/<encoded_remote_path>
     * 
     * Calculate local mount point path
     * Format: /tmp/svc_mounts/<server_name>/<encoded_remote_path>
     */
    getMountPoint(server: ServerConfig, remotePath: string): string {
        // 用服务器名（去除特殊字符）作为一级目录
        // Use sanitized server name as first-level directory
        const safeName = (server.name || `${server.host}_${server.port}`)
            .replace(/[^a-zA-Z0-9_\u4e00-\u9fff.-]/g, '_');

        // 远程路径编码为安全目录名（替换 / 为 _）
        // Encode remote path as safe directory name (replace / with _)
        const safePath = remotePath
            .replace(/^\//, '')   // 去除前导斜杠 / remove leading slash
            .replace(/\//g, '_') // 替换所有斜杠 / replace all slashes
            || 'root';

        return path.join(SSHFSMounter.MOUNT_ROOT, safeName, safePath);
    }

    /**
     * 检测指定路径是否已经是一个活跃的挂载点
     * Check if the given path is already an active mount point
     */
    async isMounted(mountPoint: string): Promise<boolean> {
        try {
            await execFileAsync('mountpoint', ['-q', mountPoint]);
            return true;  // exit code 0 = is a mountpoint
        } catch {
            return false;  // exit code non-zero = not a mountpoint
        }
    }

    /**
     * 挂载远程目录到本地
     * Mount remote directory to local path
     * 
     * @returns 本地挂载路径 / local mount point path
     */
    async mount(server: ServerConfig, remotePath: string): Promise<string> {
        const mountPoint = this.getMountPoint(server, remotePath);
        const mountKey = mountPoint;

        // 检查是否已挂载 / Check if already mounted
        if (await this.isMounted(mountPoint)) {
            this.log(`♻️ 已检测到活跃挂载点，复用: ${mountPoint}`);
            this.activeMounts.set(mountKey, {
                server,
                remotePath,
                mountPoint,
                mountedAt: Date.now()
            });
            return mountPoint;
        }

        // 确保挂载目录存在 / Ensure mount directory exists
        await fs.promises.mkdir(mountPoint, { recursive: true });

        // 构建 sshfs 命令参数
        // Build sshfs command arguments
        const remoteSpec = `${server.username}@${server.host}:${remotePath}`;
        const args: string[] = [
            remoteSpec,
            mountPoint,
            '-o', `Port=${server.port || 22}`,
            '-o', 'reconnect',                    // 自动重连 / auto-reconnect
            '-o', 'ServerAliveInterval=15',        // 心跳间隔 / keepalive interval
            '-o', 'ServerAliveCountMax=3',         // 最大重试 / max retries  
            '-o', 'StrictHostKeyChecking=no',      // 跳过主机指纹验证 / skip host key check
            '-o', 'UserKnownHostsFile=/dev/null',  // 不写 known_hosts / don't write known_hosts
            '-o', 'follow_symlinks',               // 跟随符号链接 / follow symlinks
            '-o', 'cache=yes',                     // 启用缓存 / enable caching
            '-o', 'cache_timeout=10',              // 缓存超时 10秒 / cache TTL 10s
        ];

        // 添加认证参数 / Add authentication arguments
        if (server.privateKeyPath) {
            args.push('-o', `IdentityFile=${server.privateKeyPath}`);
        } else if (server.password) {
            // sshfs 不支持直接传密码，需要通过 ssh-askpass 或 expect
            // 对于密码认证，建议用户配置 ssh-agent 或 key-based auth
            // sshfs doesn't support direct password; recommend key-based auth
            this.log(`⚠️ 密码认证可能需要交互输入，建议配置免密登录 (SSH key)`);
            args.push('-o', 'password_stdin');
        } else {
            // 尝试默认密钥 / Try default keys
            const homeDir = process.env.HOME || process.env.USERPROFILE || '';
            const defaultKeys = [
                path.join(homeDir, '.ssh', 'id_rsa'),
                path.join(homeDir, '.ssh', 'id_ed25519'),
                path.join(homeDir, '.ssh', 'id_ecdsa'),
            ];
            for (const keyPath of defaultKeys) {
                try {
                    await fs.promises.access(keyPath);
                    args.push('-o', `IdentityFile=${keyPath}`);
                    this.log(`🔑 使用默认密钥: ${keyPath}`);
                    break;
                } catch {
                    // 文件不存在，继续尝试 / File not found, try next
                }
            }
        }

        this.log(`🔧 执行 sshfs 挂载命令:`);
        this.log(`   sshfs ${args.join(' ')}`);

        try {
            // 执行 sshfs 挂载
            // Execute sshfs mount
            if (server.password && !server.privateKeyPath) {
                // 密码模式：通过 stdin 传递密码
                // Password mode: pass password via stdin
                await new Promise<void>((resolve, reject) => {
                    const child: ChildProcess = execFile('sshfs', args, (error) => {
                        if (error) {
                            reject(new Error(`sshfs 挂载失败: ${error.message}`));
                        } else {
                            resolve();
                        }
                    });
                    if (child.stdin) {
                        child.stdin.write(server.password + '\n');
                        child.stdin.end();
                    }
                });
            } else {
                await execFileAsync('sshfs', args, { timeout: 30000 });
            }

            // 验证挂载成功 / Verify mount succeeded
            const mounted = await this.isMounted(mountPoint);
            if (!mounted) {
                throw new Error(`sshfs 命令返回成功但挂载点未激活: ${mountPoint}`);
            }

            // [修改 v0.2.2] FUSE 挂载到文件系统真正可读之间可能存在微小的异步延迟。
            // 立即返回可能会导致 VS Code 的 workspaceFolders 将其识别为 "不存在的目录"（显示红色叹号）。
            // 这里加入最多 3 秒的轮询，确保 Node.js 的 fs 模块能真正读到内部内容。
            // [Change v0.2.2] FUSE mounts can have a slight async delay before becoming readable.
            // Returning immediately might cause VS Code to flag it as "missing" (red exclamation mark).
            // Polling for up to 3 seconds to ensure Node.js fs module can read its contents.
            for (let i = 0; i < 15; i++) {
                try {
                    await fs.promises.readdir(mountPoint);
                    break;
                } catch (e: any) {
                    if (e.code === 'ENOENT' || e.code === 'ENOTCONN' || e.code === 'EACCES') {
                        await new Promise(r => setTimeout(r, 200));
                    } else {
                        break; // 对于其他未知错误，不再阻塞 / don't block on other unknown errors
                    }
                }
            }

            this.activeMounts.set(mountKey, {
                server,
                remotePath,
                mountPoint,
                mountedAt: Date.now()
            });

            this.log(`✅ 挂载成功: ${remoteSpec} → ${mountPoint}`);
            return mountPoint;

        } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error);
            this.log(`❌ sshfs 挂载失败: ${errMsg}`);

            // 清理空目录 / Cleanup empty directory
            try {
                await fs.promises.rmdir(mountPoint);
            } catch { /* ignore */ }

            throw new Error(`SSHFS 挂载失败: ${errMsg}\n\n请确认:\n1. sshfs 已安装 (apt install sshfs)\n2. 远程服务器可达\n3. SSH 认证配置正确（建议使用 SSH Key）`);
        }
    }

    /**
     * 卸载指定挂载点
     * Unmount a specific mount point
     */
    async unmount(mountPoint: string): Promise<void> {
        if (!(await this.isMounted(mountPoint))) {
            this.log(`ℹ️ 挂载点已不活跃，跳过卸载: ${mountPoint}`);
            this.activeMounts.delete(mountPoint);
            return;
        }

        try {
            // 使用 fusermount3 -u 强制卸载
            // Use fusermount3 -u to unmount
            await execFileAsync('fusermount3', ['-u', mountPoint], { timeout: 10000 });
            this.log(`✅ 已卸载: ${mountPoint}`);
        } catch (error) {
            // 尝试 lazy unmount 作为后备
            // Try lazy unmount as fallback
            this.log(`⚠️ 常规卸载失败，尝试 lazy unmount...`);
            try {
                await execFileAsync('fusermount3', ['-uz', mountPoint], { timeout: 10000 });
                this.log(`✅ 已 lazy 卸载: ${mountPoint}`);
            } catch (lazyError) {
                const errMsg = lazyError instanceof Error ? lazyError.message : String(lazyError);
                this.log(`❌ 卸载失败: ${errMsg}`);
                throw new Error(`卸载挂载点失败: ${mountPoint}\n${errMsg}`);
            }
        }

        this.activeMounts.delete(mountPoint);

        // 清理空目录 / Cleanup empty directories
        try {
            await fs.promises.rmdir(mountPoint);
            // 尝试清理父目录（如果也为空）/ Try cleanup parent if also empty
            const parentDir = path.dirname(mountPoint);
            const parentContents = await fs.promises.readdir(parentDir);
            if (parentContents.length === 0) {
                await fs.promises.rmdir(parentDir);
            }
        } catch { /* ignore cleanup errors */ }
    }

    /**
     * 卸载所有活跃挂载点（扩展退出时调用）
     * Unmount all active mount points (called on extension deactivation)
     */
    async cleanupAll(): Promise<void> {
        this.log(`🧹 开始清理所有 SSHFS 挂载点 (${this.activeMounts.size} 个)...`);

        const unmountPromises = Array.from(this.activeMounts.keys()).map(async (mountPoint) => {
            try {
                await this.unmount(mountPoint);
            } catch (error) {
                this.log(`⚠️ 清理挂载点失败 (${mountPoint}): ${error}`);
            }
        });

        await Promise.all(unmountPromises);
        this.activeMounts.clear();
        this.log(`✅ 所有挂载点已清理`);
    }

    /**
     * 获取所有活跃挂载点信息
     * Get all active mount info
     */
    getActiveMounts(): Map<string, MountInfo> {
        return this.activeMounts;
    }

    /**
     * 检查 sshfs 是否可用
     * Check if sshfs binary is available
     */
    static async checkSSHFSAvailable(): Promise<{ available: boolean; version?: string; error?: string }> {
        try {
            const { stdout, stderr } = await execFileAsync('sshfs', ['--version'], { timeout: 5000 });
            const version = (stderr || stdout).trim().split('\n')[0];
            return { available: true, version };
        } catch (error) {
            return {
                available: false,
                error: 'sshfs 未安装。请运行: sudo apt-get install -y sshfs'
            };
        }
    }

    /**
     * 扫描已有挂载点并恢复跟踪
     * Scan existing mount points and restore tracking
     */
    async scanExistingMounts(): Promise<MountInfo[]> {
        const restored: MountInfo[] = [];

        try {
            if (!fs.existsSync(SSHFSMounter.MOUNT_ROOT)) {
                return restored;
            }

            // 读取挂载根目录下的子目录（服务器名）
            // Read sub-directories under mount root (server names)
            const serverDirs = await fs.promises.readdir(SSHFSMounter.MOUNT_ROOT);

            for (const serverDir of serverDirs) {
                const serverPath = path.join(SSHFSMounter.MOUNT_ROOT, serverDir);
                const stat = await fs.promises.stat(serverPath);
                if (!stat.isDirectory()) { continue; }

                const pathDirs = await fs.promises.readdir(serverPath);
                for (const pathDir of pathDirs) {
                    const mountPoint = path.join(serverPath, pathDir);
                    if (await this.isMounted(mountPoint)) {
                        this.log(`🔍 发现已有挂载点: ${mountPoint}`);
                        // 无法完全恢复 ServerConfig，但记录挂载点
                        // Cannot fully restore ServerConfig, but track mount point
                        const info: MountInfo = {
                            server: { id: 'restored-' + serverDir, name: serverDir, host: '', port: 22, username: '', authType: 'key' as any },
                            remotePath: '/' + pathDir.replace(/_/g, '/'),
                            mountPoint,
                            mountedAt: Date.now()
                        };
                        this.activeMounts.set(mountPoint, info);
                        restored.push(info);
                    }
                }
            }
        } catch (error) {
            this.log(`⚠️ 扫描已有挂载点失败: ${error}`);
        }

        return restored;
    }
}
