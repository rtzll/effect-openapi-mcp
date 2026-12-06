import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Schema } from "effect";

it("upgrades declared operations, preserves message types, and rejects redirects", async () => {
  const sockets = new WebSocketServer({ noServer: true });
  let attached: WebSocket | undefined;
  const seen: Array<{
    url: string | undefined;
    auth: string | undefined;
    ticket: unknown;
  }> = [];
  const spec = {
    openapi: "3.1.0",
    paths: {
      "/echo/{room}": {
        get: {
          operationId: "echo",
          "x-websocket": true,
          parameters: [
            {
              name: "room",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
            { name: "cursor", in: "query", schema: { type: "string" } },
          ],
          responses: { "101": { description: "Upgraded" } },
        },
      },
      "/redirect": {
        get: {
          operationId: "redirect",
          "x-websocket": true,
          responses: { "302": { description: "Moved" } },
        },
      },
    },
  };
  const server = createServer((request, response) => {
    if (request.url === "/openapi.json") {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(spec));
    } else {
      response.writeHead(404).end();
    }
  });
  server.on("upgrade", (request, socket, head) => {
    seen.push({
      url: request.url,
      auth: request.headers.authorization,
      ticket: request.headers["x-ticket"],
    });
    if (request.url === "/redirect") {
      socket.end(
        "HTTP/1.1 302 Found\r\nLocation: /echo/redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      );
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      attached = ws;
      ws.on("message", (data, binary) => ws.send(data, { binary }));
    });
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Missing test address.");
    const base = `http://127.0.0.1:${address.port}`;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("./cli.ts", import.meta.url))],
      env: {
        MCP_TRANSPORT: "stdio",
        MCP_OPENAPI_SPEC: `${base}/openapi.json`,
        MCP_API_BASE_URL: base,
        MCP_BASIC_AUTH: "fixtures:secret",
        MCP_TOOL_HEADERS: '["x-ticket"]',
      },
      stderr: "pipe",
    });
    const client = new Client(
      { name: "websocket-test", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map(({ name }) => name).sort()).toEqual([
        "echo",
        "openapi_ws_close",
        "openapi_ws_read",
        "openapi_ws_send",
        "redirect",
      ]);
      const redirected = await client.callTool({
        name: "redirect",
        arguments: {},
      });
      expect(redirected.isError).toBe(true);
      expect(redirected.content).toEqual([
        {
          type: "text",
          text: "The API rejected the WebSocket upgrade (HTTP 302).",
        },
      ]);
      expect(seen.map(({ url }) => url)).toEqual(["/redirect"]);

      const result = await client.callTool({
        name: "echo",
        arguments: {
          path: { room: "test room" },
          query: { cursor: "+1" },
          headers: { "x-ticket": "test-ticket" },
        },
      });
      const handle = Schema.decodeUnknownSync(
        Schema.Struct({
          socketId: Schema.String,
          readTool: Schema.String,
          sendTool: Schema.String,
          closeTool: Schema.String,
        }),
      )(result.structuredContent);
      expect(seen.at(-1)).toEqual({
        url: "/echo/test%20room?cursor=%2B1",
        auth: "Basic " + Buffer.from("fixtures:secret").toString("base64"),
        ticket: "test-ticket",
      });
      const send = (
        message:
          | { type: "text"; text: string }
          | { type: "binary"; dataBase64: string },
      ) =>
        client.callTool({
          name: handle.sendTool,
          arguments: { socketId: handle.socketId, message },
        });
      const read = () =>
        client.callTool({
          name: handle.readTool,
          arguments: { socketId: handle.socketId },
        });
      const invalid = await send({ type: "binary", dataBase64: "Zh==" });
      expect(invalid.isError).toBe(true);
      for (const message of [
        { type: "text", text: "café 😀" },
        { type: "binary", dataBase64: "AP+A" },
      ] as const) {
        expect((await send(message)).structuredContent).toEqual({ sent: true });
        expect((await read()).structuredContent).toEqual({
          done: false,
          messages: [message],
        });
      }
      if (attached === undefined) throw new Error("Missing upgraded socket.");
      const closed = once(attached, "close");
      const closing = await client.callTool({
        name: handle.closeTool,
        arguments: { socketId: handle.socketId },
      });
      expect(closing.structuredContent).toEqual({ closed: true });
      expect((await closed)[0]).toBe(1000);
      expect((await read()).isError).toBe(true);
    } finally {
      await client.close();
    }
  } finally {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.close();
    server.closeAllConnections();
  }
}, 15_000);
