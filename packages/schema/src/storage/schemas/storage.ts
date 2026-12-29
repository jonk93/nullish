import * as z from "zod";

export const StorageKeySchema = z
  .string()
  .min(1, "Storage key cannot be empty")
  .transform((key) => key.replaceAll("\\", "/"))
  .refine(
    (key) =>
      !key.includes("\0") &&
      !/^[a-z]:/i.test(key) &&
      key.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "Storage keys must be relative paths without traversal segments",
  );

const ReadableStreamSchema = z.custom<ReadableStream<Uint8Array>>(
  (val) => val instanceof ReadableStream,
  { message: "Must be a ReadableStream of Uint8Array" },
);

export const StoragePutArgsSchema = z.strictObject({
  key: StorageKeySchema,
  body: z.union([z.instanceof(Uint8Array), z.instanceof(Blob), ReadableStreamSchema]),
});

export const StorageGetArgsSchema = z.object({
  key: StorageKeySchema,
});

export const StorageGetResultSchema = z.object({
  stream: ReadableStreamSchema,
  contentType: z.string().optional(),
});

export const StorageDeleteArgsSchema = z.strictObject({
  path: StorageKeySchema,
  modifiedBefore: z.date(),
});

// A single file, e.g. a receipt removed by the user. Removing a file that does not exist is not an
// error.
export const StorageRemoveArgsSchema = z.strictObject({
  key: StorageKeySchema,
});
