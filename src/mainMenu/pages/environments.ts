import { env } from "../../env";
import { TreeNode, ViewInExplorerNode, ViewInNewVSCode, ViewInVSCode } from "../treeNode";
import * as vscode from 'vscode';
import * as y3 from 'y3-helper';
import { 插件管理 } from './plugin';
import { isCloudScriptInitialized } from '../../cloudScriptInit';
import * as l10n from '@vscode/l10n';


export class 环境 extends TreeNode {
    constructor() {
        super(l10n.t('环境'), {
            iconPath: new vscode.ThemeIcon('server-environment'),
            show: async () => {
                await env.mapReady();
                return env.scriptUri !== undefined;
            },
            childs: [
                new 插件管理,
                new TreeNode(l10n.t('编辑器'), {
                    update: async (node) => {
                        await env.editorReady(true);
                        node.tooltip     = env.editorUri?.fsPath;
                        node.iconPath    = env.editorUri ? new vscode.ThemeIcon('settings') : new vscode.ThemeIcon('error');
                        node.description = env.editorUri ? env.editorUri.fsPath : '未找到编辑器';
                        node.childs      = env.editorUri ? [
                            new TreeNode(l10n.t('启动编辑器'), {
                                command: {
                                    command: 'y3-helper.shell',
                                    title: l10n.t('启动编辑器'),
                                    arguments: [
                                        'start',
                                        env.editorUri.fsPath,
                                    ]
                                },
                                iconPath: new vscode.ThemeIcon('play'),
                            }),
                            new ViewInExplorerNode(env.editorUri),
                            new TreeNode(l10n.t('本地版本'), {
                                iconPath: new vscode.ThemeIcon('versions'),
                                description: l10n.t('获取中...'),
                                tooltip: l10n.t('获取中...'),
                                init: (node) => subscribeUpdate(node),
                                update: async (node) => {
                                    let version = await y3.version.getClient();
                                    node.description = version ? String(version.display) : l10n.t('获取失败...');
                                    node.tooltip     = version ? String(version.version) : undefined;
                                    subscribeUpdate(node);
                                },
                            }),
                            new TreeNode(l10n.t('最新版本'), {
                                iconPath: new vscode.ThemeIcon('cloud-download'),
                                description: l10n.t('获取中...'),
                                tooltip: l10n.t('获取中...'),
                                init: (node) => subscribeUpdate(node),
                                update: async (node) => {
                                    let version = await y3.version.getServer();
                                    node.description = version ? String(version.display) : l10n.t('获取失败...');
                                    node.tooltip     = version ? String(version.version) : undefined;
                                },
                            }),
                        ] : undefined;
                    },
                }),
                new TreeNode(l10n.t('Lua脚本'), {
                    update: async (node) => {
                        await env.mapReady(true);
                        node.tooltip     = env.scriptUri?.fsPath;
                        node.iconPath    = env.scriptUri ? new vscode.ThemeIcon('book') : new vscode.ThemeIcon('error');
                        node.description = env.scriptUri ? env.scriptUri.fsPath : l10n.t('未找到Lua脚本');
                        node.childs      = env.scriptUri ? [
                            new ViewInExplorerNode(env.scriptUri),
                            new ViewInVSCode(env.scriptUri),
                            new ViewInNewVSCode(env.scriptUri),
                        ] : undefined;
                    },
                }),
                new TreeNode(l10n.t('云脚本'), {
                    update: async (node) => {
                        await env.mapReady();
                        const y3Uri = env.projectUri
                            ? vscode.Uri.joinPath(env.projectUri, 'cloud_script', 'y3')
                            : undefined;
                        const initialized = y3Uri ? await isCloudScriptInitialized(y3Uri) : false;
                        node.tooltip     = y3Uri?.fsPath;
                        node.iconPath    = new vscode.ThemeIcon(initialized ? 'cloud' : 'cloud-download');
                        node.description = initialized ? undefined : l10n.t('未初始化');
                        node.childs      = !y3Uri ? undefined : initialized ? [
                            new TreeNode(l10n.t('查看云脚本日志'), {
                                iconPath: new vscode.ThemeIcon('output'),
                                tooltip: l10n.t('打开最近一次的云脚本运行日志'),
                                command: {
                                    command: 'y3-helper.openCloudScriptLog',
                                    title: l10n.t('查看云脚本日志'),
                                },
                            }),
                            new TreeNode(l10n.t('查看本地模拟服务日志'), {
                                iconPath: new vscode.ThemeIcon('server-process'),
                                tooltip: l10n.t('打开最近一次的本地模拟服务日志'),
                                command: {
                                    command: 'y3-helper.openCloudScriptServerLog',
                                    title: l10n.t('查看本地模拟服务日志'),
                                },
                            }),
                        ] : [
                            new TreeNode(l10n.t('初始化云脚本'), {
                                iconPath: new vscode.ThemeIcon('cloud-download'),
                                tooltip: l10n.t('从官方仓库拉取云脚本库到 {0}', y3Uri.fsPath),
                                command: {
                                    command: 'y3-helper.initCloudScript',
                                    title: l10n.t('初始化云脚本'),
                                },
                            }),
                        ];
                    },
                })
            ],
        });
    }
};

function subscribeUpdate(node: TreeNode) {
    y3.version.onDidChange(() => {
        node.refresh();
    });
}

/** 打开目录下匹配的文件里最新的一个 */
async function openLatestFile(dirUri: vscode.Uri, pattern: RegExp, emptyHint: string) {
    let entries: [string, vscode.FileType][] = [];
    try {
        entries = await vscode.workspace.fs.readDirectory(dirUri);
    } catch { }
    let latest: { uri: vscode.Uri; mtime: number } | undefined;
    for (const [name, type] of entries) {
        if (type !== vscode.FileType.File || !pattern.test(name)) {
            continue;
        }
        const uri = vscode.Uri.joinPath(dirUri, name);
        try {
            const stat = await vscode.workspace.fs.stat(uri);
            if (!latest || stat.mtime > latest.mtime) {
                latest = { uri, mtime: stat.mtime };
            }
        } catch { }
    }
    if (!latest) {
        vscode.window.showInformationMessage(emptyHint);
        return;
    }
    await vscode.commands.executeCommand('vscode.open', latest.uri);
}

function getCloudScriptUri() {
    return env.projectUri ? vscode.Uri.joinPath(env.projectUri, 'cloud_script') : undefined;
}

vscode.commands.registerCommand('y3-helper.openCloudScriptLog', async () => {
    const cloudScriptUri = getCloudScriptUri();
    if (!cloudScriptUri) {
        return;
    }
    await openLatestFile(
        vscode.Uri.joinPath(cloudScriptUri, 'script_log'),
        /^mls_local_mls_.*\.txt$/i,
        l10n.t('还没有云脚本日志，先启动一次游戏。'),
    );
});

vscode.commands.registerCommand('y3-helper.openCloudScriptServerLog', async () => {
    const cloudScriptUri = getCloudScriptUri();
    if (!cloudScriptUri) {
        return;
    }
    await openLatestFile(
        vscode.Uri.joinPath(cloudScriptUri, 'mls_log'),
        /^y3logger_/i,
        l10n.t('还没有本地模拟服务日志，先启动一次游戏。'),
    );
});
