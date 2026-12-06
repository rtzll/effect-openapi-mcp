import { Result, Schema } from "effect";
import { InvalidArguments } from "./api-errors.ts";
import { BASE64_PATTERN, decodeBase64Bytes } from "./bounded-bytes.ts";
import { UnsupportedOperationError } from "./openapi-errors.ts";
import {
  componentName,
  type JsonObject,
  type JsonSchema,
  type JsonValue,
  type MediaType,
} from "./openapi-types.ts";

const BINARY_ANNOTATIONS = new Set([
  "title",
  "description",
  "$comment",
  "deprecated",
  "example",
  "examples",
  "default",
  "readOnly",
  "writeOnly",
  "externalDocs",
  "contentMediaType",
]);
const isAnnotation = (key: string) =>
  BINARY_ANNOTATIONS.has(key) || key.startsWith("x-");

const assertRawSchema = (
  schema: JsonSchema,
  components: Readonly<Record<string, JsonSchema>>,
  legacy: boolean,
): void => {
  let resolved = schema;
  const visited = new Set<string>();
  while (typeof resolved === "object" && typeof resolved.$ref === "string") {
    const name = componentName(resolved.$ref, "schemas");
    const target = Object.hasOwn(components, name)
      ? components[name]
      : undefined;
    if (target === undefined || visited.has(name)) {
      throw new UnsupportedOperationError(
        "Unresolved or recursive binary request schema.",
      );
    }
    if (
      !legacy &&
      Object.keys(resolved).some((key) => key !== "$ref" && !isAnnotation(key))
    ) {
      throw new UnsupportedOperationError(
        "Constrained binary request schema references are not supported.",
      );
    }
    visited.add(name);
    resolved = target;
  }
  if (resolved === true) return;
  if (typeof resolved === "object") {
    const isLegacyBinary =
      resolved.type === "string" && resolved.format === "binary";
    if (
      Object.keys(resolved).every(
        (key) =>
          isAnnotation(key) ||
          (isLegacyBinary && (key === "type" || key === "format")),
      )
    )
      return;
  }
  throw new UnsupportedOperationError(
    "Binary requests require an unconstrained raw binary schema.",
  );
};

export const compileBinaryBody = (
  media: MediaType,
  components: Readonly<Record<string, JsonSchema>>,
  version: string,
): JsonObject => {
  if (
    Object.keys(media.encoding ?? {}).length > 0 ||
    media.prefixEncoding !== undefined ||
    media.itemEncoding !== undefined
  ) {
    throw new UnsupportedOperationError(
      "Raw binary request encodings are not supported.",
    );
  }
  assertRawSchema(media.schema ?? true, components, version.startsWith("3.0."));
  return {
    type: "object",
    additionalProperties: false,
    required: ["dataBase64"],
    properties: {
      dataBase64: {
        type: "string",
        pattern: BASE64_PATTERN,
        description: "Raw request bytes encoded as canonical padded base64.",
      },
    },
  };
};

const BinaryInput = Schema.Struct({ dataBase64: Schema.String });
export const encodeBinaryBody = (body: JsonValue, maxBytes: number): Buffer => {
  const parsed = Schema.decodeUnknownResult(BinaryInput, {
    onExcessProperty: "error",
  })(body);
  if (Result.isFailure(parsed)) {
    throw new InvalidArguments({
      message: "Binary request bodies require a dataBase64 string.",
    });
  }
  const bytes = decodeBase64Bytes(parsed.success.dataBase64, maxBytes);
  if (bytes === "encodedLimit" || bytes === "decodedLimit") {
    throw new InvalidArguments({
      message: "The binary request body exceeded the configured byte limit.",
    });
  }
  if (typeof bytes === "string") {
    throw new InvalidArguments({
      message: "Binary request data must use canonical padded base64.",
    });
  }
  return bytes;
};
