import * as vscode from 'vscode';
import { env } from './env';
import * as tools from './tools';
import { config } from './config';
import * as y3 from 'y3-helper';
import * as l10n from '@vscode/l10n';
import {
    debugAddressForPlayer,
    isManagedDebugSession,
    isMapDebugSession,
    planMissingMultiDebugPlayers,
} from './debugPlayerSessions';
const debuggerPath = '3rd/debugger';

let debugSessions: vscode.DebugSession[] = [];

export function init(context: vscode.ExtensionContext) {
    const extensionUri = vscode.Uri.joinPath(context.extensionUri, debuggerPath);
    let debuggerContext: vscode.ExtensionContext = {
        subscriptions:                  context.subscriptions,
        workspaceState:                 context.workspaceState,
        globalState:                    context.globalState,
        secrets:                        context.secrets,
        extensionUri:                   extensionUri,
        extensionPath:                  extensionUri.fsPath,
        environmentVariableCollection:  context.environmentVariableCollection,
        asAbsolutePath: (relativePath: string) => {
            return vscode.Uri.joinPath(extensionUri, relativePath).fsPath;
        },
        storageUri:                     context.storageUri,
        storagePath:                    context.storagePath,
        globalStorageUri:               context.globalStorageUri,
        globalStoragePath:              context.globalStoragePath,
        logUri:                         context.logUri,
        logPath:                        context.logPath,
        extensionMode:                  context.extensionMode,
        extension:                      context.extension,
        languageModelAccessInformation: context.languageModelAccessInformation,
    };

    let debug = require('../' + debuggerPath + '/js/extension.js');
    debug.activate(debuggerContext);

    function updateDebuggerPath() {
        if (!env.project) {
            return;
        }
        for (const map of env.project.maps) {
            tools.fs.writeFile(map.scriptUri, 'log/debugger_path.lua', `return [[${debuggerContext.extensionUri.fsPath}]]`);
        }
        if (env.globalScriptUri) {
            tools.fs.writeFile(env.globalScriptUri, 'log/debugger_path.lua', `return [[${debuggerContext.extensionUri.fsPath}]]`);
        }
    }

    updateDebuggerPath();
    env.onDidChange(() => {
        updateDebuggerPath();
    });

    let launch = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
    launch.text = l10n.t('✨启动');
    launch.tooltip = l10n.t('启动游戏');
    launch.command = 'y3-helper.launchGame';

    let attach = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
    attach.text = l10n.t('💡附加');
    attach.tooltip = l10n.t('调试器附加客户端');
    attach.command = 'y3-helper.attach';

    let attachCloud = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
    attachCloud.text = l10n.t('☁️附加云脚本');
    attachCloud.tooltip = l10n.t('调试器附加云脚本');
    attachCloud.command = 'y3-helper.attachCloudScript';

    function updateItems() {
        if (vscode.workspace.getConfiguration('Y3-Helper', vscode.workspace.workspaceFolders?.[0]).get('ShowStatusBarItem')) {
            launch.show();
            attach.show();
        } else {
            launch.hide();
            attach.hide();
        }
        if (config.multiMode) {
            attachCloud.text = l10n.t('☁️附加云脚本（多开不可用）');
            attachCloud.tooltip = l10n.t('本地多开连接正式远程云脚本服，不能附加本地云脚本调试器。');
            attachCloud.command = undefined;
        } else {
            attachCloud.text = l10n.t('☁️附加云脚本');
            attachCloud.tooltip = l10n.t('调试器附加云脚本');
            attachCloud.command = 'y3-helper.attachCloudScript';
        }
        if (env.hasCloudScript && process.platform === 'win32'
            && vscode.workspace.getConfiguration('Y3-Helper', vscode.workspace.workspaceFolders?.[0]).get('ShowStatusBarItem')) {
            attachCloud.show();
        } else {
            attachCloud.hide();
        }
    }

    updateItems();
    vscode.workspace.onDidChangeConfiguration(() => {
        updateItems();
    });
    env.onDidChange(() => {
        updateItems();
    });

    vscode.debug.onDidStartDebugSession((e) => {
        if (!isManagedDebugSession(e.type, e)) {
            return;
        }
        debugSessions.push(e);
    });

    vscode.debug.onDidTerminateDebugSession((e) => {
        let idx = debugSessions.indexOf(e);
        if (idx !== -1) {
            debugSessions.splice(idx, 1);
            if (isMapDebugSession(e)) {
                checkNeedAttach();
            }
        }
    });

    startWaitDebuggerHelper();
}

