import * as vscode from 'vscode';
import * as path from 'path';
import { execGit } from './tools/git';
import { moveDirContents } from './tools/fs';

/**
 * 云脚本基础库（y3-cloud-lualib）的初始化。
 *
 * 与 Y3 库初始化保持同一套约束：任何动磁盘的动作都排在用户确认之后。
 * 库放在地图工程的 cloud_script/y3，云脚本入口用 `require 'y3'` 引用它。
 */

export type CloudScriptRepoSource = 'github' | 'gitee';

export const CLOUD_SCRIPT_REPO_URLS: Record<CloudScriptRepoSource, string> = {
    github: 'https://github.com/y3-editor/y3-cloud-lualib.git',
    gitee: 'https://gitee.com/tsukiko/y3-cloud-lualib.git',
};

/** - missing：目录不存在，可以直接 clone */
export type CloudScriptDirState = 'missing' | 'initialized' | 'unmanaged' | 'occupied';

export type CloudScriptUnmanagedAction = 'backup' | 'cancel';

export interface CloudScriptInitPrompts {
    askRepoSource(): Promise<CloudScriptRepoSource | undefined>;
    askUnmanagedAction(cloudScriptUri: vscode.Uri, entries: string[]): Promise<CloudScriptUnmanagedAction>;
}

export interface CloudScriptInitOptions {
    /** 备份目录挂在项目根目录下 */
    projectUri: vscode.Uri;
    cloudScriptUri: vscode.Uri;
    prompts: CloudScriptInitPrompts;
    clone(source: CloudScriptRepoSource): Promise<number | undefined>;
}

export type CloudScriptInitResult =
    | { status: 'canceled'; canceledAt: 'source' | 'unmanaged' }
    | { status: 'initialized' }
    | { status: 'occupied' }
    | { status: 'backup-failed'; backupUri?: vscode.Uri }
    | { status: 'clone-failed'; restored: boolean; backupUri?: vscode.Uri; exitCode?: number }
    | { status: 'success'; source: CloudScriptRepoSource; backupUri?: vscode.Uri };

const BACKUP_ROOT_NAME = '.cloud-script-backup';

async function statType(uri: vscode.Uri): Promise<vscode.FileType | undefined> {
    try {
        return (await vscode.workspace.fs.stat(uri)).type;
    } catch {
        return undefined;
    }
}

async function cloudScriptPathExists(uri: vscode.Uri): Promise<boolean> {
    return await statType(uri) !== undefined;
}

/**
 * `.git` 是目录（普通 clone）或文件（submodule / worktree）都算已初始化。
 * 云脚本库正常是以 submodule 形式引入的，必须按已初始化处理，不能再弹替换。
 */
async function hasGitEntry(uri: vscode.Uri): Promise<boolean> {
    return await statType(vscode.Uri.joinPath(uri, '.git')) !== undefined;
}

export async function getCloudScriptDirState(cloudScriptUri: vscode.Uri): Promise<CloudScriptDirState> {
    const type = await statType(cloudScriptUri);
    if (type === undefined) {
        return 'missing';
    }
    if (type !== vscode.FileType.Directory) {
        return 'occupied';
    }
    return await hasGitEntry(cloudScriptUri) ? 'initialized' : 'unmanaged';
}

export async function listCloudScriptEntries(cloudScriptUri: vscode.Uri): Promise<string[]> {
    try {
        const entries = await vscode.workspace.fs.readDirectory(cloudScriptUri);
        return entries
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, type]) => type === vscode.FileType.Directory ? `${name}/` : name);
    } catch {
        return [];
    }
}

/** 时间戳备份目录名：每次都是新的一份，同一秒内连续备份时自动加序号 */
async function pickBackupUri(projectUri: vscode.Uri, cloudScriptUri: vscode.Uri): Promise<vscode.Uri> {
    const root = vscode.Uri.joinPath(projectUri, BACKUP_ROOT_NAME);
    await vscode.workspace.fs.createDirectory(root);

    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const base = path.basename(cloudScriptUri.fsPath) || 'cloud_script';

    for (let index = 1; ; index++) {
        const name = index === 1 ? `${base}-${stamp}` : `${base}-${stamp}-${index}`;
        const candidate = vscode.Uri.joinPath(root, name);
        if (!await cloudScriptPathExists(candidate)) {
            return candidate;
        }
    }
}

