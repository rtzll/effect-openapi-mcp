import { Effect, Layer, Schema } from "effect";
import { McpServer, Tool, Toolkit } from "effect/ai";
import { HttpApi, structuredResult } from "./api-client.ts";
import { API_FAILURE_SCHEMA } from "./api-errors.ts";
import type { OperationCatalog } from "./openapi.ts";
import type { OperationArguments } from "./schema.ts";
import { makeSseTools } from "./sse-tools.ts";

export const generatedTools = (catalog: OperationCatalog) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const client = yield* HttpApi;
      const names = catalog.operations.map(({ name }) => name);
      const sseOperations = new Set(
        catalog.operations.filter((operation) =>
          Object.values(operation.responses).includes("sse"),
        ),
      );
      const sse =
        sseOperations.size === 0 || client.openResponse === undefined
          ? undefined
          : yield* makeSseTools(client.openResponse, names);
      const tools = catalog.operations.map((operation) =>
        Tool.dynamic(operation.name, {
          description: operation.description,
          parameters: operation.parametersSchema,
          success: Schema.JsonObject,
          failure: API_FAILURE_SCHEMA,
        })
          .annotate(Tool.Strict, true)
          .annotate(Tool.Readonly, operation.annotations.readOnlyHint)
          .annotate(Tool.Destructive, operation.annotations.destructiveHint)
          .annotate(Tool.Idempotent, operation.annotations.idempotentHint)
          .annotate(Tool.OpenWorld, operation.annotations.openWorldHint),
      );
      const toolkit = Toolkit.make(...tools);
      const handlers = Object.fromEntries(
        catalog.operations.map((operation) => [
          operation.name,
          Effect.fn("mcp.tool")(function* (input: OperationArguments) {
            yield* Effect.annotateCurrentSpan("mcp.tool.name", operation.name);
            if (sse !== undefined && sseOperations.has(operation))
              return yield* sse.open(operation, input);
            return structuredResult(yield* client.execute(operation, input));
          }),
        ]),
      );
      const operations = McpServer.toolkit(toolkit).pipe(
        Layer.provide(toolkit.toLayer(handlers)),
      );
      if (sse === undefined) return operations;
      const streamToolkit = Toolkit.make(...sse.tools);
      return Layer.merge(
        operations,
        McpServer.toolkit(streamToolkit).pipe(
          Layer.provide(streamToolkit.toLayer(sse.handlers)),
        ),
      );
    }),
  );
