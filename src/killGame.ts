import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import * as path from 'path';
import { spawn } from 'child_process';
import { env } from './env';
import { getLaunchAgent } from './launchAgent/manager';
import * as tools from './tools';

/** 游戏主程序名，与提权代理的启动白名单一致 */
const GAME_EXE = 'Game_x64h.exe';

function runPowerShell(script: string): Promise<string> {
    return new Promise((resolve) => {
        let child = spawn('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy', 'Bypass',
            '-Command', script,
        ], { windowsHide: true });
        let output = '';
        child.stdout.on('data', (chunk) => output += chunk.toString());
        child.on('error', () => resolve(''));
        child.on('close', () => resolve(output));
    });
}

/**
 * 兜底：按命令行里的 editor_map_path 匹配本工程的游戏进程。
 * 只能终止非提权进程，管理员权限启动的游戏要靠提权代理。
 */
async function killByCommandLine(projectPath: string): Promise<number> {
    if (process.platform !== 'win32') {
        return 0;
    }
    let marker = projectPath.replace(/'/g, "''");
    let script = [
        `$procs = @(Get-CimInstance Win32_Process -Filter "Name='${GAME_EXE}'" | Where-Object { $_.CommandLine -like '*editor_map_path@${marker}*' })`,
        'foreach ($p in $procs) { taskkill /PID $p.ProcessId /T /F | Out-Null }',
        'Write-Output $procs.Count',
    ].join('; ');
    let output = await runPowerShell(script);
    let count = Number.parseInt(output.trim(), 10);
    return Number.isNaN(count) ? 0 : count;
}

/** 是否有游戏进程在跑（只看进程名，不区分工程） */
async function hasGameProcess(): Promise<boolean> {
    if (process.platform !== 'win32') {
        return false;
    }
    const name = GAME_EXE.replace(/\.exe$/i, '');
    const output = await runPowerShell(
        `$p = @(Get-Process -Name '${name}' -ErrorAction SilentlyContinue); Write-Output $p.Count`,
    );
    return (Number.parseInt(output.trim(), 10) || 0) > 0;
}

export async function killGame(options: { silent?: boolean } = {}): Promise<number> {
    const agent = getLaunchAgent();
    // 管理员权限启动的游戏只有提权代理能终止；代理未连接时先拉起（会弹一次 UAC）。
    // 没有游戏进程时不做这一步，避免无谓的提权弹窗。
    if (agent && env.editorExeUri && await hasGameProcess()) {
        try {
            await agent.ensureAgent(path.dirname(env.editorExeUri.fsPath));
        } catch (error) {
            tools.log.warn(`[Y3-Helper] 提权代理不可用，只能关闭非管理员权限的游戏进程：${String(error)}`);
        }
    }
    let killedByAgent = agent ? await agent.kill() : 0;

    let projectPath = env.projectUri?.fsPath;
    let killedByAgentAll = agent && projectPath ? await agent.killAll(projectPath) : 0;
    let killedByCommandLine = projectPath ? await killByCommandLine(projectPath) : 0;

    let total = killedByAgent + killedByAgentAll + killedByCommandLine;
    tools.log.info(`[Y3-Helper] 关闭游戏进程：提权代理 ${killedByAgent} 个，代理全量 ${killedByAgentAll} 个，命令行匹配 ${killedByCommandLine} 个`);
    if (total === 0) {
        if (!options.silent) {
            vscode.window.showInformationMessage(l10n.t('未找到正在运行的游戏进程'));
        }
        return 0;
    }
    if (!options.silent) {
        vscode.window.showInformationMessage(l10n.t('已关闭 {0} 个游戏进程', String(total)));
    }
    return total;
}
