import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';

export const MCP_SERVER_PROVIDER_ID = 'y3-helper.mcp-servers';

export class McpDefinitionProvider implements vscode.McpServerDefinitionProvider, vscode.Disposable {
    private readonly changeEmitter = new vscode.EventEmitter<void>();

    readonly onDidChangeMcpServerDefinitions = this.changeEmitter.event;

    constructor(private readonly getEndpoint: () => string | undefined) { }

    register(): vscode.Disposable {
        return vscode.lm.registerMcpServerDefinitionProvider(MCP_SERVER_PROVIDER_ID, this);
    }

    provideMcpServerDefinitions(): vscode.McpServerDefinition[] {
        const endpoint = this.getEndpoint();
        if (!endpoint) {
            return [];
        }
        return [new vscode.McpHttpServerDefinition(l10n.t('Y3开发助手'), vscode.Uri.parse(endpoint))];
    }

    refresh(): void {
        this.changeEmitter.fire();
    }

    dispose(): void {
        this.changeEmitter.dispose();
    }
}
