export const MCP_HTTP_PORT = 8766;
export const MCP_FIRST_FALLBACK_PORT = 8770;
export const MCP_MAX_PORT = 65535;
export const MCP_PORT_SETTING = 'McpHttpPort';

export const IS_VALID_MCP_PORT = (value: unknown): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= MCP_MAX_PORT;

export const MCP_ENDPOINT = `http://127.0.0.1:${MCP_HTTP_PORT}/mcp`;
export const MCP_ENDPOINT_FOR_PORT = (port: number): string => `http://127.0.0.1:${port}/mcp`;

/** Use the real listener to reserve a port; a separate availability probe can race another window. */
export const BIND_PROJECT_MCP_PORT = async (
    preferred: number,
    allowFallback: boolean,
    bind: (port: number, persist: boolean) => Promise<boolean>,
    active: () => boolean = () => true,
): Promise<number | undefined> => {
    if (!active()) {
        return undefined;
    }
    if (await bind(preferred, false)) {
        return preferred;
    }
    if (allowFallback) {
        for (let port = MCP_FIRST_FALLBACK_PORT; port <= MCP_MAX_PORT && active(); port++) {
            if (port !== preferred && await bind(port, true)) {
                return port;
            }
        }
    }
    return undefined;
};

const FENCE = '```';

export const MCP_INSTRUCTIONS = `Y3-Helper MCP server: control the Y3 game editor project opened in VS Code.

The server only listens on ${MCP_ENDPOINT} while VS Code is running on an initialized Y3 project. Game tools return an error when no game is running.

Typical workflow:
1. launch_game to start the game, then get_game_status to confirm a client is attached.
2. execute_lua to inspect or change runtime state. Keep snippets small and read the returned value.
3. After editing Lua files, quick_restart to reload game code instead of relaunching.
4. get_logs and read_problems_lua to diagnose failures.
5. For multi-player testing, call get_multi_player_roles, then launch_game with { multiMode: true, players: [roleId, ...] }.
6. When several game windows run, target one with clientSlot or roleId from get_game_status. In a multi-player session, omitting both from quick_restart/stop_game operates on every connected window.
7. stop_game only quits the game logic over TCP; the game process usually stays alive behind the in-game quit confirmation dialog. Call kill_game to force kill this project's game processes (never the editor), including windows that never connected or when no session exists.
8. After editing editor_table/UI/terrain/Lua files, call generate_gmp to rebuild every level gmp offline before launch_game.
9. Use get_ui_canvas to discover dot-separated UI node paths, then call get_ui_center_by_path or trigger_ui_touch_event_by_path to inspect screen coordinates or click runtime UI controls.`;

const TOOL_TABLE = [
    '| 工具 | 说明 |',
    '| --- | --- |',
    '| `launch_game` | 启动游戏；传 `multiMode/players` 可多开 |',
    '| `get_multi_player_roles` | 查询多开角色、名称与本地存档昵称 |',
    '| `get_game_status` | 查询游戏与已连接客户端的运行状态 |',
    '| `execute_lua` | 在运行中的游戏里执行 Lua 代码 |',
    '| `quick_restart` | 快速重启游戏；多开无目标时重启全部窗口 |',
    '| `stop_game` | 停止游戏逻辑（发退出命令），进程可能停留在游戏内确认框；多开无目标时停止全部已连接窗口 |',
    '| `kill_game` | 强制结束本工程的游戏进程（不结束编辑器），并清理会话 |',
    '| `get_logs` | 读取最近的游戏日志 |',
    '| `capture_screenshot` | 截取游戏画面 |',
    '| `read_problems_lua` | 获取工程内 Lua 文件的静态检查诊断 |',
    '| `get_ui_canvas` | 导出当前地图的 UI 画布树 |',
    '| `get_ui_center_by_path` | 查询运行态 UI 控件中心点的 Windows 屏幕坐标 |',
    '| `trigger_ui_touch_event_by_path` | 触发运行态 UI 控件的左键或右键点击事件 |',
    '| `generate_gmp` | 离线重建所有关卡的 gmp；保留 trigger_data |',
].join('\n');

