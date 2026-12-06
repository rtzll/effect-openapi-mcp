import { ByteSize, Effect, Stream } from "effect";
import { Sse } from "effect/encoding";
import { InvalidResponse } from "./api-errors.ts";

export type SseEvent = Readonly<{ event: string; data: string; id?: string }>;

/** The caller owns the HTTP scope for as long as it consumes the stream. */
export class SseResponse {
  readonly events: Stream.Stream<SseEvent, InvalidResponse>;
  constructor(events: Stream.Stream<SseEvent, InvalidResponse>) {
    this.events = events;
  }
}

export const readSse = <E>(
  bytes: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
): Stream.Stream<SseEvent, InvalidResponse> =>
  Stream.suspend(() => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const parseFailure = new InvalidResponse({
      message: "The API event stream could not be decoded as UTF-8.",
    });
    let events: SseEvent[] = [];
    const parser = Sse.makeParser(
      (frame) => {
        // Reconnect policy belongs to the caller. A retry directive is not data.
        if (frame._tag === "Event") {
          events.push({
            event: frame.event,
            data: frame.data,
            ...(frame.id === undefined ? {} : { id: frame.id }),
          });
        }
      },
      { maxEventSize: maxBytes },
    );

    return bytes.pipe(
      Stream.mapError(
        () =>
          new InvalidResponse({
            message: "The API event stream could not be read.",
          }),
      ),
      Stream.limitBytes(ByteSize.bytes(maxBytes), () =>
        Stream.fail(
          new InvalidResponse({
            message:
              "The API event stream exceeded the configured response byte limit.",
          }),
        ),
      ),
      Stream.flatMap((chunk) =>
        Stream.fromIterable(
          (function* () {
            // Keep the number of frames emitted by a single parser call bounded.
            for (let offset = 0; offset < chunk.length; offset += 4096) {
              yield chunk.subarray(offset, offset + 4096);
            }
          })(),
        ),
      ),
      Stream.concat(Stream.succeed(null)),
      Stream.mapEffect((chunk) =>
        Effect.gen(function* () {
          const text = yield* Effect.try({
            try: () =>
              chunk === null
                ? decoder.decode()
                : decoder.decode(chunk, { stream: true }),
            catch: () => parseFailure,
          });
          const error = parser.feed(text);
          if (error !== undefined) {
            return yield* new InvalidResponse({
              message:
                "The API event exceeded the configured response byte limit.",
            });
          }
          const parsed = events;
          events = [];
          return parsed;
        }),
      ),
      Stream.flattenIterable,
    );
  });
