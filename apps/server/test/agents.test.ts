import { expect, test } from "bun:test";
import { pendingAgent, presentAgent } from "../src/gateway/agents.ts";

const codex = (status: string, auth: string, message?: string) =>
  presentAgent({ instanceId: "codex", driver: "codex", enabled: true, installed: true, status, auth: { status: auth }, message }, undefined, "AWS").message;

test("an agent asks for a sign-in only when T3 says it has none, and otherwise says what is wrong", () => {
  const crash = "Codex app-server provider probe failed: Codex App Server process exited with code 127.";
  expect(codex("error", "unauthenticated", "Codex CLI is not signed in.")).toBe("Add this agent's sign-in in the VM Bridge dashboard.");
  expect(codex("error", "unknown", crash)).toBe(crash);
  expect(codex("error", "unknown")).toBe("The VM reported a problem with this agent.");
  expect(codex("ready", "authenticated")).toBeUndefined();
  expect(presentAgent(pendingAgent("codex"), undefined, "AWS").message).toBe("No VM has checked this agent yet.");
});