async function findWaitDebuggerFiles(): Promise<vscode.Uri[]> {
    if (!env.project) {
        return [];
    }
    const waitFiles: vscode.Uri[] = [];
    for (const map of env.project.maps) {
        const logPath = y3.uri(map.scriptUri, '.log', 'wait_debugger');
        if (await y3.fs.isExists(logPath)) {
            waitFiles.push(logPath);
        }
    }

    if (env.globalScriptUri) {
        const logPath = y3.uri(env.globalScriptUri, '.log', 'wait_debugger');
        if (await y3.fs.isExists(logPath)) {
            waitFiles.push(logPath);
        }
    }
    return waitFiles;
}

async function removeWaitDebuggerFiles(waitFiles: readonly vscode.Uri[]) {
    await Promise.all(waitFiles.map((logPath) => y3.fs.removeFile(logPath)));
}

async function checkNeedAttach() {
    const waitFiles = await findWaitDebuggerFiles();
    if (waitFiles.length === 0) {
        return;
    }

    if (!config.multiMode) {
        if (debugSessions.some(isMapDebugSession)) {
            await removeWaitDebuggerFiles(waitFiles);
            return;
        }
        if (await attachForOnePlayer()) {
            await removeWaitDebuggerFiles(waitFiles);
        }
        return;
    }

    const configuredPlayerIds = config.multiPlayers.filter((id) => config.debugPlayers.includes(id));
    const plan = planMissingMultiDebugPlayers(
        configuredPlayerIds,
        debugSessions.filter(isMapDebugSession),
    );
    if (!plan.consumeWaitMarker) {
        return;
    }
    if (plan.missingPlayerIds.length === 0) {
        await removeWaitDebuggerFiles(waitFiles);
        return;
    }

    const results = await Promise.all(
        plan.missingPlayerIds.map((id) => attachForOnePlayer(id)),
    );
    if (results.every((succeeded) => succeeded)) {
        await removeWaitDebuggerFiles(waitFiles);
    }
}

async function startWaitDebuggerHelper() {
    while (true) {
        await y3.sleep(1000);
        await checkNeedAttach();
    }
}

function getName(id?: number) {
    return id ? l10n.t('💡客户端【{0}】', id) : l10n.t('💡客户端');
}

function findDebugSession(id?: number) {
    let name = getName(id);
    return debugSessions.find((s) => isMapDebugSession(s) && s.name === name);
}

async function attachForOnePlayer(id?: number) {
    y3.log.info(l10n.t('正在启动调试器({0})', getName(id)));
    let folder = vscode.workspace.getWorkspaceFolder(env.scriptUri!)
              ?? vscode.workspace.getWorkspaceFolder(env.globalScriptUri!)
              ?? vscode.workspace.workspaceFolders?.[0];
    let suc = await vscode.debug.startDebugging(folder, {
        "type": "y3lua",
        "request": "attach",
        "name": getName(id),
        "address": debugAddressForPlayer(id),
        "outputCapture": [],
        "stopOnEntry": false,
        "sourceCoding": "utf8",
    });
    return suc;
}

function prepareReconnect(session: vscode.DebugSession, timeout: number) {
    y3.log.info(l10n.t('准备重连调试器({0})', session.name));
    let trg = vscode.debug.onDidTerminateDebugSession(async (e) => {
        if (e === session) {
            trg.dispose();
            y3.log.info(l10n.t('正在重连调试器({0})', session.name));
            let folder = vscode.workspace.getWorkspaceFolder(env.scriptUri!)
                    ?? vscode.workspace.getWorkspaceFolder(env.globalScriptUri!)
                    ?? vscode.workspace.workspaceFolders?.[0];
            await vscode.debug.startDebugging(folder, session.configuration);
        }
    });
    setTimeout(() => {
        trg.dispose();
    }, timeout);
}

export async function attach(): Promise<boolean> {
    await Promise.all(debugSessions.filter(isMapDebugSession).map((s) => vscode.debug.stopDebugging(s)));
    if (config.multiMode) {
        if (config.multiPlayers.length === 0) {
            return false;
        }
        let results = await Promise.all(config.multiPlayers
            . filter((id) => config.debugPlayers.includes(id))
            . map((id) => attachForOnePlayer(id))
        );
        return results.every((suc) => suc);
    } else {
        let suc = await attachForOnePlayer();
        return suc;
    }
}

export async function prepareForRestart(needDebugger?: boolean, id?: number) {
    if (needDebugger === false) {
        return;
    }
    let session = findDebugSession(id);
    // 如果没有传入参数，则重启当前的活动调试器
    if (needDebugger === undefined) {
        if (!session) {
            return;
        }
    }if (session) {
        prepareReconnect(session, 10000);
        return true;
    }

    // 等待2秒，避免直接附加到当前的游戏中
    await y3.sleep(2000);
    await attachForOnePlayer(id);
    // 但还是有一定几率会附加到当前的游戏中，
    // 因此发现很快又断开后，再次附加
    session = findDebugSession(id);
    if (!session) {
        return false;
    }
    prepareReconnect(session, 10000);
    return true;
}
