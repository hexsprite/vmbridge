// Keeps docs/T3-COMPATIBILITY.md in step with T3 Code. It lists every RPC method and HTTP route T3's server registers,
// reports the ones the doc has no row for and the rows T3 no longer has, and checks the totals against the rows.
//
//   bun scripts/t3-compat.ts                    against the tag the doc names, cloned from GitHub
//   bun scripts/t3-compat.ts --ref <tag>        against another T3 Code tag
//   bun scripts/t3-compat.ts --source <dir>     against a T3 Code checkout on disk
//   bun scripts/t3-compat.ts --write            also rewrite the totals from the rows
//
// It reads T3's source as text, so a change to how T3 declares its methods or routes fails here loudly rather than
// dropping them from the count.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const statuses = ["Compatible", "Partial", "Unsupported"] as const;
export type Status = (typeof statuses)[number];
export type Surface = "rpc" | "http";

export interface Row {
  key: string;
  status: Status;
  surface: Surface;
}

export const docPath = "docs/T3-COMPATIBILITY.md";
const repository = "https://github.com/pingdotgg/t3code.git";
const totalsStart = "<!-- t3-compat:totals:start -->";
const totalsEnd = "<!-- t3-compat:totals:end -->";

/**
 * Routes T3's server code adds that are not on the environment server clients reach: the CLI's sign-in callback runs
 * on its own loopback listener for the length of one sign-in.
 */
const notOnEnvironmentServer = new Set(["GET /callback"]);

