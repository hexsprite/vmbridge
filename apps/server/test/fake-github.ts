import { createVerify, generateKeyPairSync } from "node:crypto";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  // As GitHub hands them out.
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

interface Account {
  login: string;
  id: number;
  type: "User" | "Organization";
}

/**
 * GitHub's REST API as far as GitHub Apps use it, answering as its docs say: an app signs in with a JWT only its key can
 * sign, a token covers at most what the app was installed on, and asking for one more repository refuses it all.
 */
export function fakeGitHub(options: { accounts?: Account[]; now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const accounts = options.accounts ?? [{ login: "octocat", id: 1, type: "User" }];
  const state = {
    /** No request gets an answer. */
    down: false,
    /** Codes GitHub sent back to the browser, with the account the app was made on. */
    codes: new Map<string, string>(),
    apps: new Map<string, { id: number; slug: string; owner: Account; installation: number | null; repositories: Set<string>; suspended: boolean }>(),
    tokens: new Map<string, { repositories: string[]; permissions: unknown; expiresAt: number; revoked: boolean }>(),
    /** Every request, such as "POST /app/installations/7/access_tokens". */
    requests: [] as string[],
  };
  let made = 0;

  /** The app a request's JWT is for, or null when GitHub would refuse it. */
  function signedBy(jwt: string) {
    const [header = "", payload = "", signature = ""] = jwt.split(".");
    if (!createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, signature, "base64url")) return null;
    const { iss, iat, exp } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string; iat: number; exp: number };
    const seconds = now() / 1000;
    if (JSON.parse(Buffer.from(header, "base64url").toString()).alg !== "RS256" || iat > seconds || exp <= seconds || exp > seconds + 600) return null;
    return state.apps.get(iss) ?? null;
  }

  async function answer(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const { method } = request;
    state.requests.push(`${method} ${pathname}`);
    if (!request.headers.get("user-agent")) return new Response(null, { status: 403 });
    const bearer = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
    const notFound = () => Response.json({ message: "Not Found" }, { status: 404 });

    const code = /^\/app-manifests\/([^/]+)\/conversions$/.exec(pathname)?.[1];
    if (code && method === "POST") {
      const owner = accounts.find(({ login }) => login === state.codes.get(code));
      if (!owner) return notFound();
      state.codes.delete(code);
      const id = 100 + ++made;
      const slug = `vm-bridge-${id}`;
      state.apps.set(`client-${id}`, { id, slug, owner, installation: null, repositories: new Set(), suspended: false });
      return Response.json(
        { id, slug, name: `VM Bridge ${id}`, client_id: `client-${id}`, client_secret: "client-secret", webhook_secret: null, pem: privateKey, html_url: `https://github.com/apps/${slug}`, owner: { ...owner, avatar_url: "https://avatars.githubusercontent.com/u/583231" } },
        { status: 201 },
      );
    }
    const user = /^\/users\/(.+)$/.exec(pathname)?.[1];
    if (user) {
      const login = decodeURIComponent(user);
      const account = accounts.find((entry) => entry.login === login) ?? [...state.apps.values()].filter(({ slug }) => `${slug}[bot]` === login).map(() => ({ login, id: 900, type: "Bot" }))[0];
      return account ? Response.json({ id: account.id, login, name: account.type === "User" ? "Mona Octocat" : null }) : notFound();
    }
    if (pathname === "/installation/token" && method === "DELETE") {
      const token = state.tokens.get(bearer);
      if (!token || token.revoked) return new Response(null, { status: 401 });
      token.revoked = true;
      return new Response(null, { status: 204 });
    }
    if (pathname === "/installation/repositories") {
      const token = state.tokens.get(bearer);
      return token ? Response.json({ total_count: token.repositories.length, repositories: token.repositories.map((full_name) => ({ full_name })) }) : new Response(null, { status: 401 });
    }

    const app = signedBy(bearer);
    if (!app) return Response.json({ message: "A JSON web token could not be decoded" }, { status: 401 });
    if (pathname === "/app/installations") {
      return Response.json(app.installation === null ? [] : [{ id: app.installation, suspended_at: app.suspended ? "2026-12-01T00:00:00Z" : null }]);
    }
    const repository = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(pathname)?.[1];
    if (repository) return app.installation !== null && app.repositories.has(repository.toLowerCase()) ? Response.json({ id: app.installation }) : notFound();
    if (method === "POST" && pathname === `/app/installations/${app.installation}/access_tokens`) {
      if (app.suspended) return new Response(null, { status: 403 });
      const { repositories, permissions } = (await request.json()) as { repositories?: string[]; permissions?: unknown };
      const asked = repositories?.map((name) => `${app.owner.login}/${name}`.toLowerCase()) ?? [...app.repositories];
      if (asked.some((name) => !app.repositories.has(name))) return Response.json({ message: "There is at least one repository that does not exist or is not accessible" }, { status: 422 });
      const token = `ghs_${app.id}_${state.tokens.size + 1}`;
      const expiresAt = Math.floor(now() / 1000) * 1000 + 60 * 60_000;
      state.tokens.set(token, { repositories: asked, permissions, expiresAt, revoked: false });
      return Response.json({ token, expires_at: new Date(expiresAt).toISOString() }, { status: 201 });
    }
    return notFound();
  }

  return {
    state,
    accounts,
    /** Takes the place of `fetch`, passing on what is not for GitHub's API. */
    fetch(next: typeof fetch): typeof fetch {
      const faked = async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        if (new URL(request.url).hostname !== "api.github.com") return next(input, init);
        if (state.down) throw new TypeError("offline");
        return answer(request);
      };
      return Object.assign(faked, { preconnect: next.preconnect });
    },
    /** What the person does on GitHub's form: answers the code GitHub sends back with. */
    create(login = accounts[0]!.login) {
      const code = `code${++made}`;
      state.codes.set(code, login);
      return code;
    },
    /** What the person does on the app's install page. */
    install(login: string, ...repositories: string[]) {
      const app = [...state.apps.values()].findLast(({ owner }) => owner.login === login)!;
      app.installation ??= app.id * 10;
      app.repositories = new Set(repositories.map((name) => name.toLowerCase()));
      return app;
    },
    /** The repositories a token covers now, or null when it no longer works. */
    covers(token: string) {
      const held = state.tokens.get(token);
      return held && !held.revoked && held.expiresAt > now() ? held.repositories : null;
    },
  };
}
