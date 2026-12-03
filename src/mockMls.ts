import * as fs from 'fs/promises';
import * as path from 'path';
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

let syncing: Promise<void> = Promise.resolve();

/**
 * 用助手内置的版本覆盖编辑器里的云脚本程序；内容一致时不碰文件。
 * 被占用（游戏在跑）时只记日志，绝不阻塞启动。
 */
export function syncMockMls(): Promise<void> {
    syncing = syncing.catch(() => { }).then(async () => {
        if (process.platform !== 'win32') {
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
            try {
                if (await exists(target)) {
                    backupDir ??= path.join(targetDir, backupStamp());
                    await fs.mkdir(backupDir, { recursive: true });
                    await fs.copyFile(target, path.join(backupDir, name));
                }
                await fs.copyFile(source, target);
                tools.log.info(l10n.t('已更新编辑器中的云脚本程序：{0}', target));
            } catch (error) {
                tools.log.warn(l10n.t('更新云脚本程序失败（{0}）：{1}', name, String(error)));
            }
        }
    });
    return syncing;
}
