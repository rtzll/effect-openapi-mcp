import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { API_FAILURE_SCHEMA } from "./api-errors.ts";
import { structuredResult, type ApiClient } from "./api-client.ts";
import type { OperationDescriptor } from "./openapi.ts";
import type { OperationArguments } from "./schema.ts";
import { SseResponse, type SseEvent } from "./sse.ts";
import {
  availableToolName,
  makeStreamConnections,
} from "./stream-connections.ts";

const StreamInput = Schema.Struct({ streamId: Schema.String });

export const makeSseTools = Effect.fnUntraced(function* (
  openResponse: NonNullable<ApiClient["openResponse"]>,
  operationNames: ReadonlyArray<string>,
) {
  const connections = yield* makeStreamConnections<SseEvent, undefined>("SSE");
  const readName = availableToolName("openapi_sse_read", operationNames);
  const closeName = availableToolName("openapi_sse_close", operationNames);
  const tools = [
    Tool.dynamic(readName, {
      description:
        "Read a batch of events from an open SSE stream. An empty batch can mean no events arrived yet; done indicates the stream ended.",
      parameters: StreamInput,
      success: Schema.JsonObject,
      failure: API_FAILURE_SCHEMA,
    }),
    Tool.dynamic(closeName, {
      description: "Close an SSE stream and release its upstream connection.",
      parameters: StreamInput,
      success: Schema.JsonObject,
      failure: API_FAILURE_SCHEMA,
    }),
  ];

  const open = (operation: OperationDescriptor, input: OperationArguments) =>
    connections.open(
      openResponse(operation, input).pipe(
        Effect.map((response) =>
          response instanceof SseResponse
            ? { stream: response.events, session: undefined }
            : { result: structuredResult(response) },
        ),
      ),
      (streamId) => ({ streamId, readTool: readName, closeTool: closeName }),
    );

  const handlers = {
    [readName]: ({ streamId }: typeof StreamInput.Type) =>
      connections
        .read(streamId)
        .pipe(Effect.map(({ done, messages }) => ({ done, events: messages }))),
    [closeName]: ({ streamId }: typeof StreamInput.Type) =>
      connections.close(streamId),
  };

  return { tools, handlers, open };
});
