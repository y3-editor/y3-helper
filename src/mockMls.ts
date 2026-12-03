import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import { env } from './env';
import * as tools from './tools';

/** 助手内置的云脚本运行程序，随扩展一起打包 */
const BUNDLED_DIR = path.join(__dirname, '..', '3rd', 'mock_mls');
const FILES = ['MockMls.exe', 'lua54.dll'];
/** 编辑器里的云脚本目录，相对 Editor.exe 所在目录 */
const TARGET_RELATIVE = path.join('LocalData', 'Patch', 'ExternalResource', 'mock_mls');

function backupStamp(): string {
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, '0');
    return `bak_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
}

/** off：完全不替换；auto：本地更新时保留；always：内容不同就替换 */
type SyncMode = 'off' | 'auto' | 'always';

function getSyncMode(): SyncMode {
    const value = vscode.workspace.getConfiguration('Y3-Helper').get<string>('CloudScriptSyncMode');
    return value === 'off' || value === 'auto' ? value : 'always';
}

async function exists(target: string): Promise<boolean> {
    try {
        await fs.access(target);
        return true;
    } catch {
        return false;
    }
}

/** 大小相同不代表一致（同名不同构建），内容逐字节比 */
async function isSameFile(left: string, right: string): Promise<boolean> {
    try {
        const [leftStat, rightStat] = await Promise.all([fs.stat(left), fs.stat(right)]);
        if (leftStat.size !== rightStat.size) {
            return false;
        }
        const [leftData, rightData] = await Promise.all([fs.readFile(left), fs.readFile(right)]);
        return leftData.equals(rightData);
    } catch {
        return false;
    }
}

/**
 * 取 PE 头的链接器时间戳（毫秒），这是编译时间，不受拷贝/解压/重装影响。
 * 这两个文件都没有 VS_VERSION_INFO 资源，拿不到语义版本，只能靠它比新旧。
 * 确定性构建（/Brepro）会把时间戳写成哈希，落在合理年份之外时返回 undefined 交给调用方回退。
 */
async function readBuildTimestamp(file: string): Promise<number | undefined> {
    try {
        const handle = await fs.open(file, 'r');
        try {
            const header = Buffer.alloc(0x40);
            await handle.read(header, 0, header.length, 0);
            if (header.toString('latin1', 0, 2) !== 'MZ') {
                return undefined;
            }
            const peOffset = header.readUInt32LE(0x3C);
            const peHeader = Buffer.alloc(12);
            await handle.read(peHeader, 0, peHeader.length, peOffset);
            if (peHeader.toString('latin1', 0, 4) !== 'PE\0\0') {
                return undefined;
            }
            const seconds = peHeader.readUInt32LE(8) * 1000;
            if (seconds < Date.UTC(2000, 0, 1) || seconds > Date.UTC(2100, 0, 1)) {
                return undefined;
            }
            return seconds;
        } finally {
            await handle.close();
        }
    } catch {
        return undefined;
    }
}

let syncing: Promise<void> = Promise.resolve();

/**
 * 用助手内置的版本覆盖编辑器里的云脚本程序；内容一致时不碰文件。
 * auto 模式下，编辑器里的构建比内置的更新时视为开发者在自测，跳过不覆盖。
 * 被占用（游戏在跑）时只记日志，绝不阻塞启动。
 */
export function syncMockMls(): Promise<void> {
    syncing = syncing.catch(() => { }).then(async () => {
        const mode = getSyncMode();
        if (mode === 'off' || process.platform !== 'win32') {
            return;
        }
        const editorUri = env.editorUri;
        if (!editorUri) {
            return;
        }
        const targetDir = path.join(editorUri.fsPath, '..', TARGET_RELATIVE);
        if (!await exists(targetDir)) {
            // 编辑器没有云脚本目录：不是我们该管的环境，不要凭空造出来
            return;
        }

        let backupDir: string | undefined;
        for (const name of FILES) {
            const source = path.join(BUNDLED_DIR, name);
            const target = path.join(targetDir, name);
            if (!await exists(source) || await isSameFile(source, target)) {
                continue;
            }
            const sourceStat = await fs.stat(source);
            const targetStat = await fs.stat(target).catch(() => undefined);
            if (mode === 'auto' && targetStat) {
                // 先看编译时间，拿不到（老文件 / 确定性构建）再看修改时间
                const sourceTime = await readBuildTimestamp(source) ?? sourceStat.mtimeMs;
                const targetTime = await readBuildTimestamp(target) ?? targetStat.mtimeMs;
                if (targetTime > sourceTime) {
                    tools.log.info(l10n.t('跳过 {0}：编辑器里的版本比内置的新', target));
                    continue;
                }
            }
            try {
                if (targetStat) {
                    backupDir ??= path.join(targetDir, backupStamp());
                    await fs.mkdir(backupDir, { recursive: true });
                    await fs.copyFile(target, path.join(backupDir, name));
                }
                await fs.copyFile(source, target);
                // 复制会刷新 mtime，还原成内置文件的时间，下一次内置更新才能继续生效
                await fs.utimes(target, sourceStat.atime, sourceStat.mtime);
                tools.log.info(l10n.t('已更新编辑器中的云脚本程序：{0}', target));
            } catch (error) {
                tools.log.warn(l10n.t('更新云脚本程序失败（{0}）：{1}', name, String(error)));
            }
        }
    });
    return syncing;
}
