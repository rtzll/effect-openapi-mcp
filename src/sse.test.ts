import { expect, it } from "@effect/vitest";
import { Effect, Stream } from "effect";
import { readSse } from "./sse.ts";

it.effect(
  "parses SSE across UTF-8 and CRLF boundaries without treating retry as data",
  () =>
    Effect.gen(function* () {
      const text =
        "\uFEFF: keep-alive\r\nretry: 1000\r\nid: 7\r\nevent: update\r\ndata: é😀\r\ndata: second line\r\n\r\ndata:\n\nid:\ndata: next\n\ndata: incomplete";
      const bytes = new TextEncoder().encode(text);
      const source = Stream.fromIterable(
        [...bytes].map((byte) => Uint8Array.of(byte)),
      );
      const events = yield* Stream.runCollect(readSse(source, bytes.length));
      expect(events).toEqual([
        { event: "update", data: "é😀\nsecond line", id: "7" },
        { event: "message", data: "", id: "7" },
        { event: "message", data: "next", id: "" },
      ]);
    }),
);

it.effect("reports an SSE connection byte limit and malformed UTF-8", () =>
  Effect.gen(function* () {
    const encoded = new TextEncoder().encode("data: large\n\n");
    const oversized = yield* Effect.flip(
      Stream.runCollect(readSse(Stream.succeed(encoded), encoded.length - 1)),
    );
    expect(oversized.message).toContain("response byte limit");
    const malformed = yield* Effect.flip(
      Stream.runCollect(readSse(Stream.succeed(Uint8Array.of(0xc3)), 10)),
    );
    expect(malformed.message).toContain("UTF-8");
  }),
);
