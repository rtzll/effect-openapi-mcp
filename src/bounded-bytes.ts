import { ByteSize, Data, Effect, Stream } from "effect";

export const BASE64_PATTERN = "^[A-Za-z0-9+/]*={0,2}$(?![\\s\\S])";
const base64 = new RegExp(BASE64_PATTERN);

export const decodeBase64Bytes = (
  value: string,
  maxBytes: number,
): Buffer | "invalid" | "nonCanonical" | "encodedLimit" | "decodedLimit" => {
  if (value.length > Math.ceil(maxBytes / 3) * 4) return "encodedLimit";
  if (value.length % 4 !== 0 || !base64.test(value)) return "invalid";
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if ((value.length / 4) * 3 - padding > maxBytes) return "decodedLimit";
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : "nonCanonical";
};

export class ByteReadError extends Data.TaggedError("ByteReadError")<
  Readonly<{ reason: "size" }>
> {}

/** Count actual streamed bytes before collecting or base64-encoding a response. */
export const readBoundedBytes = <E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
  maxBytes: number,
): Effect.Effect<Uint8Array, E | ByteReadError, R> =>
  source.pipe(
    Stream.limitBytes<E | ByteReadError, R>(ByteSize.bytes(maxBytes), () =>
      Stream.fail(new ByteReadError({ reason: "size" })),
    ),
    Stream.runFold(
      () => ({ buffer: Buffer.alloc(0), length: 0 }),
      (state, chunk) => {
        const length = state.length + chunk.length;
        if (length > state.buffer.length) {
          const capacity = Math.min(
            maxBytes,
            Math.max(8192, state.buffer.length * 2, length),
          );
          const buffer = Buffer.alloc(capacity);
          buffer.set(state.buffer.subarray(0, state.length));
          state.buffer = buffer;
        }
        state.buffer.set(chunk, state.length);
        state.length = length;
        return state;
      },
    ),
    Effect.map(({ buffer, length }) => buffer.subarray(0, length)),
  );
