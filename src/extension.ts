import moduleAlias from 'module-alias';

moduleAlias.addAliases({
    'y3-helper': __dirname + '/y3-helper'
});

import * as tools from "./tools";
import * as vscode from 'vscode';
import * as mainMenu from './mainMenu';

import { env } from './env';
import { runShell } from './runShell';
import { askRepoSource, initY3Library, isManagedY3LibraryRepo, Y3_LIBRARY_REPO_URLS, Y3LibraryInitResult } from './y3LibraryInit';
import { CLOUD_SCRIPT_REPO_URLS, CloudScriptInitResult, initCloudScript } from './cloudScriptInit';
import { syncMockMls } from './mockMls';
import {
    getConfigRepoUrl, checkForUpdates, performUpdate, forceRemoteUpdate, clearCachedUpdateStatus,
    getCachedUpdateStatus, getCloneY3MakerPreference, getY3MakerDirState,
    listY3MakerEntries, mergeY3MakerFromRemote, replaceY3MakerFromRemote, cloneY3MakerIfMissing,
    releaseY3MakerWatchers,
} from './y3makerConfig';
import { LuaDocMaker } from './makeLuaDoc';
import { GameLauncher } from './launchGame';
import { NetworkServer } from './networkServer';
import * as console from './console';
import * as metaBuilder from './metaBuilder';
import * as debug from './debug';
import { EditorLauncher } from './launchEditor';
import { killGame } from './killGame';
import { initLaunchAgent, shutdownLaunchAgent } from './launchAgent/manager';
import { generateAllGmp } from './tools/gmpProject';
import * as editorTable from './editorTable';
import * as plugin from './plugin';
import * as y3 from 'y3-helper';
import { config } from './config';
import { getDefaultLocalArchiveNickname } from './multiPlayerArchives';
import * as cloudScript from './cloudScript';
import * as globalScript from './globalScript';
import * as luaLanguage from './luaLanguage';
import * as ecaCompiler from './ecaCompiler';
import * as l10n from '@vscode/l10n';
import * as mcp from './mcp';
import { MCP_FIRST_FALLBACK_PORT, MCP_PORT_SETTING, BIND_PROJECT_MCP_PORT, IS_VALID_MCP_PORT, MCP_DOC_FOR_ENDPOINT, MCP_ENDPOINT_FOR_PORT } from './mcp/mcpInfo';
import { getMcpHub } from './codemaker/mcpHandlers';
import { initCodeMaker, stopCodeMaker, webviewProvider } from './codemaker';

export interface TestConfigApi {
    multiMode: boolean;
    multiPlayers: number[];
    debugPlayers: number[];
    tracy: boolean;
    attachWhenLaunch: boolean;
    attachCloudScriptWhenLaunch: boolean;
    launchMap: ['option' | 'map', string];
    update(mutator: (config: TestConfigApi) => void): void;
    flush(): Promise<void>;
}

export interface TestEnvApi {
    mapReady(): Promise<void>;
    readonly project?: {
        readonly maps: readonly { name: string }[];
        readonly entryMap?: { name: string };
        readonly selectedMap?: { name: string };
        readonly multiPlayerRoles: readonly { id: number }[];
        readonly multiPlayerRolesError?: string;
    };
    readonly currentMap?: { name: string };
}

export interface Y3HelperTestApi {
    config: TestConfigApi;
    env: TestEnvApi;
    readPersistedConfig(): Promise<unknown>;
}

class Helper {
    private context: vscode.ExtensionContext;
    private tcpServer?: mcp.TCPServer;
    private autoStartMCPTask?: Promise<void>;
    private mcpBusy = false;
    private mcpClosed = false;
    private mcpDefinitionProvider?: mcp.McpDefinitionProvider;

    constructor(context: vscode.ExtensionContext) {
        this.context = context;
    }

    private reloadEnvWhenConfigChange() {
        vscode.workspace.onDidChangeConfiguration(async (event) => {
            if (event.affectsConfiguration('Y3-Helper.EditorPath')) {
                tools.log.info(l10n.t('配置已更新，已重新加载环境'));
                await env.updateEditor();
            }
        });
    }

    /** 通过命令开启多开时自动勾选一个玩家，避免多开状态下没有可启动的角色 */
    private async ensureMultiPlayerChecked() {
        if (config.multiPlayers.length > 0) {
            return;
        }
        await env.mapReady();
        const roleId = env.project?.multiPlayerRoles[0]?.id;
        if (roleId === undefined) {
            vscode.window.showWarningMessage(l10n.t('未找到可用的玩家角色，请在多开模式中勾选至少一个玩家'));
            return;
        }
        const nickname = config.multiPlayerNicknames[roleId]
            ?? env.project?.getMultiPlayerArchiveAssignments()
                .find((assignment) => assignment.roleId === roleId)?.nickname
            ?? getDefaultLocalArchiveNickname(config.multiPlayers, config.multiPlayerNicknames, env.editorNickname);
        config.update(() => {
            if (!config.multiPlayers.includes(roleId)) {
                config.multiPlayers.push(roleId);
            }
            if (!config.multiPlayerNicknames[roleId]) {
                config.multiPlayerNicknames[roleId] = nickname;
            }
        });
    }

    private registerCommonCommands() {
        vscode.commands.registerCommand('y3-helper.selectAnotherMap', async () => {
            await env.updateMap(false, true);
            if (!vscode.workspace.workspaceFolders?.some((folder) => folder.uri.fsPath === env.projectUri?.fsPath)) {
                vscode.commands.executeCommand('vscode.openFolder', env.projectUri);
            }
        });
        vscode.commands.registerCommand('y3-helper.setMultiMode', async (enabled: boolean | undefined) => {
            const target = typeof enabled === 'boolean' ? enabled : true;
            if (target) {
                await this.ensureMultiPlayerChecked();
            }
            config.update(() => {
                config.multiMode = target;
            });
            mainMenu.refresh();
            if (target) {
                vscode.window.showInformationMessage(l10n.t('已开启多开模式，请手动启动编辑器登录（并选择30天免登录）再启动游戏'));
            } else {
                vscode.window.showInformationMessage(l10n.t('已关闭多开模式'));
            }
            return target;
        });
        vscode.commands.registerCommand('y3-helper.getMultiMode', async () => config.multiMode);
        vscode.commands.registerCommand('y3-helper.shell', async (...args: any[]) => {
            runShell(l10n.t("执行命令"), args[0], args.slice(1));
        });
    }

