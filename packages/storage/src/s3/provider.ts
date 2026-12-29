import { Storage, StorageProvider } from "../provider";
import { envStorageS3 } from "@usenullish/nullish-env";
import { StorageSchema, type Storage as StorageTypes } from "@usenullish/nullish-schema/storage";

@StorageProvider
export class S3StorageProvider extends Storage {
  readonly #bucket: Bun.S3Client;
  readonly #prefix: string;

  private constructor({ prefix = "", ...settings }: ReturnType<typeof envStorageS3>) {
    super();
    this.#bucket = new Bun.S3Client(settings);
    const folder = prefix.replace(/^\/+|\/+$/g, "");
    this.#prefix = folder ? StorageSchema.StorageKeySchema.parse(folder) + "/" : "";
  }

  static create(settings = envStorageS3()): S3StorageProvider {
    return new this(settings);
  }

  override async put(args: StorageTypes["Put"]["Args"]): Promise<void> {
    const { key, body } = StorageSchema.StoragePutArgsSchema.parse(args);
    await this.#bucket.write(
      this.#prefix + key,
      body instanceof ReadableStream ? new Response(body) : body,
    );
  }

  override async get(args: StorageTypes["Get"]["Args"]): Promise<StorageTypes["Get"]["Result"]> {
    const { key } = StorageSchema.StorageGetArgsSchema.parse(args);
    const file = this.#bucket.file(this.#prefix + key);
    const { type } = await file.stat();
    return { stream: file.stream(), contentType: type };
  }

  override async remove(args: StorageTypes["Remove"]["Args"]): Promise<void> {
    const { key } = StorageSchema.StorageRemoveArgsSchema.parse(args);
    await this.#bucket.delete(this.#prefix + key);
  }

  override async delete(args: StorageTypes["Delete"]["Args"]): Promise<void> {
    const { path, modifiedBefore } = StorageSchema.StorageDeleteArgsSchema.parse(args);
    const prefix = this.#prefix + path + "/";
    let continuationToken: string | undefined;

    do {
      const page = await this.#bucket.list({ prefix, continuationToken, maxKeys: 50 });
      const expired = (page.contents ?? []).filter(
        ({ key, lastModified }) =>
          key.startsWith(prefix) && lastModified && new Date(lastModified) < modifiedBefore,
      );
      await Promise.all(expired.map(({ key }) => this.#bucket.delete(key)));

      if (!page.isTruncated) return;
      if (!page.nextContinuationToken || page.nextContinuationToken === continuationToken) {
        throw new Error("S3 returned an incomplete listing without a new continuation token");
      }
      continuationToken = page.nextContinuationToken;
    } while (continuationToken);
  }
}
