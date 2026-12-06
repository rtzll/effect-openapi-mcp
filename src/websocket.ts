import { WebSocket } from "@effect/platform-node/NodeWS";
import { Cause, Effect, Stream } from "effect";
import { Socket } from "effect/socket";
import {
  ApiRejected,
  InvalidArguments,
  InvalidResponse,
  NetworkFailure,
  TimedOut,
  type ApiFailure,
} from "./api-errors.ts";
import { decodeBase64Bytes } from "./bounded-bytes.ts";

export type WebSocketMessage =
  | Readonly<{ type: "text"; text: string }>
  | Readonly<{ type: "binary"; dataBase64: string }>;

const release = (socket: WebSocket) =>
  Effect.callback<void>((resume) => {
    if (socket.readyState === WebSocket.CLOSED) return resume(Effect.void);
    const closed = () => resume(Effect.void);
    socket.once("close", closed);
    if (socket.readyState === WebSocket.OPEN) socket.close(1000);
    if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
    return Effect.sync(() => {
      socket.off("close", closed);
    });
  }).pipe(
    Effect.interruptible,
    Effect.timeoutOption("1 second"),
    Effect.ensuring(
      Effect.sync(() => {
        socket.terminate();
      }),
    ),
    Effect.asVoid,
  );

export const connectWebSocket = Effect.fnUntraced(function* (
  url: string,
  headers: Readonly<Record<string, string>>,
  timeoutMs: number,
  maxRequestBytes: number,
  maxResponseBytes: number,
) {
  let rejectedStatus: number | undefined;
  const ws = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const socket = new WebSocket(url, {
          headers,
          followRedirects: false,
          maxPayload: maxResponseBytes,
          perMessageDeflate: false,
        });
        // A release can abort the handshake before the reader attaches.
        socket.on("error", () => {});
        socket.once("unexpected-response", (_request, response) => {
          rejectedStatus = response.statusCode;
          response.destroy();
          socket.terminate();
        });
        return socket;
      },
      catch: () =>
        new NetworkFailure({
          message: "Could not start the WebSocket handshake.",
        }),
    }),
    release,
  );
  const socket = yield* Socket.fromWebSocket(Effect.succeed(ws), {
    openTimeout: timeoutMs,
    highWaterMark: Math.min(maxResponseBytes, 64 * 1024),
    disableReconnects: true,
  });
  const reader = yield* socket.reader.pipe(
    Effect.mapError(({ reason }): ApiFailure => {
      if (rejectedStatus !== undefined) {
        return new ApiRejected({
          message: `The API rejected the WebSocket upgrade (HTTP ${rejectedStatus}).`,
          status: rejectedStatus,
        });
      }
      if (reason._tag === "SocketOpenError" && reason.kind === "Timeout") {
        return new TimedOut({ message: "The WebSocket handshake timed out." });
      }
      return new NetworkFailure({ message: "The WebSocket handshake failed." });
    }),
  );
  let receivedBytes = 0;
  const pull = reader.pull.pipe(
    Effect.catch(
      ({ reason }): Effect.Effect<never, NetworkFailure | Cause.Done> => {
        if (reason._tag === "SocketCloseError") {
          if (
            reason.code === 1000 ||
            reason.code === 1001 ||
            reason.code === 1005
          )
            return Cause.done();
          return Effect.fail(
            new NetworkFailure({
              message: `The WebSocket closed with code ${reason.code}.`,
            }),
          );
        }
        return Effect.fail(
          new NetworkFailure({
            message: "Could not read the upstream WebSocket.",
          }),
        );
      },
    ),
  );
  const messages = Stream.fromPull(Effect.succeed(pull)).pipe(
    Stream.mapEffect(
      (message): Effect.Effect<WebSocketMessage, InvalidResponse> => {
        const size =
          typeof message === "string"
            ? Buffer.byteLength(message, "utf8")
            : message.byteLength;
        receivedBytes += size;
        if (receivedBytes > maxResponseBytes) {
          return Effect.fail(
            new InvalidResponse({
              message:
                "The WebSocket exceeded the configured response byte limit.",
            }),
          );
        }
        return Effect.succeed(
          typeof message === "string"
            ? { type: "text", text: message }
            : {
                type: "binary",
                dataBase64: Buffer.from(message).toString("base64"),
              },
        );
      },
    ),
  );

  const send = Effect.fnUntraced(function* (message: WebSocketMessage) {
    const content =
      message.type === "text"
        ? message.text
        : decodeBase64Bytes(message.dataBase64, maxRequestBytes);
    if (message.type === "binary" && typeof content === "string") {
      if (content === "encodedLimit" || content === "decodedLimit") {
        return yield* new InvalidArguments({
          message:
            "The WebSocket message exceeded the configured request byte limit.",
        });
      }
      return yield* new InvalidArguments({
        message: "Binary WebSocket messages require canonical padded base64.",
      });
    }
    if (typeof content === "string" && !content.isWellFormed()) {
      return yield* new InvalidArguments({
        message: "Text WebSocket messages must be well-formed Unicode.",
      });
    }
    const length =
      typeof content === "string"
        ? Buffer.byteLength(content, "utf8")
        : content.length;
    return yield* Effect.callback<void, ApiFailure>((resume) => {
      if (ws.readyState !== WebSocket.OPEN) {
        return resume(
          Effect.fail(
            new NetworkFailure({ message: "The WebSocket is closed." }),
          ),
        );
      }
      if (length + ws.bufferedAmount > maxRequestBytes) {
        return resume(
          Effect.fail(
            new InvalidArguments({
              message: "The WebSocket outgoing byte limit would be exceeded.",
            }),
          ),
        );
      }
      ws.send(content, (error) =>
        resume(
          error === undefined || error === null
            ? Effect.void
            : Effect.fail(
                new NetworkFailure({
                  message: "Could not send the WebSocket message.",
                }),
              ),
        ),
      );
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            new TimedOut({
              message: "Sending the WebSocket message timed out.",
            }),
          ),
      }),
    );
  });

  return { messages, send };
});
