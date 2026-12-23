import { expect, test } from "bun:test";
import { openSocket } from "../src/bun/socket.ts";
import { Backend } from "../src/vm/backend.ts";

test("the preview URL's own query parameters win over the client's", async () => {
  const seen: URL[] = [];
  // Stands in for the VM's T3 server behind its preview URL.
  using vm = Bun.serve({
    port: 0,
    fetch: (request) => {
      seen.push(new URL(request.url));
      return Response.json({});
    },
  });
  const backend = new Backend("vm1", { url: `${vm.url.origin}/?preview_token=PROVIDER` }, "t3-token", async () => {
    throw new Error("no sockets in this test");
  });

  await backend.http("/api/orchestration/threads/t1?preview_token=CLIENT&preview_token=AGAIN&view=full");
  expect(seen[0]!.searchParams.getAll("preview_token")).toEqual(["PROVIDER"]);
  expect(seen[0]!.searchParams.get("view")).toBe("full");
});

test("a terminal's own socket opens where the provider keeps the authorization header for itself", async () => {
  const cookies: (string | null)[] = [];
  using vm = Bun.serve({
    port: 0,
    fetch: (request, server) => {
      if (server.upgrade(request)) return;
      cookies.push(request.headers.get("cookie"));
      return Response.json({ ticket: "ticket" });
    },
    websocket: { message() {} },
  });
  const backend = new Backend("vm1", { url: vm.url.origin, headers: { authorization: "Bearer provider" } }, "t3-token", openSocket, "env1");
  await backend.connect();
  expect((await backend.connectViewer()).open).toBe(true);
  expect(cookies).toEqual([expect.stringMatching(/^t3_session_.+=t3-token$/), cookies[0]!]);
  await backend.close();
});
