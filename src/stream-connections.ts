import { randomUUID } from "node:crypto";
import {
  Cause,
  Deferred,
  Effect,
  Fiber,
  Option,
  Queue,
  Stream,
  type Scope,
} from "effect";
import { InvalidArguments, TimedOut, type ApiFailure } from "./api-errors.ts";
import type { JsonObject } from "./openapi-types.ts";

const MAX_CONNECTIONS = 8;
const BUFFERED_MESSAGES = 32;
const MESSAGES_PER_READ = 16;
const READ_WAIT = "2 seconds";
const CONNECTION_LIFETIME = "5 minutes";

type Channel<Message, Session> = Readonly<{
  stream: Stream.Stream<Message, ApiFailure>;
  session: Session;
}>;
type Connection<Message, Session> = {
  readonly queue: Queue.Queue<Message, ApiFailure | Cause.Done>;
  reading: boolean;
  fiber?: Fiber.Fiber<void>;
  channel?: Channel<Message, Session>;
};

/** Owns live upstream connections independently of individual MCP calls. */
export const makeStreamConnections = <Message, Session>(label: string) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const connections = new Map<string, Connection<Message, Session>>();
    const unknownConnection = () =>
      new InvalidArguments({
        message: `Unknown or expired ${label} connection.`,
      });
    const stop = (connection: Connection<Message, Session>) =>
      connection.fiber === undefined
        ? Effect.void
        : Fiber.interrupt(connection.fiber);

    const open = (
      start: Effect.Effect<
        Channel<Message, Session> | { result: JsonObject },
        ApiFailure,
        Scope.Scope
      >,
      handle: (id: string) => JsonObject,
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const queue = yield* Queue.bounded<Message, ApiFailure | Cause.Done>(
            BUFFERED_MESSAGES,
          );
          const ready = yield* Deferred.make<JsonObject, ApiFailure>();
          const id = randomUUID();
          const connection: Connection<Message, Session> = {
            queue,
            reading: false,
          };
          const registered = yield* Effect.sync(() => {
            if (connections.size >= MAX_CONNECTIONS) return false;
            connections.set(id, connection);
            return true;
          });
          if (!registered) {
            return yield* new InvalidArguments({
              message: `Too many open ${label} connections. Close one before opening another.`,
            });
          }

          const pump = Effect.scoped(
            Effect.gen(function* () {
              const channel = yield* start;
              if ("result" in channel) {
                yield* Deferred.succeed(ready, channel.result);
                return false;
              }
              connection.channel = channel;
              yield* Deferred.succeed(ready, handle(id));
              yield* Stream.runForEach(channel.stream, (message) =>
                Queue.offer(queue, message),
              );
              yield* Queue.end(queue);
              return true;
            }),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                delete connection.channel;
              }),
            ),
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (yield* Deferred.fail(ready, error)) return false;
                yield* Queue.fail(queue, error);
                return true;
              }),
            ),
            // Keep the remaining messages readable after upstream EOF.
            Effect.flatMap((retain) => (retain ? Effect.never : Effect.void)),
            Effect.timeoutOption(CONNECTION_LIFETIME),
            Effect.ensuring(
              Effect.gen(function* () {
                connections.delete(id);
                yield* Queue.end(queue);
                yield* Deferred.fail(
                  ready,
                  new TimedOut({
                    message: `The ${label} connection closed before it was ready.`,
                  }),
                );
              }),
            ),
            Effect.asVoid,
            Effect.interruptible,
          );
          connection.fiber = yield* Effect.forkIn(pump, scope);
          return yield* restore(Deferred.await(ready)).pipe(
            Effect.onError(() => stop(connection)),
          );
        }),
      );

    const read = (id: string) =>
      Effect.suspend(() => {
        const connection = connections.get(id);
        if (connection === undefined) return Effect.fail(unknownConnection());
        if (connection.reading)
          return Effect.fail(
            new InvalidArguments({
              message: `A read is already in progress for this ${label} connection.`,
            }),
          );
        connection.reading = true;
        return Effect.gen(function* () {
          const first = yield* Queue.take(connection.queue).pipe(
            Effect.timeoutOption(READ_WAIT),
            Effect.result,
          );
          if (first._tag === "Failure") {
            yield* stop(connection);
            if (Cause.isDone(first.failure))
              return { done: true, messages: [] };
            return yield* first.failure;
          }
          const messages: Message[] = [];
          if (Option.isSome(first.success)) {
            messages.push(first.success.value);
            while (messages.length < MESSAGES_PER_READ) {
              const next = yield* Queue.poll(connection.queue);
              if (Option.isNone(next)) break;
              messages.push(next.value);
            }
          }
          return { done: false, messages };
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              connection.reading = false;
            }),
          ),
        );
      });

    const session = (id: string) =>
      Effect.suspend(() => {
        const connection = connections.get(id);
        if (connection === undefined) return Effect.fail(unknownConnection());
        if (connection.channel === undefined)
          return Effect.fail(
            new InvalidArguments({
              message: `The ${label} connection is closed.`,
            }),
          );
        return Effect.succeed(connection.channel.session);
      });

    const close = (id: string) =>
      Effect.gen(function* () {
        const connection = connections.get(id);
        if (connection === undefined) return { closed: false };
        yield* stop(connection);
        return { closed: true };
      });

    return { open, read, session, close };
  });

export const availableToolName = (
  base: string,
  operationNames: ReadonlyArray<string>,
) => {
  let name = base;
  for (let suffix = 2; operationNames.includes(name); suffix++)
    name = base + "_" + suffix;
  return name;
};
