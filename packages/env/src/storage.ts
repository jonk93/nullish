import { isEmptyString, type Option } from "@usenullish/nullish-common";
import * as z from "zod";

// Where the files (PDFs, exports, receipts) are kept: in the data folder of the server, the
// default, or in an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO…).
const StorageProviderSchema = z.enum(["fs", "s3"]);

type StorageProviderName = z.infer<typeof StorageProviderSchema>;

const S3SettingsSchema = z.object({
  bucket: z.string().min(1),
  region: z.string().min(1).optional(),
  // Only for another service than AWS S3, or a private endpoint.
  endpoint: z.url({ protocol: /^https?$/ }).optional(),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  // A folder inside the bucket, when the bucket is shared.
  prefix: z.string().optional(),
});

type S3Settings = z.infer<typeof S3SettingsSchema>;

const env = (name: string): Option<string> => {
  const value = process.env[name];
  return isEmptyString(value) ? undefined : value;
};

export const envStorageProvider = (): StorageProviderName =>
  StorageProviderSchema.parse(env("NULLISH_STORAGE_PROVIDER") ?? "fs");

// The folder of the fs provider, when the files must live somewhere else than the data folder,
// e.g. on a mounted volume.
export const envStorageDir = (): Option<string> => env("NULLISH_STORAGE_DIR");

export const envStorageS3 = (): S3Settings =>
  S3SettingsSchema.parse({
    bucket: env("NULLISH_STORAGE_S3_BUCKET"),
    region: env("NULLISH_STORAGE_S3_REGION"),
    endpoint: env("NULLISH_STORAGE_S3_ENDPOINT"),
    accessKeyId: env("NULLISH_STORAGE_S3_ACCESS_KEY_ID"),
    secretAccessKey: env("NULLISH_STORAGE_S3_SECRET_ACCESS_KEY"),
    prefix: env("NULLISH_STORAGE_S3_PREFIX"),
  });

export type { S3Settings, StorageProviderName };
