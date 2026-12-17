import { expect, test } from "bun:test";
import { docPath, drift, duplicates, httpRoutes, parseRows, rpcMethods, withTotals } from "./t3-compat.ts";

test("lists WsRpcGroup methods named directly or through either method table", () => {
  const rpc = `
export const WS_METHODS = {
  serverGetConfig: "server.getConfig",
} as const;
const WsProbeRpc = Rpc.make("server.probe", {});
const WsGetConfigRpc = Rpc.make(WS_METHODS.serverGetConfig, {});
const WsShellRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  {},
);
export const WsRpcGroup = RpcGroup.make(
  WsProbeRpc,
  WsGetConfigRpc,
  WsShellRpc,
);`;
  const orchestration = `
export const ORCHESTRATION_V2_WS_METHODS = {
  subscribeShell: "orchestration.subscribeShell",
} as const;`;
  expect(rpcMethods(rpc, orchestration)).toEqual(["server.probe", "server.getConfig", "orchestration.subscribeShell"]);
  expect(() => rpcMethods(rpc.replace("WsShellRpc,\n)", "WsShellRpc,\n  WsMissingRpc,\n)"), orchestration)).toThrow("WsMissingRpc");
});

test("resolves route paths from strings, constants and templates, and leaves out the CLI callback", () => {
  const api = `
const SHELL_PATH = "/api/orchestration/shell";
HttpApiEndpoint.get("shell", SHELL_PATH);
HttpApiEndpoint.post("token", "/oauth/token");`;
  const server = `
import * as Paths from "./paths";
HttpRouter.add("GET", \`\${ASSETS}/*\`, handler);
router.add("POST", Paths.UPLOAD, handler);
HttpRouter.add("GET", "/callback", handler);
McpServer.layerHttp({ name: "t3", path: MCP_HTTP_PATH });`;
  const constants = `
export const ASSETS = "/api/assets";
export const UPLOAD = "/api/attachments/upload/*";
export const MCP_HTTP_PATH = "/mcp";`;
  expect(httpRoutes(api, [server], [server, constants]).sort()).toEqual([
    "* /mcp",
    "GET /api/assets/*",
    "GET /api/orchestration/shell",
    "POST /api/attachments/upload/*",
    "POST /oauth/token",
  ]);
  // A path constant declared twice with different values must not be guessed.
  expect(() => httpRoutes(api, [server], [server, constants, 'const UPLOAD = "/elsewhere";'])).toThrow("several values");
});

test("reads rows, tells routes from methods and rejects unknown statuses", () => {
  const rows = parseRows(`
| Method | Status | Notes |
| --- | --- | --- |
| \`orchestration.launchThread\` | Partial | Placement. |
| \`GET *\` | Unsupported | |
| \`* /mcp\` | Unsupported | |
| \`GET /ws\` | Compatible | |`);
  expect(rows.map((row) => [row.key, row.surface, row.status])).toEqual([
    ["orchestration.launchThread", "rpc", "Partial"],
    ["GET *", "http", "Unsupported"],
    ["* /mcp", "http", "Unsupported"],
    ["GET /ws", "http", "Compatible"],
  ]);
  expect(() => parseRows("| `server.probe` | Supported | |")).toThrow('status "Supported"');
});

test("reports what upstream added, what it dropped, and repeated rows", () => {
  const rows = parseRows("| `a.one` | Compatible | |\n| `a.two` | Partial | |\n| `a.two` | Partial | |");
  expect(drift(rows, ["a.one", "a.three"])).toEqual({ missing: ["a.three"], gone: ["a.two", "a.two"] });
  expect(duplicates(rows)).toEqual(["a.two"]);
});

test("the committed doc has one row per key and totals that match its rows", async () => {
  const doc = await Bun.file(new URL(`../${docPath}`, import.meta.url)).text();
  const rows = parseRows(doc);
  expect(duplicates(rows)).toEqual([]);
  expect(rows.some((row) => row.surface === "rpc")).toBe(true);
  expect(rows.some((row) => row.surface === "http")).toBe(true);
  expect(withTotals(doc, rows)).toBe(doc);
});