const Y3MAKER_CONFIG = JSON.stringify({
    mcpServers: {
        'y3-helper': {
            type: 'streamableHttp',
            url: MCP_ENDPOINT,
            headers: {},
            timeout: 60,
            autoApprove: true,
            disabled: false,
        },
    },
}, null, 2);

const CLAUDE_CODE_CONFIG = JSON.stringify({
    mcpServers: {
        'y3-helper': {
            type: 'http',
            url: MCP_ENDPOINT,
        },
    },
}, null, 2);

export const MCP_DOC = `# Y3-Helper MCP 接入说明

请按本文档为本机完成 MCP 接入配置，然后重启对应的 AI 工具使其生效。

## 服务信息

- 传输方式：Streamable HTTP
- 地址：${MCP_ENDPOINT}
- 前置条件：用 VS Code 打开已初始化的 Y3 工程，且 Y3 开发助手扩展已激活
- 启动方式：扩展激活后自动启动；也可在命令面板执行 \`y3-helper.startMCPServer\` / \`y3-helper.stopMCPServer\`
- 未配置端口的项目先尝试 8766。被占用时从 8770 起顺序监听，并将首个成功的端口保存到项目设置。已配置端口不会自动改动。
- 仅本机可访问（127.0.0.1），VS Code 关闭后服务停止

## 客户端配置

### VS Code 内置 AI

VS Code 1.102 及以上无需配置：Y3 开发助手已注册 MCP Server Definition Provider，内置 AI（Copilot Chat 等）会自动发现 \`y3-helper\` 服务。

### Y3Maker

项目根目录 \`.y3maker/mcp_settings.json\`：

${FENCE}json
${Y3MAKER_CONFIG}
${FENCE}

如果工程已有该条目，请核对 URL 是否等于上面的实际监听地址。切换端口后，外部客户端的旧 URL 不会自动更新。

### Claude Code

在项目根目录创建 \`.mcp.json\`：

${FENCE}json
${CLAUDE_CODE_CONFIG}
${FENCE}

或执行：

${FENCE}bash
claude mcp add --transport http y3-helper ${MCP_ENDPOINT}
${FENCE}

### Codex

在 \`~/.codex/config.toml\`（或项目级 \`.codex/config.toml\`）中追加：

${FENCE}toml
[mcp_servers.y3-helper]
url = "${MCP_ENDPOINT}"
${FENCE}

或执行：

${FENCE}bash
codex mcp add y3-helper --url ${MCP_ENDPOINT}
${FENCE}

## 可用工具

${TOOL_TABLE}

## 典型工作流

1. \`launch_game\` 启动游戏，再用 \`get_game_status\` 确认客户端已连接
2. 多开测试：\`get_multi_player_roles\` 查询角色，再调用 \`launch_game({ multiMode: true, players: [1, 2] })\`
3. 修改工程内物编/UI/地形/Lua 后，先调用 \`generate_gmp\` 重建所有关卡 gmp
4. \`execute_lua\` 读取或修改游戏运行时状态；用 \`clientSlot\` 或 \`roleId\` 指定窗口
5. 修改工程内 Lua 代码后，\`quick_restart\` 重载游戏代码
6. 出错时用 \`get_logs\`、\`read_problems_lua\` 定位问题
7. 多开会话不指定目标时，\`quick_restart\` / \`stop_game\` 作用于全部已连接窗口；\`stop_game\` 可传 \`forceKillAll: true\` 清理未连接窗口
8. \`stop_game\` 只让游戏逻辑退出，进程通常停在游戏内的退出确认框；要真正结束进程（含未连接窗口、无会话残留）请调用 \`kill_game\`
`;

export const MCP_INSTRUCTIONS_FOR_ENDPOINT = (endpoint: string): string =>
    MCP_INSTRUCTIONS.replaceAll(MCP_ENDPOINT, endpoint);
export const MCP_DOC_FOR_ENDPOINT = (endpoint: string): string =>
    MCP_DOC.replaceAll(MCP_ENDPOINT, endpoint);