    private registerCommandOfUpdateY3MakerConfig() {
        vscode.commands.registerCommand('y3-helper.updateY3MakerConfig', async () => {
            if (!env.projectUri) {
                return;
            }
            // 只有我们自己的仓库才 pull，别把用户自己的仓库搞乱
            if (await getY3MakerDirState(env.projectUri) !== 'managed') {
                return;
            }
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: l10n.t('正在更新 Y3Maker 配置...'),
            }, async () => {
                const result = await performUpdate(env.projectUri!);

                if (result.success) {
                    // 更新成功
                    clearCachedUpdateStatus();
                    if (webviewProvider) {
                        await webviewProvider.reloadCodemakerResources();
                    }
                    mainMenu.refresh();
                    vscode.window.showInformationMessage(l10n.t('Y3Maker 配置已更新成功！'));
                } else {
                    // 有冲突
                    const useRemote = l10n.t('使用远端版本');
                    const handleSelf = l10n.t('自行解决');
                    const choice = await vscode.window.showWarningMessage(
                        l10n.t('Y3Maker 配置更新时发生冲突，请选择处理方式：'),
                        { modal: true },
                        useRemote,
                        handleSelf,
                    );

                    if (choice === useRemote) {
                        await forceRemoteUpdate(env.projectUri!);
                        clearCachedUpdateStatus();
                        if (webviewProvider) {
                            await webviewProvider.reloadCodemakerResources();
                        }
                        mainMenu.refresh();
                        vscode.window.showInformationMessage(l10n.t('Y3Maker 配置已强制更新到远端版本！'));
                    } else {
                        vscode.window.showInformationMessage(
                            l10n.t('请在终端中手动处理 .y3maker 目录的 git 冲突')
                        );
                    }
                }
            });
        });
    }

    /**
     * 按用户偏好决定是否把 y3-maker-config 克隆到 .y3maker。
     * 只有用户主动初始化项目时才会走到这里，所以可以弹窗询问。
     * 注意：弹窗里的选择只对这一次生效，不会去改偏好——想“以后别再问”由用户自己在设置里改。
     */
    private async cloneY3MakerConfig(repoSource: 'github' | 'gitee'): Promise<boolean> {
        const preference = getCloneY3MakerPreference();
        let shouldClone = preference === 'always';

        if (preference === 'ask') {
            const cloneOption = l10n.t('拉取');
            // 模态框本来就自带一个“取消”（VS Code 补的），所以这里只给正向选项
            const choice = await vscode.window.showInformationMessage(
                l10n.t('要拉取 Y3Maker 配置吗？'),
                {
                    modal: true,
                    detail: l10n.t('会在项目根目录创建 .y3maker，用来存放规则、技能和 MCP 配置。想让以后的项目不再问，可在设置里改 CloneY3MakerConfig。'),
                },
                cloneOption,
            );
            // 只有明确点「拉取」才拉；取消/关窗都是本次不拉，也都不改偏好
            shouldClone = choice === cloneOption;
        }

        if (!shouldClone) {
            vscode.window.showInformationMessage(l10n.t('已跳过 Y3Maker 配置。可点主菜单的“Y3Maker 配置未初始化”拉取，或在设置里改 CloneY3MakerConfig。'));
            return false;
        }

        return await this.pullY3MakerConfig(getConfigRepoUrl(repoSource));
    }

    /**
     * 用户主动触发的拉取：按 .y3maker 当前状态决定怎么做。
     * - missing：直接 clone（没有任何东西会丢）
     * - partial：弹窗三选一（合并 / 备份并替换 / 稍后再说）
     * - managed：已经是我们管的仓库，无事可做
     * - foreign：不是我们的仓库，绝不碰
     * 启动后台不走这里：那里的规则是“永不弹窗、只做增量动作”。
     */
    private async pullY3MakerConfig(repoUrl: string): Promise<boolean> {
        const projectUri = env.projectUri;
        if (!projectUri) {
            return false;
        }

        const state = await getY3MakerDirState(projectUri);
        if (state === 'managed') {
            return true;
        }
        if (state === 'foreign') {
            vscode.window.showWarningMessage(l10n.t('.y3maker 已经是一个 git 仓库，但不是 Y3Maker 的配置仓库，已跳过。'));
            return false;
        }

        let action: 'merge' | 'replace' = 'replace';
        if (state === 'partial') {
            const choice = await this.askPartialAction(projectUri);
            if (!choice) {
                return false;
            }
            action = choice;
        }

        return await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: l10n.t('正在拉取 Y3Maker 配置...'),
        }, async () => {
            // 目录存在时可能有 SkillsHandler / McpHub 在监听，先松开再动它
            if (state === 'partial') {
                releaseY3MakerWatchers();
            }

            const result = action === 'merge'
                ? await mergeY3MakerFromRemote(projectUri, repoUrl)
                : await replaceY3MakerFromRemote(projectUri, repoUrl);

            if (!result.ok) {
                vscode.window.showWarningMessage(l10n.t('拉取 Y3Maker 配置失败，请检查网络或 git 环境。'));
                mainMenu.refresh();
                return false;
            }

            // 通知 Y3Maker 重新加载 Rules/Skills/MCP（因为 openFolder 同一目录不会触发窗口重载）
            if (webviewProvider) {
                await webviewProvider.reloadCodemakerResources();
            }
            if (action === 'merge') {
                vscode.window.showInformationMessage(l10n.t('已合并：补上了缺少的文件，你的文件没动。'));
            } else {
                vscode.window.showInformationMessage(result.backupDir
                    ? l10n.t('拉取成功，原内容已备份到 {0}', result.backupDir)
                    : l10n.t('Y3Maker 配置拉取完成。'));
            }
            mainMenu.refresh();
            return true;
        });
    }

    /**
     * partial 状态下的三选一。返回 undefined 表示用户选了“稍后再说”。
     */
    private async askPartialAction(projectUri: vscode.Uri): Promise<'merge' | 'replace' | undefined> {
        const mergeOption = l10n.t('合并');
        const replaceOption = l10n.t('备份并替换');

        const entries = await listY3MakerEntries(projectUri);
        const found = entries.length === 0
            ? l10n.t('目录是空的')
            : l10n.t('里面现有 {0} 项：{1}', String(entries.length), entries.slice(0, 6).join('、'));

        // 取消（模态框自带）＝ 先不动
        const choice = await vscode.window.showInformationMessage(
            l10n.t('.y3maker 已存在，但不是 git 仓库。要怎么处理？'),
            {
                modal: true,
                detail: l10n.t('{0}\n\n合并：保留你的文件，只补缺少的。\n备份并替换：先把原目录备份成带时间戳的新目录，再放一份干净的。\n取消：先不动，主菜单里会留着入口。', found),
            },
            mergeOption,
            replaceOption,
        );

        if (choice === mergeOption) {
            return 'merge';
        }
        if (choice === replaceOption) {
            return 'replace';
        }
        return undefined;
    }

    private registerCommandOfCloneY3MakerConfig() {
        vscode.commands.registerCommand('y3-helper.cloneY3MakerConfig', async () => {
            const projectUri = env.projectUri;
            if (!projectUri) {
                return;
            }
            // 手动拉取时不替用户猜来源：Gitee 镜像拉不到仓库里的大文件，
            // 所以让用户自己选（后台自动补齐那条路没法问，才用 detectRepoUrl 推断）。
            const repoSource = await this.askY3MakerConfigSource();
            if (!repoSource) {
                return;
            }
            await this.pullY3MakerConfig(getConfigRepoUrl(repoSource));
        });
    }

    /** 手动拉取前问一次从哪拉；返回 undefined 表示用户取消 */
    private async askY3MakerConfigSource(): Promise<'github' | 'gitee' | undefined> {
        const githubOption = l10n.t('Github（可能需要代理）');
        const giteeOption = l10n.t('Gitee（国内镜像）');

        // 取消交给模态框自带的那个按钮（再放一个就成了两个“取消”）
        const choice = await vscode.window.showInformationMessage(
            l10n.t('从哪里拉取 Y3Maker 配置？'),
            { modal: true },
            githubOption,
            giteeOption,
        );

        if (choice === githubOption) {
            return 'github';
        }
        if (choice === giteeOption) {
            return 'gitee';
        }
        return undefined;
    }

    private registerCommandOfNetworkServer() {
        let server: NetworkServer | undefined;
        vscode.commands.registerCommand('y3-helper.networkServer', async () => {
            server?.dispose();
            server = new NetworkServer(25895, 25896);
        });
    }

    /** 手动初始化前问一次从哪拉；返回 undefined 表示用户取消 */
    private async askY3LibrarySource(): Promise<'github' | 'gitee' | undefined> {
        return await askRepoSource();
    }

    /** 已存在但不是本工具拉取的目录：只在用户明确选择后才备份替换 */
    private async askUnmanagedY3LibraryAction(y3Uri: vscode.Uri, entries: string[]): Promise<'backup' | 'cancel'> {
        const backupOption = l10n.t('备份并替换');
        const preview = entries.length === 0
            ? l10n.t('空目录')
            : l10n.t('现有 {0} 项：{1}', String(entries.length), entries.slice(0, 6).join('、'));

        const choice = await vscode.window.showInformationMessage(
            l10n.t('检测到已存在的 Y3 库目录，要怎么处理？'),
            {
                modal: true,
                detail: l10n.t('{0}\n\n这个目录不是本工具拉取的 Y3 库，直接覆盖会丢失你维护的内容。\n备份并替换：先把原目录整份移动到项目根目录的 .y3lualib-backup，再拉取官方仓库。\n取消：先不动。\n\n目录：{1}', preview, y3Uri.fsPath),
            },
            backupOption,
        );

        return choice === backupOption ? 'backup' : 'cancel';
    }

    private reportY3LibraryInitResult(result: Y3LibraryInitResult, y3Uri: vscode.Uri): boolean {
        switch (result.status) {
            case 'canceled':
                vscode.window.showWarningMessage(l10n.t('已取消初始化项目'));
                return false;
            case 'initialized':
                vscode.window.showErrorMessage(l10n.t('此项目已经初始化过了！'));
                return false;
            case 'occupied':
                vscode.window.showErrorMessage(l10n.t('{0} 已被占用，请手动删除它！', y3Uri.fsPath));
                return false;
            case 'backup-failed':
                vscode.window.showErrorMessage(result.backupUri
                    ? l10n.t('备份 {0} 失败，部分内容可能在 {1}，请手动处理！', y3Uri.fsPath, result.backupUri.fsPath)
                    : l10n.t('备份 {0} 失败，请手动处理！', y3Uri.fsPath));
                return false;
            case 'clone-failed':
                this.logY3LibraryCloneFailure(result);
                if (result.restored) {
                    vscode.window.showErrorMessage(l10n.t('仓库拉取失败，已还原原有目录。'));
                } else if (result.backupUri) {
                    vscode.window.showErrorMessage(l10n.t('仓库拉取失败！原有目录已备份到 {0}', result.backupUri.fsPath));
                } else {
                    vscode.window.showErrorMessage(l10n.t('仓库拉取失败！'));
                }
                return false;
            case 'success':
                if (result.backupUri) {
                    vscode.window.showInformationMessage(l10n.t('已备份原目录到 {0}', result.backupUri.fsPath));
                }
                return true;
        }
    }

    private logY3LibraryCloneFailure(result: { exitCode?: number; error?: unknown }): void {
        const details = [
            result.exitCode !== undefined ? l10n.t('git 退出码 {0}', String(result.exitCode)) : undefined,
            result.error !== undefined ? String(result.error) : undefined,
        ].filter(Boolean).join('；');
        if (details) {
            y3.log.warn(l10n.t('初始化Y3库失败：{0}', details));
        }
    }

    private registerCommandOfInitProject() {
        let running = false;
        vscode.commands.registerCommand('y3-helper.initProject', async () => {
            if (running) {
                return;
            }
            running = true;
            try {
                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: l10n.t('正在初始化Y3项目...'),
                }, async () => {
                    await env.mapReady(true);
                    if (!env.scriptUri) {
                        vscode.window.showErrorMessage(l10n.t('未找到Y3地图路径，请先用编辑器创建地图或重新指定！'));
                        return;
                    };

                    const scriptUri = env.scriptUri!;
                    // 启用全局脚本后 Y3 库位于 global_script/y3
                    const y3Uri = env.y3RepoUri;
                    if (!y3Uri) {
                        vscode.window.showErrorMessage(l10n.t('未找到Y3脚本库路径！'));
                        return;
                    }
                    const projectUri = env.projectUri;
                    if (!projectUri) {
                        vscode.window.showErrorMessage(l10n.t('未找到Y3项目路径！'));
                        return;
                    }

                    // 所有“问用户”的动作都在这里完成，取消时磁盘不会被改动
                    const result = await initY3Library({
                        projectUri,
                        y3Uri,
                        fixedSource: env.language === 'zh-cn' ? undefined : 'legacy',
                        prompts: {
                            askRepoSource: () => this.askY3LibrarySource(),
                            askUnmanagedAction: (uri, entries) => this.askUnmanagedY3LibraryAction(uri, entries),
                        },
                        clone: (source) => runShell(
                            source === 'gitee'
                                ? l10n.t('初始化Y3项目（Gitee）')
                                : l10n.t('初始化Y3项目（Github）'),
                            'git',
                            ['clone', Y3_LIBRARY_REPO_URLS[source], y3Uri.fsPath],
                        ),
                    });

                    if (!this.reportY3LibraryInitResult(result, y3Uri)) {
                        return;
                    }
                    const repoSource = result.status === 'success' && result.source === 'gitee' ? 'gitee' : 'github';

                    // 检查编辑器版本，如果是 1.0 版本则切换到 1.0 分支
                    const editorVersion = env.editorVersion;
                    if (editorVersion === '1.0') {
                        await runShell(l10n.t("初始化Y3项目"), "git", [
                            "checkout",
                            "-b",
                            "1.0",
                            "origin/1.0"
                        ], y3Uri);
                    }

                    // 启用全局脚本时，Y3 库只应存在于全局目录。地图里残留的副本
                    // 会因为“地图脚本优先于全局脚本”而覆盖全局，需要移除；
                    // 但只移除本工具拉取的仓库，用户自己维护的副本一律保留。
                    if (env.globalScriptEnabled) {
                        const skippedMapY3: string[] = [];
                        for (const map of env.project?.maps ?? []) {
                            const mapY3Uri = map.y3Uri;
                            if (!await y3.fs.isExists(mapY3Uri)) {
                                continue;
                            }
                            if (!await isManagedY3LibraryRepo(mapY3Uri)) {
                                y3.log.warn(l10n.t('已跳过 {0}：它不是本工具拉取的 Y3 库，未删除。', mapY3Uri.fsPath));
                                skippedMapY3.push(mapY3Uri.fsPath);
                                continue;
                            }
                            const removed = await y3.fs.removeFile(mapY3Uri, {
                                recursive: true,
                                useTrash: true,
                            });
                            if (removed) {
                                vscode.window.showInformationMessage(l10n.t('已将原有的 {0} 目录移至回收站', mapY3Uri.fsPath));
                            } else {
                                vscode.window.showWarningMessage(l10n.t('{0} 删除失败，请手动处理。', mapY3Uri.fsPath));
                            }
                        }
                        if (skippedMapY3.length > 0) {
                            vscode.window.showWarningMessage(l10n.t(
                                '以下目录不是本工具拉取的 Y3 库，已保留；它们会覆盖全局脚本，请自行确认是否需要移除：\n{0}',
                                skippedMapY3.join('\n'),
                            ));
                        }
                    }

                    // 初始化配置
                    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(scriptUri, '.log'));
                    if (env.globalScriptUri) {
                        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(env.globalScriptUri, '.log'));
                    }
                    let copySource = vscode.Uri.joinPath(y3Uri, l10n.t('演示/项目配置'));
                    for await (const entry of await vscode.workspace.fs.readDirectory(copySource)) {
                        try {
                            await vscode.workspace.fs.copy(
                                vscode.Uri.joinPath(copySource, entry[0]),
                                vscode.Uri.joinPath(scriptUri, entry[0]),
                                {
                                    overwrite: true,
                                }
                            );
                        } catch {}
                    }

                    // clone y3-maker-config 独立仓库到 .y3maker 目录（是否自动拉取由用户决定）
                    await this.cloneY3MakerConfig(repoSource);

                    // 打开项目
                    await this.context.globalState.update("NewProjectPath", scriptUri.fsPath);
                    await vscode.commands.executeCommand('vscode.openFolder', env.projectUri);

                    this.checkNewProject();

                    mainMenu.init();
                });
            } finally {
                running = false;
            }
        });
    }

    private registerCommandOfInitCloudScript() {
        let running = false;
        vscode.commands.registerCommand('y3-helper.initCloudScript', async () => {
            if (running) {
                return;
            }
            running = true;
            try {
                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: l10n.t('正在初始化云脚本...'),
                }, async () => {
                    await env.mapReady();
                    if (!env.projectUri) {
                        vscode.window.showErrorMessage(l10n.t('未找到Y3项目路径！'));
                        return;
                    }
                    const projectUri = env.projectUri;
                    // 云脚本基础库放在 cloud_script/y3，入口用 require 'y3' 引用
                    const cloudScriptUri = vscode.Uri.joinPath(projectUri, 'cloud_script', 'y3');

                    const result = await initCloudScript({
                        projectUri,
                        cloudScriptUri,
                        prompts: {
                            askRepoSource: () => this.askY3LibrarySource(),
                            askUnmanagedAction: (uri, entries) => this.askUnmanagedCloudScriptAction(uri, entries),
                        },
                        clone: (source) => runShell(
                            l10n.t('初始化云脚本（{0}）', source),
                            'git',
                            ['clone', CLOUD_SCRIPT_REPO_URLS[source], cloudScriptUri.fsPath],
                        ),
                    });

                    if (!this.reportCloudScriptInitResult(result, cloudScriptUri)) {
                        return;
                    }
                    await env.refreshCloudScript();
                    mainMenu.refresh();
                    await env.editorReady(false);
                    await syncMockMls();
                });
            } finally {
                running = false;
            }
        });
    }

    /** 已存在但不是 git 仓库的 cloud_script 目录：只在用户明确选择后才备份替换 */
    private async askUnmanagedCloudScriptAction(cloudScriptUri: vscode.Uri, entries: string[]): Promise<'backup' | 'cancel'> {
        const backupOption = l10n.t('备份并替换');
        const preview = entries.length === 0
            ? l10n.t('空目录')
            : l10n.t('现有 {0} 项：{1}', String(entries.length), entries.slice(0, 6).join('、'));

        const choice = await vscode.window.showInformationMessage(
            l10n.t('检测到已存在的云脚本库目录，要怎么处理？'),
            {
                modal: true,
                detail: l10n.t('{0}\n\n这个目录不是本工具拉取的云脚本库，直接覆盖会丢失你维护的内容。\n备份并替换：先把原目录整份移动到项目根目录的 .cloud-script-backup，再拉取官方仓库。\n取消：先不动。\n\n目录：{1}', preview, cloudScriptUri.fsPath),
            },
            backupOption,
        );

        return choice === backupOption ? 'backup' : 'cancel';
    }

    private reportCloudScriptInitResult(result: CloudScriptInitResult, cloudScriptUri: vscode.Uri): boolean {
        switch (result.status) {
            case 'canceled':
                vscode.window.showWarningMessage(l10n.t('已取消初始化云脚本'));
                return false;
            case 'initialized':
                vscode.window.showErrorMessage(l10n.t('云脚本已经初始化过了！'));
                return false;
            case 'occupied':
                vscode.window.showErrorMessage(l10n.t('{0} 已被占用，请手动删除它！', cloudScriptUri.fsPath));
                return false;
            case 'backup-failed':
                vscode.window.showErrorMessage(result.backupUri
                    ? l10n.t('备份 {0} 失败，部分内容可能在 {1}，请手动处理！', cloudScriptUri.fsPath, result.backupUri.fsPath)
                    : l10n.t('备份 {0} 失败，请手动处理！', cloudScriptUri.fsPath));
                return false;
            case 'clone-failed':
                if (result.restored) {
                    vscode.window.showErrorMessage(l10n.t('云脚本拉取失败，已还原原有目录。'));
                } else if (result.backupUri) {
                    vscode.window.showErrorMessage(l10n.t('云脚本拉取失败！原有目录已备份到 {0}', result.backupUri.fsPath));
                } else {
                    vscode.window.showErrorMessage(l10n.t('云脚本拉取失败！'));
                }
                return false;
            case 'success':
                if (result.backupUri) {
                    vscode.window.showInformationMessage(l10n.t('已备份原目录到 {0}', result.backupUri.fsPath));
                } else {
                    vscode.window.showInformationMessage(l10n.t('云脚本初始化完成'));
                }
                return true;
        }
    }

    private registerCommandOfMakeLuaDoc() {
        vscode.commands.registerCommand('y3-helper.makeLuaDoc', async () => {
            await vscode.window.withProgress({
                title: l10n.t('正在生成文档...'),
                location: vscode.ProgressLocation.Window,
            }, async (progress) => {
                let luaDocMaker = new LuaDocMaker(this.context);
                await luaDocMaker.make();
            });
        });
    }

    private registerCommandOfLaunchGame() {
        vscode.commands.registerCommand('y3-helper.launchGame', async () => {
            cloudScript.cancelAutoAttach();
            let luaArgs: Record<string, string> = {};

            if (config.tracy) {
                luaArgs['lua_tracy'] = 'true';
            }

            if (config.attachWhenLaunch) {
                if (config.multiMode) {
                    const selectedPlayers = [...config.multiPlayers].sort((a, b) => a - b);
                    const selectedPlayerIds = new Set(selectedPlayers);
                    luaArgs['lua_multi_mode'] = 'true';
                    luaArgs['lua_multi_wait_debugger'] = 'true';
                    luaArgs['lua_multi_debug_players'] = config.debugPlayers
                        .filter((id) => selectedPlayerIds.has(id))
                        .sort((a, b) => a - b)
                        .join('#');
                    if (selectedPlayers.length === 0) {
                        vscode.window.showErrorMessage(l10n.t('请至少选择一个玩家才能启动游戏！'));
                        return;
                    }
                } else {
                    luaArgs['lua_wait_debugger'] = 'true';
                }
            }

            await vscode.window.withProgress({
                title: l10n.t('正在启动游戏...'),
                location: vscode.ProgressLocation.Window,
            }, async (progress) => {
                let gameLauncher = new GameLauncher();
                let cloudScriptAttach: cloudScript.CloudScriptAutoAttachOperation | undefined;
                try {
                    // 每次启动前刷新调试器目录与随机端口，云端入口靠这两个文件起监听。
                    await cloudScript.prepare();
                } catch (error) {
                    tools.log.warn(`[Y3-Helper] 云脚本调试准备失败：${String(error)}`);
                }
                try {
                    if (config.attachCloudScriptWhenLaunch && !config.multiMode) {
                        cloudScriptAttach = await cloudScript.beginAutoAttach();
                    }
                } catch (error) {
                    vscode.window.showErrorMessage(String(error));
                    return;
                }

                let suc: boolean;
                try {
                    suc = (await gameLauncher.launch({
                        luaArgs: luaArgs,
                        multi: config.multiMode ? [...config.multiPlayers].sort((a, b) => a - b) : undefined,
                        multiNicknames: config.multiMode ? {...config.multiPlayerNicknames} : undefined,
                        tracy: config.tracy,
                    })).success;
                } catch (error) {
                    cloudScriptAttach?.cancel();
                    throw error;
                }

                if (!suc) {
                    cloudScriptAttach?.cancel();
                    return;
                }

                // 附加调试器要等游戏真正能连上（冷启动可能几十秒），不能阻塞命令返回：
                // 调用方（如 MCP 的 executeCommand）超时后会重试「启动游戏」，开出两个游戏。
                if (config.attachWhenLaunch) {
                    debug.attach().catch((error) => {
                        tools.log.error(l10n.t('附加调试器失败：{0}', String(error)));
                    });
                }
                // 云脚本自动附加同样要等游戏起来（含 30 秒等待与弹窗），也放后台，不阻塞命令返回。
                cloudScriptAttach?.completion.catch((error) => {
                    tools.log.error(String(error));
                });
            });
        });
    }

    private async confirmGenerateGmp(projectPath?: string): Promise<boolean> {
        const confirmOption = l10n.t('确认重建');
        const detail = projectPath
            ? l10n.t(
                '将根据磁盘上的源文件离线重建当前工程所有关卡的 GMP，并覆盖现有 .gmp 文件（首次重建会自动备份为 .gmp.bak）。\n如果编辑器中还有未保存的修改，请先在编辑器中保存。\n\n工程：{0}',
                projectPath,
            )
            : l10n.t(
                '将根据磁盘上的源文件离线重建当前工程所有关卡的 GMP，并覆盖现有 .gmp 文件（首次重建会自动备份为 .gmp.bak）。\n如果编辑器中还有未保存的修改，请先在编辑器中保存。',
            );
        // 模态框自带“取消”按钮，这里只给确认选项
        const choice = await vscode.window.showWarningMessage(
            l10n.t('确定要重建所有关卡 GMP 吗？'),
            {
                modal: true,
                detail,
            },
            confirmOption,
        );
        return choice === confirmOption;
    }

    private registerCommandOfGenerateGmp() {
        vscode.commands.registerCommand('y3-helper.generateGmp', async () => {
            await env.mapReady();
            if (!env.project) {
                vscode.window.showErrorMessage(l10n.t('未找到 Y3 工程'));
                return;
            }

            if (!await this.confirmGenerateGmp(env.projectUri?.fsPath)) {
                return;
            }

            await vscode.window.withProgress({
                title: l10n.t('正在生成所有关卡 GMP...'),
                location: vscode.ProgressLocation.Notification,
            }, async () => {
                const result = await generateAllGmp();
                const errors = result.maps.flatMap((map) =>
                    map.errors.map((error) => map.displayName && map.displayName !== map.name
                        ? `${map.displayName}（目录：${map.name}）：${error}`
                        : `${map.name}：${error}`),
                );
                if (!result.success && errors.length === 0) {
                    errors.push(result.message ?? l10n.t('GMP 生成失败'));
                }
                if (errors.length > 0) {
                    const projectPath = result.projectPath ?? env.projectUri?.fsPath;
                    vscode.window.showWarningMessage(
                        result.maps.length > 0 ? l10n.t('GMP 生成完成，但有错误') : l10n.t('GMP 生成失败'),
                        { modal: true, detail: [projectPath ? `工程：${projectPath}` : '', ...errors].filter(Boolean).join('\n') },
                    );
                    return;
                }

                const warnings = result.maps.flatMap(map => (map.warnings ?? []).map(message => `${map.name}：${message}`));
                if (warnings.length > 0) {
                    vscode.window.showWarningMessage(l10n.t('GMP 生成完成，部分段未重建'), {
                        modal: true,
                        detail: warnings.join('\n'),
                    });
                    return;
                }

                const changed = result.maps
                    .filter((map) => map.changed)
                    .map((map) => map.name);
                vscode.window.showInformationMessage(
                    changed.length > 0
                        ? l10n.t('GMP 已更新：{0}', changed.join(', '))
                        : l10n.t('所有关卡 GMP 已是最新'),
                );
            });
        });
    }

    private registerCommandOfKillGame() {
        vscode.commands.registerCommand('y3-helper.killGame', async () => {
            await killGame();
        });
    }

    private registerCommandOfLaunchEditor() {
        vscode.commands.registerCommand('y3-helper.launchEditor', async () => {
            await vscode.window.withProgress({
                title: l10n.t('正在启动编辑器...'),
                location: vscode.ProgressLocation.Window,
            }, async (progress) => {
                let editorLauncher = new EditorLauncher();
                await editorLauncher.launch();
            });
        });
    }

    private registerCommandOfAttach() {
        vscode.commands.registerCommand('y3-helper.attach', async () => {
            await debug.attach();
        });
        vscode.commands.registerCommand('y3-helper.attachCloudScript', async () => {
            await cloudScript.attach();
        });
    }

    private mcpProjectSettings() {
        const project = env.projectUri;
        const folder = project && vscode.workspace.getWorkspaceFolder(project);
        if (!folder || !project ||
            folder.uri.toString().toLowerCase() !== project.toString().toLowerCase()) {
            return undefined;
        }
        return {
            folder,
            configuration: vscode.workspace.getConfiguration('Y3-Helper', folder.uri),
            target: vscode.workspace.workspaceFile
                ? vscode.ConfigurationTarget.WorkspaceFolder
                : vscode.ConfigurationTarget.Workspace,
        };
    }

    private getPinnedMcpPort(settings = this.mcpProjectSettings()): number | undefined {
        const record = settings?.configuration.inspect<number>(MCP_PORT_SETTING);
        const configured = settings?.target === vscode.ConfigurationTarget.WorkspaceFolder
            ? record?.workspaceFolderValue
            : record?.workspaceValue;
        return IS_VALID_MCP_PORT(configured) ? configured : undefined;
    }

    private getMcpPort(): number {
        return this.getPinnedMcpPort() ?? mcp.MCP_HTTP_PORT;
    }

    private currentMcpEndpoint(): string {
        return this.tcpServer?.endpoint ?? MCP_ENDPOINT_FOR_PORT(this.getMcpPort());
    }

    private refreshMcpStatus() {
        this.mcpDefinitionProvider?.refresh();
        void mainMenu.refresh();
    }

    private async startTCPServer(silent = false, manualPort?: number, save?: () => PromiseLike<void>): Promise<boolean> {
        if (this.mcpBusy || this.mcpClosed) {
            if (!silent) {
                void vscode.window.showWarningMessage(l10n.t('MCP 服务正在切换，请稍后再试。'));
            }
            return false;
        }
        this.mcpBusy = true;
        const existing = this.tcpServer;
        const candidate = existing ?? new mcp.TCPServer();
        const settings = this.mcpProjectSettings();
        const pinned = this.getPinnedMcpPort(settings);
        const port = manualPort ?? pinned ?? mcp.MCP_HTTP_PORT;
        const findFallback = !existing && manualPort === undefined && pinned === undefined && settings !== undefined;
        let applied = false;
        try {
            const selected = await BIND_PROJECT_MCP_PORT(port, findFallback, (attempt, persist) => {
                if (!persist || !settings) {
                    return candidate.rebind(attempt, save);
                }
                return candidate.rebind(attempt, async () => {
                    if (this.mcpProjectSettings()?.folder.uri.toString() !== settings.folder.uri.toString()) {
                        throw new Error(l10n.t('工作区已切换，取消保存自动选择的 MCP 端口。'));
                    }
                    await settings.configuration.update(MCP_PORT_SETTING, attempt, settings.target);
                });
            }, () => !this.mcpClosed && (
                !settings || this.mcpProjectSettings()?.folder.uri.toString() === settings.folder.uri.toString()
            ));
            if (selected === undefined || this.mcpClosed) {
                if (!silent && !this.mcpClosed) {
                    void vscode.window.showWarningMessage(existing
                        ? l10n.t('MCP 端口 {0} 无法监听。保留原端口 {1}，未保存。', port, existing.port)
                        : findFallback
                            ? l10n.t('MCP 默认端口及从 {0} 起的备用端口均无法监听，未启动。', MCP_FIRST_FALLBACK_PORT)
                            : l10n.t('MCP 端口 {0} 无法监听，未启动。', port));
                }
                return false;
            }
            this.tcpServer = candidate;
            applied = true;
            if (selected !== port) {
                tools.log.info(`[Y3-Helper] Default MCP port ${port} occupied; saved project port ${selected}`);
            }
            this.refreshMcpStatus();
            if (!existing) {
                // Hub failures must not report that a successful bind failed.
                void getMcpHub()?.start().catch((error) => tools.log.error('[Y3-Helper] MCP client hub startup failed:', error));
            }
            return true;
        } catch (error) {
            tools.log.error('[Y3-Helper] Failed to apply MCP endpoint:', error);
            if (!silent && !this.mcpClosed) {
                void vscode.window.showErrorMessage(l10n.t(
                    '无法应用 MCP 端口 {0}。旧端口和原设置未切换：{1}',
                    port, error instanceof Error ? error.message : String(error),
                ));
            }
            return false;
        } finally {
            if (!existing && !applied) {
                candidate.dispose();
            }
            this.mcpBusy = false;
            this.refreshMcpStatus();
        }
    }

    private stopTCPServer() {
        if (this.tcpServer) {
            this.tcpServer.dispose();
            this.tcpServer = undefined;
            this.refreshMcpStatus();
            tools.log.info('[Y3-Helper] TCP Server stopped');
        }
    }

    private registerMcpServerDefinitionProvider() {
        const provider = new mcp.McpDefinitionProvider(() => this.tcpServer?.endpoint);
        this.mcpDefinitionProvider = provider;
        this.context.subscriptions.push(provider, provider.register(), new vscode.Disposable(() => {
            this.mcpClosed = true;
            this.stopTCPServer();
        }));
    }

    private async tryAutoStartMCP() {
        if (this.tcpServer || this.autoStartMCPTask) {
            return;
        }

        this.autoStartMCPTask = (async () => {
            try {
                await env.mapReady();
                // 没有加载到 Y3 地图工程时不启动，MCP 工具全部依赖工程上下文
                if (this.tcpServer || !env.project) {
                    return;
                }
                await this.runStartupStep('startMCPServer', () => this.startTCPServer(true));
            } catch (error) {
                this.logStartupError('tryAutoStartMCP', error);
            }
        })();

        try {
            await this.autoStartMCPTask;
        } finally {
            this.autoStartMCPTask = undefined;
        }
    }

    private registerCommandOfMCP() {
        const register = (name: string, callback: (...args: any[]) => unknown) =>
            this.context.subscriptions.push(vscode.commands.registerCommand(name, callback));

        register('y3-helper.getMcpServiceState', () => ({
            configuredPort: this.getMcpPort(),
            runningPort: this.tcpServer?.port,
        }));

        register('y3-helper.configureMcpPort', async () => {
            await env.mapReady();
            const settings = this.mcpProjectSettings();
            if (!env.project || !settings) {
                void vscode.window.showWarningMessage(l10n.t('请先将此 Y3 地图的根目录作为 VS Code 工作区文件夹打开。'));
                return;
            }
            const entered = await vscode.window.showInputBox({
                title: l10n.t('设置本项目的 MCP 端口'),
                value: String(this.getMcpPort()),
                prompt: l10n.t('端口保存到当前地图项目，按 Enter 立即切换监听。默认 8766。'),
                validateInput: (value) => /^\d+$/.test(value.trim()) && IS_VALID_MCP_PORT(Number(value))
                    ? undefined : l10n.t('请输入 1024 到 65535 之间的整数端口。'),
            });
            if (entered === undefined) {
                return;
            }
            if (this.mcpProjectSettings()?.folder.uri.toString() !== settings.folder.uri.toString()) {
                void vscode.window.showWarningMessage(l10n.t('工作区已切换，未保存 MCP 端口。'));
                return;
            }
            const port = Number(entered);
            if (!IS_VALID_MCP_PORT(port)) {
                return;
            }
            const started = await this.startTCPServer(false, port,
                () => settings.configuration.update(MCP_PORT_SETTING, port, settings.target));
            if (started) {
                void vscode.window.showInformationMessage(l10n.t('项目 MCP 端口已保存并应用：{0}', MCP_ENDPOINT_FOR_PORT(port)));
            }
        });

        register('y3-helper.copyMcpEndpoint', async () => {
            const endpoint = this.tcpServer?.endpoint ?? MCP_ENDPOINT_FOR_PORT(this.getMcpPort());
            await vscode.env.clipboard.writeText(endpoint);
            void vscode.window.showInformationMessage(this.tcpServer
                ? l10n.t('已复制正在监听的 MCP 地址：{0}', endpoint)
                : l10n.t('已复制配置地址（MCP 服务未启动）：{0}', endpoint));
        });

        register('y3-helper.startMCPServer', async () => {
            await env.mapReady();
            if (!env.project) {
                void vscode.window.showWarningMessage(l10n.t('未检测到已初始化的 Y3 地图。'));
                return;
            }
            if (this.tcpServer) {
                void vscode.window.showInformationMessage(l10n.t('MCP Server 正在运行：{0}', this.tcpServer.endpoint));
                return;
            }
            if (await this.startTCPServer()) {
                void vscode.window.showInformationMessage(l10n.t('MCP Server 已启动：{0}', this.currentMcpEndpoint()));
            }
        });

        register('y3-helper.stopMCPServer', () => {
            if (this.mcpBusy) {
                void vscode.window.showWarningMessage(l10n.t('MCP 服务正在切换，请稍后再试。'));
                return;
            }
            if (!this.tcpServer) {
                void vscode.window.showInformationMessage(l10n.t('MCP Server 未运行'));
                return;
            }
            this.stopTCPServer();
            void vscode.window.showInformationMessage(l10n.t('MCP Server 已停止'));
        });

        register('y3-helper.showMcpDoc', async () => {
            const document = await vscode.workspace.openTextDocument({
                language: 'markdown',
                content: MCP_DOC_FOR_ENDPOINT(this.tcpServer?.endpoint ?? MCP_ENDPOINT_FOR_PORT(this.getMcpPort())),
            });
            await vscode.window.showTextDocument(document);
        });
    }

    private checkNewProject() {
        let newProjectPath = this.context.globalState.get("NewProjectPath");
        if (!newProjectPath) {
            return;
        };
        if (!vscode.workspace.workspaceFolders) {
            return;
        };
        let workspaceUri = vscode.workspace.workspaceFolders[0].uri;
        if (!workspaceUri) {
            return ;
        };
        if (this.context.globalState.get("NewProjectPath") === workspaceUri.fsPath) {
            this.context.globalState.update("NewProjectPath", undefined);
            new Promise(async () => {
                await vscode.commands.executeCommand(
                    'vscode.open',
                    vscode.Uri.joinPath(workspaceUri, 'main.lua'),
                );
                vscode.window.showInformationMessage(l10n.t("欢迎使用Y3编辑器！"));
            });
        };
    }

    private logStartupError(step: string, error: unknown) {
        tools.log.error(`[Y3-Helper] Startup step failed: ${step}`, error);
    }

    private async runStartupStep(step: string, action: () => Promise<unknown> | unknown): Promise<void> {
        try {
            await action();
        } catch (error) {
            this.logStartupError(step, error);
        }
    }

    public start() {
        this.registerCommandOfInitProject();
        this.registerCommandOfInitCloudScript();
        this.registerCommandOfMakeLuaDoc();
        this.registerCommandOfLaunchGame();
        this.registerCommandOfGenerateGmp();
        this.registerCommandOfKillGame();
        this.registerCommandOfAttach();
        this.registerCommandOfLaunchEditor();
        this.registerCommandOfMCP();
        this.registerMcpServerDefinitionProvider();

        this.reloadEnvWhenConfigChange();

        this.registerCommandOfNetworkServer();
        this.registerCommonCommands();
        this.registerCommandOfUpdateY3MakerConfig();
        this.registerCommandOfCloneY3MakerConfig();

        // 项目切换时自动清理 MCP 连接缓存并重新初始化
        vscode.workspace.onDidChangeWorkspaceFolders(async () => {
            const hub = getMcpHub();
            if (hub) {
                try {
                    await hub.resetConnections();
                } catch (error) {
                    tools.log.error('[Y3-Helper] Failed to reset MCP connections after workspace change', error);
                }
            }
        });

        env.onDidChange(() => {
            void this.tryAutoStartMCP();
        });

        setTimeout(async () => {
            await this.runStartupStep('checkNewProject', () => this.checkNewProject());
            await this.runStartupStep('mainMenu.init', () => mainMenu.init());

            // 后台检测 Y3Maker 配置更新 + MCP 启动（需保证 .y3maker 的恢复在 MCP 前完成，否则 McpHub 会误创建 .y3maker 目录）
            (async () => {
                try {
                    await env.mapReady();
                    if (!env.project) {
                        return;
                    }
                    // 先做 .y3maker 的恢复，必须在 MCP 启动前完成。
                    // 后台只做增量动作：目录不存在、且偏好为 always 时才 clone。
                    // partial（需要用户决策）和 foreign（不是我们的仓库）一律不碰，
                    // 免得静默覆盖用户目录（提示交给主菜单节点）。
                    let cloned = false;
                    if (getCloneY3MakerPreference() === 'always') {
                        cloned = await cloneY3MakerIfMissing(env.projectUri!);
                    }
                    if (cloned && webviewProvider) {
                        await webviewProvider.reloadCodemakerResources();
                    }
                    // 检测版本更新
                    await checkForUpdates(env.projectUri!);
                    // 刷新主菜单树视图，使更新节点根据状态显示/隐藏
                    mainMenu.refresh();
                } catch {
                    // 静默跳过
                }

                // 仅在 Y3 仓库已初始化后才自动启动 MCP Server（静默模式）
                await this.tryAutoStartMCP();
            })();

            // 先确定全局脚本是否启用，后面的产物（meta/插件等）依赖它决定落点
            await this.runStartupStep('globalScript.init', () => globalScript.init());
            await this.runStartupStep('metaBuilder.init', () => metaBuilder.init());
            await this.runStartupStep('debug.init', () => debug.init(this.context));
            await this.runStartupStep('cloudScript.init', () => cloudScript.init(this.context));
            await this.runStartupStep('console.init', () => console.init());
            await this.runStartupStep('editorTable.init', () => editorTable.init());
            await this.runStartupStep('plugin.init', () => plugin.init());
            await this.runStartupStep('luaLanguage.init', () => luaLanguage.init());
            await this.runStartupStep('ecaCompiler.init', () => ecaCompiler.init());
            await this.runStartupStep('y3.version.init', () => y3.version.init());
        }, 100);
    }
}

export async function activate(context: vscode.ExtensionContext): Promise<Y3HelperTestApi | undefined> {
    await config.load(context.storageUri);
    let osLocale = await import('os-locale');
    y3.setContext(context);
    let language = vscode.workspace.getConfiguration('Y3-Helper').get('Language');
    if (language === 'default') {
        // VSCode的语言或系统语言任意一个是中文，则使用中文
        if (vscode.env.language === 'zh-cn' || await osLocale.osLocale() === 'zh-CN') {
            language = 'zh-cn';
        } else {
            language = 'en';
        }
    }
    env.language = language as any;
    if (language !== 'zh-cn') {
        await l10n.config({
            uri: y3.uri(context.extensionUri, 'l10n/bundle.l10n.json').toString(),
        });
    }
    let helper = new Helper(context);

    helper.start();

    // 初始化 CodeMaker 模块
    initCodeMaker(context);

    initLaunchAgent(context);

    if (context.extensionMode === vscode.ExtensionMode.Test) {
        return {
            config: config as unknown as TestConfigApi,
            env: env as unknown as TestEnvApi,
            readPersistedConfig: () => config.readPersisted(),
        };
    }
    return undefined;
}

export function deactivate() {
    shutdownLaunchAgent();
    stopCodeMaker();
}
