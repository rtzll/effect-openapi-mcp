import { Effect, Layer, Schema } from "effect";
import { McpServer, Tool, Toolkit } from "effect/ai";
import { API_FAILURE_SCHEMA } from "./api-errors.ts";
import type { ApiClient } from "./api-client.ts";
import type { OperationDescriptor } from "./openapi.ts";
import type { OperationArguments } from "./schema.ts";
import {
  availableToolName,
  makeStreamConnections,
} from "./stream-connections.ts";
import type { WebSocketMessage } from "./websocket.ts";

const SocketInput = Schema.Struct({ socketId: Schema.String });
const SendInput = Schema.Struct({
  ...SocketInput.fields,
  message: Schema.Union([
    Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("binary"),
      dataBase64: Schema.String,
    }),
  ]),
});

export const makeWebSocketTools = Effect.fnUntraced(function* (
  openWebSocket: NonNullable<ApiClient["openWebSocket"]>,
  operationNames: ReadonlyArray<string>,
) {
  type Channel = Effect.Success<ReturnType<typeof openWebSocket>>;
  const connections = yield* makeStreamConnections<
    WebSocketMessage,
    Channel["send"]
  >("WebSocket");
  const readName = availableToolName("openapi_ws_read", operationNames);
  const sendName = availableToolName("openapi_ws_send", operationNames);
  const closeName = availableToolName("openapi_ws_close", operationNames);
  const tools = Toolkit.make(
    Tool.dynamic(readName, {
      description:
        "Read a batch of text or binary messages from an open WebSocket. Done indicates the connection ended.",
      parameters: SocketInput,
      success: Schema.JsonObject,
      failure: API_FAILURE_SCHEMA,
    }),
    Tool.dynamic(closeName, {
      description: "Close a WebSocket and release its upstream connection.",
      parameters: SocketInput,
      success: Schema.JsonObject,
      failure: API_FAILURE_SCHEMA,
    }),
  );
  const writes = Toolkit.make(
    Tool.dynamic(sendName, {
      description:
        "Send one text or base64-encoded binary message on an open WebSocket.",
      parameters: SendInput,
      success: Schema.JsonObject,
      failure: API_FAILURE_SCHEMA,
    }),
  );
  const layer = Layer.merge(
    McpServer.toolkit(tools).pipe(
      Layer.provide(
        tools.toLayer({
          [readName]: ({ socketId }: typeof SocketInput.Type) =>
            connections.read(socketId),
          [closeName]: ({ socketId }: typeof SocketInput.Type) =>
            connections.close(socketId),
        }),
      ),
    ),
    McpServer.toolkit(writes).pipe(
      Layer.provide(
        writes.toLayer({
          [sendName]: ({ socketId, message }: typeof SendInput.Type) =>
            connections.session(socketId).pipe(
              Effect.flatMap((send) => send(message)),
              Effect.as({ sent: true }),
            ),
        }),
      ),
    ),
  );
  const open = (operation: OperationDescriptor, input: OperationArguments) =>
    connections.open(
      openWebSocket(operation, input).pipe(
        Effect.map(({ messages, send }) => ({
          stream: messages,
          session: send,
        })),
      ),
      (socketId) => ({
        socketId,
        readTool: readName,
        sendTool: sendName,
        closeTool: closeName,
      }),
    );
  return { layer, open };
});
