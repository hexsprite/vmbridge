import { afterEach, expect, jest, test } from "bun:test";
import { jsonLines } from "../src/gateway/json-lines.ts";

afterEach(() => void jest.useRealTimers());
const request = () => new Request("http://bridge.test/");

test("keeps a quiet answer open with empty lines, and ends with the error", async () => {
  jest.useFakeTimers();
  const over = Promise.withResolvers<void>();
  const response = jsonLines<{ step: string }>(request(), async (send) => {
    send({ step: "one" });
    await over.promise;
    throw new Error("It broke.");
  });
  jest.advanceTimersByTime(12_000);
  over.resolve();
  expect(await response.text()).toBe('{"step":"one"}\n\n\n{"error":"It broke."}\n');
});

test("stops when whoever asked does not keep up, and tells them", async () => {
  let stopped = false;
  const response = jsonLines<{ stdout: string }>(request(), async (send, gone) => {
    const text = "x".repeat(1024 * 1024);
    for (let sent = 0; sent < 100 && !gone.aborted; sent++) send({ stdout: text });
    stopped = gone.aborted;
  });
  await Bun.sleep(0);
  expect(stopped).toBe(true);
  const lines = (await response.text()).trimEnd().split("\n");
  expect(lines.length).toBeLessThan(40);
  expect(JSON.parse(lines.at(-1)!)).toEqual({ error: "The output came faster than it could be sent, so VM Bridge stopped. Write it to a file on the VM instead." });
});
