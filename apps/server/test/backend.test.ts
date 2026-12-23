import { expect, test } from "bun:test";
import { Backend, previewAnswers } from "../src/vm/backend.ts";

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

test("a VM too far away to answer within a second still counts as up, once its address works", async () => {
  const seen: (string | null)[] = [];
  using vm = Bun.serve({
    port: 0,
    fetch: async (request) => {
      seen.push(request.headers.get("x-preview"));
      // The provider's own page, until the new address reaches the VM.
      if (seen.length <= 2) return new Response("no such machine", { status: 404 });
      await Bun.sleep(1_300);
      return Response.json({ orchestrationProtocolVersion: 2 });
    },
  });
  await previewAnswers({ url: vm.url.origin, headers: { "x-preview": "token" } });
  expect(seen).toEqual(["token", "token", "token"]);
});

test("an address that never reaches T3 is given up, saying what it answers", async () => {
  using vm = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 502 }) });
  await expect(previewAnswers({ url: vm.url.origin }, 0)).rejects.toThrow("T3 runs on the VM, but the VM's address answers 502.");
});