const httpKey = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|\*) [/*]/;

/** The `name: "value"` entries of `export const <name> = { ... }`. */
function methodTable(source: string, name: string) {
  const body = new RegExp(`export const ${name} = \\{([\\s\\S]*?)\\n\\}`).exec(source)?.[1];
  if (!body) throw new Error(`T3's source has no ${name} table.`);
  return new Map([...body.matchAll(/^\s*(\w+):\s*"([^"]+)"/gm)].map((match) => [match[1]!, match[2]!]));
}

/**
 * Every method in T3's `WsRpcGroup`, the group its server answers on `/ws`. Each entry is an `Rpc.make` whose name is
 * a string or a key of `WS_METHODS` or `ORCHESTRATION_V2_WS_METHODS`.
 */
export function rpcMethods(rpcSource: string, orchestrationSource: string): string[] {
  const tables: Record<string, Map<string, string>> = {
    WS_METHODS: methodTable(rpcSource, "WS_METHODS"),
    ORCHESTRATION_V2_WS_METHODS: methodTable(orchestrationSource, "ORCHESTRATION_V2_WS_METHODS"),
  };
  const group = /export const WsRpcGroup = RpcGroup\.make\(([^)]*)\)/.exec(rpcSource)?.[1];
  if (!group) throw new Error("T3's source has no WsRpcGroup.");
  const names = group.split(",").map((name) => name.trim()).filter(Boolean);
  return names.map((name) => {
    const made = new RegExp(`const ${name} = Rpc\\.make\\(\\s*(?:"([^"]+)"|(\\w+)\\.(\\w+))`).exec(rpcSource);
    const method = made?.[1] ?? (made?.[2] && made[3] ? tables[made[2]]?.get(made[3]) : undefined);
    if (!method) throw new Error(`Could not tell which method ${name} is.`);
    return method;
  });
}

/** `const NAME = "..."` and `` const NAME = `...` `` declarations, by name, with every value a name was given. */
function constants(sources: Iterable<string>) {
  const found = new Map<string, Set<string>>();
  for (const source of sources) {
    for (const match of source.matchAll(/\bconst\s+(\w+)\s*=\s*("[^"\n]*"|`[^`\n]*`)/g)) {
      found.set(match[1]!, (found.get(match[1]!) ?? new Set()).add(match[2]!));
    }
  }
  return found;
}

/** A route path written as a string, a template or a constant (`NAME` or `Module.NAME`), as plain text. */
function pathOf(expression: string, known: Map<string, Set<string>>, depth = 0): string {
  if (depth > 8) throw new Error(`Route path ${expression} refers to itself.`);
  if (expression.startsWith('"')) return expression.slice(1, -1);
  if (expression.startsWith("`")) {
    return expression.slice(1, -1).replace(/\$\{([\w.]+)\}/g, (_, name: string) => pathOf(name, known, depth + 1));
  }
  const name = expression.split(".").pop()!;
  const values = [...(known.get(name) ?? [])];
  if (values.length !== 1) throw new Error(`Route path ${expression} has ${values.length ? "several values" : "no value"} in T3's source.`);
  return pathOf(values[0]!, known, depth + 1);
}

/**
 * Every HTTP route T3's server mounts, as `METHOD /path`: the endpoints of its `EnvironmentHttpApi`, the routes its
 * server code adds with `HttpRouter.add` (or a `router.add` inside a layer), and its agents' MCP server.
 *
 * `serverFiles` are T3's server sources, which add routes; `constantFiles` are every source a route path may come
 * from, the server's included.
 */
export function httpRoutes(environmentHttp: string, serverFiles: string[], constantFiles: string[]): string[] {
  const known = constants([environmentHttp, ...constantFiles]);
  const routes = new Set<string>();
  const add = (method: string, path: string) => {
    const route = `${method.toUpperCase()} ${path}`;
    if (!notOnEnvironmentServer.has(route)) routes.add(route);
  };
  for (const match of environmentHttp.matchAll(/HttpApiEndpoint\.(\w+)\(\s*"[^"]*",\s*("[^"]*"|\w+)/g)) {
    add(match[1]!, pathOf(match[2]!, known));
  }
  for (const source of serverFiles) {
    for (const match of source.matchAll(/\b(?:HttpRouter|router)\.add\(\s*"([A-Z*]+)",\s*("[^"]*"|`[^`]*`|[\w.]+)/g)) {
      add(match[1]!, pathOf(match[2]!, known));
    }
    for (const match of source.matchAll(/McpServer\.layerHttp\(\{[^}]*?\bpath:\s*("[^"]*"|[\w.]+)/g)) {
      add("*", pathOf(match[1]!, known));
    }
  }
  return [...routes];
}

/** The doc's rows: each table line whose first cell is a code span and second a status. */
export function parseRows(doc: string): Row[] {
  const rows: Row[] = [];
  for (const match of doc.matchAll(/^\| `([^`]+)` \| ([^|]+?) \|/gm)) {
    const key = match[1]!;
    const status = statuses.find((name) => name === match[2]);
    if (!status) throw new Error(`Row ${key} has status "${match[2]}", not one of ${statuses.join(", ")}.`);
    rows.push({ key, status, surface: httpKey.test(key) ? "http" : "rpc" });
  }
  return rows;
}

const percent = (part: number, whole: number) => `${whole ? Math.round((part / whole) * 100) : 0}%`;

/** The totals block, from the rows alone. */
export function totals(rows: Row[]) {
  const count = (surface: Surface, status?: Status) =>
    rows.filter((row) => row.surface === surface && (!status || row.status === status)).length;
  const line = (label: string, surface: Surface) =>
    `| ${label} | ${statuses.map((status) => count(surface, status)).join(" | ")} | ${count(surface)} |`;
  const score = (label: string, surface: Surface) => {
    const all = count(surface);
    const full = count(surface, "Compatible");
    const some = full + count(surface, "Partial");
    return `- ${label}: ${full} of ${all} compatible (${percent(full, all)}), ${some} of ${all} at least partly (${percent(some, all)}).`;
  };
  return [
    totalsStart,
    "| Surface | Compatible | Partial | Unsupported | Total |",
    "| --- | --- | --- | --- | --- |",
    line("RPC methods", "rpc"),
    line("HTTP and media routes", "http"),
    "",
    score("RPC methods", "rpc"),
    score("HTTP and media routes", "http"),
    totalsEnd,
  ].join("\n");
}

/** The doc with its totals block replaced. */
export function withTotals(doc: string, rows: Row[]) {
  const start = doc.indexOf(totalsStart);
  const end = doc.indexOf(totalsEnd);
  if (start < 0 || end < start) throw new Error(`${docPath} has no totals block.`);
  return doc.slice(0, start) + totals(rows) + doc.slice(end + totalsEnd.length);
}

/** Rows that name the same method or route twice. */
export function duplicates(rows: Row[]) {
  const seen = new Set<string>();
  return rows.flatMap((row) => (seen.has(row.key) ? [row.key] : (seen.add(row.key), [])));
}

/** What T3 registers that the doc has no row for, and rows for what T3 does not register. */
export function drift(rows: Row[], registered: string[]) {
  const documented = new Set(rows.map((row) => row.key));
  const upstream = new Set(registered);
  return {
    missing: registered.filter((key) => !documented.has(key)).sort(),
    gone: rows.map((row) => row.key).filter((key) => !upstream.has(key)).sort(),
  };
}

async function read(path: string) {
  return Bun.file(path).text();
}

async function sources(root: string, pattern: string) {
  const paths = await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: root }));
  return Promise.all(paths.filter((path) => !/\.(?:test|testkit)\.ts$/.test(path)).sort().map((path) => read(join(root, path))));
}

/** The RPC methods and HTTP routes a T3 Code checkout registers. */
export async function registered(root: string) {
  const contracts = join(root, "packages/contracts/src");
  const server = await sources(join(root, "apps/server/src"), "**/*.ts");
  const packages = await sources(join(root, "packages"), "*/src/**/*.ts");
  return {
    rpc: rpcMethods(await read(join(contracts, "rpc.ts")), await read(join(contracts, "orchestrationV2.ts"))),
    http: httpRoutes(await read(join(contracts, "environmentHttp.ts")), server, [...server, ...packages]),
  };
}

async function git(args: string[], cwd?: string) {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "inherit" });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error(`git ${args.join(" ")} failed.`);
  return output.trim();
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const doc = await read(docPath);
  const rows = parseRows(doc);
  const problems: string[] = [];

  const repeated = duplicates(rows);
  if (repeated.length) problems.push(`Rows listed twice: ${repeated.join(", ")}`);

  let root = option("--source");
  let clone: string | undefined;
  if (!root) {
    const pinned = /T3 Code `(v[^`]+)`/.exec(doc)?.[1];
    const pinnedCommit = /commit `([0-9a-f]{7,40})`/.exec(doc)?.[1];
    const ref = option("--ref") ?? pinned;
    if (!ref) throw new Error(`${docPath} names no T3 Code tag; pass --ref or --source.`);
    clone = await mkdtemp(join(tmpdir(), "t3-compat-"));
    console.log(`Cloning T3 Code ${ref}...`);
    await git(["-c", "advice.detachedHead=false", "clone", "--quiet", "--depth", "1", "--branch", ref, repository, clone]);
    const commit = await git(["rev-parse", "HEAD"], clone);
    console.log(`T3 Code ${ref} is commit ${commit}.`);
    if (ref === pinned && pinnedCommit && !commit.startsWith(pinnedCommit)) {
      problems.push(`${docPath} names commit ${pinnedCommit} for ${ref}, but the tag is now ${commit}.`);
    }
    root = clone;
  }

  try {
    const upstream = await registered(root);
    for (const surface of ["rpc", "http"] as const) {
      const label = surface === "rpc" ? "RPC methods" : "HTTP routes";
      const { missing, gone } = drift(
        rows.filter((row) => row.surface === surface),
        upstream[surface],
      );
      console.log(`T3 registers ${upstream[surface].length} ${label}; the doc has ${rows.filter((row) => row.surface === surface).length} rows.`);
      if (missing.length) problems.push(`${label} with no row:\n${missing.map((key) => `  ${key}`).join("\n")}`);
      if (gone.length) problems.push(`Rows for ${label} T3 does not register:\n${gone.map((key) => `  ${key}`).join("\n")}`);
    }
  } finally {
    if (clone) await rm(clone, { recursive: true, force: true });
  }

  const updated = withTotals(doc, rows);
  if (updated !== doc) {
    if (args.includes("--write")) {
      await Bun.write(docPath, updated);
      console.log(`Rewrote the totals in ${docPath}.`);
    } else problems.push(`The totals in ${docPath} do not match its rows. Run with --write.`);
  }

  console.log(`\n${totals(rows).split("\n").slice(1, -1).join("\n")}`);
  if (problems.length) {
    console.error(`\n${problems.join("\n\n")}`);
    process.exit(1);
  }
}

if (import.meta.main) await main();
