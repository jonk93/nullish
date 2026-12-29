import { envStorageProvider } from "@usenullish/nullish-env";
import { FsStorageProvider } from "./fs";
import type { Storage } from "./provider";
import { S3StorageProvider } from "./s3";

// The storage chosen for the instance with NULLISH_STORAGE_PROVIDER. Another kind of storage is a
// new class which extends Storage, and a new case here.
export const createStorage = (): Storage => {
  switch (envStorageProvider()) {
    case "s3":
      return S3StorageProvider.create();
    case "fs":
      return FsStorageProvider.create();
  }
};
