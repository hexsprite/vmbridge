import page from "@vmbridge/web/index.html";
import { withSecurityHeaders } from "../security-headers.ts";
import { GzippedFiles } from "./compress.ts";

const pages = { "/dashboard": page, "/dashboard/onboarding": page };

/**
 * Bun.serve cannot add headers to an HTML import's routes, so the dashboard is bundled and served by a server only
 * this process talks to, and every listener passes its responses on with the security headers. Its bundled files
 * (script, styles, icons) are then there on every listener from the start, the tunnel's included.
 *
 * In development each listener serves the page itself, without the headers: Bun's hot reloading needs its own socket
 * and an inline script, which would not get through.
 */
export async function openDashboard(development: boolean) {
  if (development) return { routes: pages, fetch: null, stop: async () => {} };
  const files = Bun.serve({ hostname: "127.0.0.1", port: 0, development: false, routes: pages, fetch: () => new Response("Not found", { status: 404 }) });
  // Bun adds the bundled files' routes only once the page was served.
  await fetch(new URL("/dashboard", files.url)).then((response) => response.arrayBuffer(), () => {});
  const gzipped = new GzippedFiles();
  return {
    routes: {},
    fetch: async (request: Request) => {
      const { pathname, search } = new URL(request.url);
      // Only the path and query go onto the files server's address. Resolving the path against it instead would let
      // a request for `//host/x` name another host, and this server would fetch it for anyone.
      const target = new URL(files.url);
      target.pathname = pathname;
      target.search = search;
      const etag = request.headers.get("if-none-match");
      const response = await fetch(target, {
        method: request.method,
        headers: etag ? { "if-none-match": etag } : {},
        redirect: "manual",
      });
      return withSecurityHeaders(await gzipped.answer(request, response));
    },
    stop: () => files.stop(true),
  };
}
