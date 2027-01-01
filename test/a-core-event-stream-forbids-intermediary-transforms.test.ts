import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createService } from "#src/lib/service.js";

test("W1-T6011 criterion 1: a-core-event-stream-forbids-intermediary-transforms.test.ts", async () => {
  const paths = ["/v1/status/stream", "/events"];
  const server = createService({
    tokens: { read: "stream-reader", write: "stream-writer" },
    sse: paths.map((path) => ({
      path,
      scope: "read" as const,
      subscribe: () => () => {},
    })),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    for (const path of paths) {
      const controller = new AbortController();
      try {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          headers: { authorization: "Bearer stream-reader" },
          signal: controller.signal,
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "text/event-stream");
        assert.equal(response.headers.get("cache-control"), "no-cache, no-transform");
        assert.equal(response.headers.get("x-accel-buffering"), "no");
        assert.equal(response.headers.get("connection"), "keep-alive");
      } finally {
        controller.abort();
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
