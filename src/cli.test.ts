import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Deferred, Effect, Schema, Stream } from "effect";
import { McpSchema } from "effect/ai";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect, it } from "@effect/vitest";
import { API_RESPONSES } from "./test-fixtures.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const projectRoot = fileURLToPath(new URL("../", import.meta.url));

describe("Standalone stdio CLI", () => {
  it.live.each([
    {
      version: "2026-07-28",
      spec: "./examples/inventory.openapi.json",
      count: 6,
      tool: "get_item",
    },
    {
      version: "2025-11-25",
      spec: "./examples/inventory.openapi.json",
      count: 6,
      tool: "get_item",
    },
    {
      version: "2026-07-28",
      spec: "./fixtures/oai-query-3.2.yaml",
      count: 1,
      tool: "searchFlights",
    },
    {
      version: "2025-11-25",
      spec: "./fixtures/oai-query-3.2.yaml",
      count: 1,
      tool: "searchFlights",
    },
  ] as const)(
    "supports $version with $spec without stdout logging",
    ({ version, spec, count, tool }) =>
      Effect.gen(function* () {
        const transport = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new StdioClientTransport({
                command: process.execPath,
                args: [cli],
                cwd: projectRoot,
                env: {
                  MCP_TRANSPORT: "stdio",
                  MCP_OPENAPI_SPEC: spec,
                  MCP_API_BASE_URL: "https://api.example.com",
                  MCP_CREDENTIALS: '{"Key":"private-cli-test-key"}',
                },
                stderr: "pipe",
              }),
          ),
          (resource) =>
            Effect.tryPromise(() => resource.close()).pipe(Effect.orDie),
        );
        let logs = "";
        transport.stderr?.on("data", (chunk: Buffer) => {
          logs += chunk.toString();
        });
        const client = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new Client(
                { name: "stdio-interop-test", version: "1.0.0" },
                {
                  versionNegotiation: {
                    mode:
                      version === "2025-11-25" ? "legacy" : { pin: version },
                  },
                },
              ),
          ),
          (resource) =>
            Effect.tryPromise(() => resource.close()).pipe(Effect.orDie),
        );
        yield* Effect.tryPromise(() => client.connect(transport));
        const tools = yield* Effect.tryPromise(() => client.listTools());
        expect(tools.tools).toHaveLength(count);
        expect(JSON.stringify(tools)).not.toContain("private-cli-test-key");
        expect(logs).toContain(`MCP tools: ${count}`);
        expect(logs).not.toContain("private-cli-test-key");
        const result = yield* Effect.tryPromise(() =>
          client.callTool({ name: tool, arguments: {} }),
        );
        expect(result).toHaveProperty("isError", true);
        expect(result._meta?.[McpSchema.TOOL_ERROR_META_KEY]).toEqual({
          kind: "invalidInput",
        });
      }),
  );

  it("honors configured auth and query defaults when loading a remote spec", async () => {
    const basicCredential = "opencode:páss:word";
    const basicHeader = `Basic ${Buffer.from(basicCredential).toString("base64")}`;
    const seen: Array<[string | undefined, string | undefined]> = [];
    const spec = {
      openapi: "3.1.0",
      components: {
        securitySchemes: { Token: { type: "http", scheme: "bearer" } },
      },
      security: [{ Token: [] }],
      paths: {
        "/api/info": {
          get: {
            operationId: "info",
            security: [],
            parameters: [
              {
                name: "scope",
                in: "query",
                schema: {
                  type: "object",
                  additionalProperties: false,
                  properties: { directory: { type: ["string", "null"] } },
                },
              },
            ],
            responses: API_RESPONSES,
          },
        },
        "/api/token": {
          get: {
            operationId: "token",
            parameters: [
              {
                name: "scope",
                in: "query",
                style: "form",
                explode: true,
                schema: {
                  type: "object",
                  additionalProperties: false,
                  properties: { directory: { type: "string" } },
                },
              },
            ],
            responses: API_RESPONSES,
          },
        },
      },
    };
    const upstream = createServer((request, response) => {
      seen.push([request.url, request.headers.authorization]);
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify(request.url === "/openapi.json" ? spec : { ok: true }),
      );
    });
    upstream.listen(0, "127.0.0.1");
    try {
      await once(upstream, "listening");
      const address = upstream.address();
      if (address === null || typeof address === "string") {
        throw new Error("Missing upstream test address.");
      }
      const base = `http://127.0.0.1:${address.port}`;
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [cli],
        env: {
          MCP_TRANSPORT: "stdio",
          MCP_OPENAPI_SPEC: `${base}/openapi.json`,
          MCP_API_BASE_URL: base,
          MCP_BASIC_AUTH: basicCredential,
          MCP_CREDENTIALS: '{"Token":"private-test-token"}',
          MCP_QUERY_DEFAULTS: '{"scope":{"style":"deepObject","explode":true}}',
        },
      });
      const client = new Client(
        { name: "basic-auth-test", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      try {
        await client.connect(transport);
        const tools = await client.listTools();
        expect(JSON.stringify(tools)).not.toContain(basicHeader);
        for (const name of ["info", "token"]) {
          const result = await client.callTool({
            name,
            arguments: { query: { scope: { directory: "/tmp/some dir" } } },
          });
          expect(result.structuredContent).toEqual({ ok: true });
        }
        const specRequests = seen.filter(([path]) => path === "/openapi.json");
        expect(specRequests.length).toBeGreaterThan(0);
        expect(
          specRequests.every(
            ([, authorization]) => authorization === undefined,
          ),
        ).toBe(true);
        expect(seen.filter(([path]) => path !== "/openapi.json")).toEqual([
          ["/api/info?scope%5Bdirectory%5D=%2Ftmp%2Fsome%20dir", basicHeader],
          [
            "/api/token?directory=%2Ftmp%2Fsome%20dir",
            "Bearer private-test-token",
          ],
        ]);
      } finally {
        await client.close();
      }
    } finally {
      upstream.close();
      upstream.closeAllConnections();
    }
  });

  it("reads SSE events across MCP calls and releases upstream connections", async () => {
    let active: ServerResponse | undefined;
    const upstream = createServer((request, response) => {
      if (request.url === "/openapi.json") {
        response.end(
          JSON.stringify({
            openapi: "3.1.0",
            paths: {
              "/events": {
                get: {
                  operationId: "subscribe",
                  responses: {
                    "200": { content: { "text/event-stream": {} } },
                  },
                },
              },
            },
          }),
        );
        return;
      }
      if (
        request.url !== "/events" ||
        request.headers.accept !== "text/event-stream"
      ) {
        response.writeHead(400).end();
        return;
      }
      active = response;
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
      });
      response.write("id: 1\nevent: update\ndata: first\n\n");
    });
    upstream.listen(0, "127.0.0.1");
    try {
      await once(upstream, "listening");
      const address = upstream.address();
      if (address === null || typeof address === "string")
        throw new Error("Missing test address.");
      const base = `http://127.0.0.1:${address.port}`;
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [cli],
        env: {
          MCP_TRANSPORT: "stdio",
          MCP_OPENAPI_SPEC: `${base}/openapi.json`,
          MCP_API_BASE_URL: base,
        },
        stderr: "pipe",
      });
      const client = new Client(
        { name: "sse-test", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      const parseHandle = Schema.decodeUnknownSync(
        Schema.Struct({
          streamId: Schema.String,
          readTool: Schema.String,
          closeTool: Schema.String,
        }),
      );
      try {
        await client.connect(transport);
        const open = async () =>
          parseHandle(
            (await client.callTool({ name: "subscribe", arguments: {} }))
              .structuredContent,
          );
        const first = await open();
        const source = active;
        if (source === undefined)
          throw new Error("Expected an open upstream response.");
        const read = () =>
          client.callTool({
            name: first.readTool,
            arguments: { streamId: first.streamId },
          });
        expect((await read()).structuredContent).toEqual({
          done: false,
          events: [{ id: "1", event: "update", data: "first" }],
        });
        source.write("data: second\n\n");
        expect((await read()).structuredContent).toEqual({
          done: false,
          events: [{ id: "1", event: "message", data: "second" }],
        });
        const closed = once(source, "close");
        const stopped = await client.callTool({
          name: first.closeTool,
          arguments: { streamId: first.streamId },
        });
        expect(stopped.structuredContent).toEqual({ closed: true });
        await closed;
        expect((await read()).isError).toBe(true);

        await open();
        if (active === source || active === undefined)
          throw new Error("Expected a second upstream response.");
        const exited = once(active, "close");
        await client.close();
        await exited;
      } finally {
        await client.close();
      }
    } finally {
      upstream.close();
      upstream.closeAllConnections();
    }
  }, 15_000);

  it.live(
    "aborts an active upstream request and exits when stdin closes",
    () =>
      Effect.gen(function* () {
        const initialized = yield* Deferred.make<void>();
        const dispatched = yield* Deferred.make<void>();
        const disconnected = yield* Deferred.make<void>();
        const upstream = yield* Effect.acquireRelease(
          Effect.sync(() =>
            createServer((_request, response) => {
              response.once("close", () => {
                Deferred.doneUnsafe(disconnected, Effect.void);
              });
              Deferred.doneUnsafe(dispatched, Effect.void);
            }),
          ),
          (server) =>
            Effect.callback<void>((resume) => {
              server.close(() => resume(Effect.void));
              server.closeAllConnections();
            }),
        );
        const address = yield* Effect.tryPromise(async (signal) => {
          upstream.listen(0, "127.0.0.1");
          await once(upstream, "listening", { signal });
          const address = upstream.address();
          if (address === null || typeof address === "string") {
            throw new Error("Missing upstream test address.");
          }
          return address;
        });
        const stdin = Stream.make({
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "stdin-close-test", version: "1.0.0" },
          },
        }).pipe(
          Stream.concat(
            Stream.make(
              { method: "notifications/initialized" },
              {
                id: 2,
                method: "tools/call",
                params: {
                  name: "get_item",
                  arguments: { path: { id: "it_1" } },
                },
              },
            ).pipe(Stream.onStart(Deferred.await(initialized))),
          ),
          // Ending this stream closes the pipe after the upstream call starts.
          Stream.concat(
            Stream.drain(Stream.fromEffect(Deferred.await(dispatched))),
          ),
          Stream.map(
            (message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
          ),
          Stream.encodeText,
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [cli], {
            cwd: projectRoot,
            extendEnv: false,
            env: {
              MCP_TRANSPORT: "stdio",
              MCP_OPENAPI_SPEC: "./examples/inventory.openapi.json",
              MCP_API_BASE_URL: `http://127.0.0.1:${address.port}/`,
              MCP_CREDENTIALS: '{"Key":"test-key"}',
              MCP_TIMEOUT_MS: "60000",
            },
            stdin,
          }),
        );
        const decodeResponse = Schema.decodeEffect(
          Schema.fromJsonString(McpSchema.JsonRpcResponse),
        );
        const responses = child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.mapEffect((line) => decodeResponse(line)),
          Stream.tap(() => Deferred.succeed(initialized, undefined)),
          Stream.runCollect,
        );
        const [messages, exitCode] = yield* Effect.all(
          [responses, child.exitCode, Deferred.await(disconnected)],
          { concurrency: "unbounded" },
        );
        expect(exitCode).toBe(0);
        expect(messages.map((message) => message.id)).toEqual([1]);
        expect(messages[0]).toMatchObject({
          result: { protocolVersion: "2025-11-25" },
        });
      }).pipe(Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
    15_000,
  );
});