async function moveDir(srcDir: vscode.Uri, dstDir: vscode.Uri): Promise<void> {
    await moveDirContents(srcDir, dstDir);
    try {
        await vscode.workspace.fs.delete(srcDir, { recursive: false });
    } catch { }
}

/** clone 是否可用：以库入口文件或 git 仓库为准，兼容 checkout 阶段的非致命失败 */
async function isUsableClone(cloudScriptUri: vscode.Uri): Promise<boolean> {
    if (await statType(vscode.Uri.joinPath(cloudScriptUri, 'init.lua')) === vscode.FileType.File) {
        return true;
    }
    const head = await execGit(['rev-parse', 'HEAD'], cloudScriptUri.fsPath);
    return head.exitCode === 0;
}

/**
 * 云脚本基础库是否已就位。侧边栏入口的显示条件和初始化命令的早退条件共用这个判据。
 */
export async function isCloudScriptInitialized(cloudScriptUri: vscode.Uri): Promise<boolean> {
    return await getCloudScriptDirState(cloudScriptUri) === 'initialized';
}

/** 初始化后至少有一个能跑的入口；已有 main.lua 时不动它 */
async function ensureMainLua(cloudScriptUri: vscode.Uri) {
    const mainLuaUri = vscode.Uri.file(path.join(path.dirname(cloudScriptUri.fsPath), 'main.lua'));
    if (await cloudScriptPathExists(mainLuaUri)) {
        return;
    }
    try {
        await vscode.workspace.fs.writeFile(mainLuaUri, Buffer.from("require 'y3'\n", 'utf8'));
    } catch { }
}

export async function initCloudScript(options: CloudScriptInitOptions): Promise<CloudScriptInitResult> {
    const { projectUri, cloudScriptUri, prompts, clone } = options;

    const state = await getCloudScriptDirState(cloudScriptUri);
    if (state === 'initialized') {
        return { status: 'initialized' };
    }
    if (state === 'occupied') {
        return { status: 'occupied' };
    }

    // 先问，问完再动磁盘。取消时目录一个字节都不会变。
    const source = await prompts.askRepoSource();
    if (!source) {
        return { status: 'canceled', canceledAt: 'source' };
    }

    let backupUri: vscode.Uri | undefined;
    if (state === 'unmanaged') {
        const entries = await listCloudScriptEntries(cloudScriptUri);
        if (entries.length > 0) {
            const action = await prompts.askUnmanagedAction(cloudScriptUri, entries);
            if (action !== 'backup') {
                return { status: 'canceled', canceledAt: 'unmanaged' };
            }
            try {
                backupUri = await pickBackupUri(projectUri, cloudScriptUri);
                await moveDir(cloudScriptUri, backupUri);
            } catch {
                if (backupUri) {
                    try { await moveDir(backupUri, cloudScriptUri); } catch { }
                }
                return { status: 'backup-failed', backupUri };
            }
        } else {
            try {
                await vscode.workspace.fs.delete(cloudScriptUri, { recursive: false });
            } catch { }
        }
    }

    let exitCode: number | undefined;
    try {
        exitCode = await clone(source);
    } catch {
        exitCode = undefined;
    }

    if (!await isUsableClone(cloudScriptUri)) {
        if (await cloudScriptPathExists(cloudScriptUri)) {
            try { await vscode.workspace.fs.delete(cloudScriptUri, { recursive: true }); } catch { }
        }
        let restored = false;
        if (backupUri) {
            try {
                await moveDir(backupUri, cloudScriptUri);
                restored = true;
            } catch { }
        }
        return { status: 'clone-failed', restored, backupUri, exitCode };
    }

    await ensureMainLua(cloudScriptUri);
    return { status: 'success', source, backupUri };
}
