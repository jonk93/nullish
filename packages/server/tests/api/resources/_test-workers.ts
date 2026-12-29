import type { TriggerJobs } from "@usenullish/nullish-schema/jobs";
import { Storage } from "@usenullish/nullish-storage";
import type { Storage as StorageTypes } from "@usenullish/nullish-schema/storage";

export const TEST_JOB_ID = "33333333-3333-4333-8333-333333333333";

export class TestJobs implements TriggerJobs {
  readonly triggered: unknown[] = [];

  payload: unknown = {};
  state: unknown = { status: "active" };

  reset(): void {
    this.triggered.length = 0;
    this.payload = {};
    this.state = { status: "active" };
  }

  async trigger<P>({ payload }: { payload: P }) {
    this.triggered.push(payload);
    return { jobId: TEST_JOB_ID };
  }

  async getPayload<P>(): Promise<P> {
    return this.payload as P;
  }

  async getState<S>(): Promise<S> {
    return this.state as S;
  }
}

export class TestStorage extends Storage {
  readonly #files = new Map<string, Blob>();

  override async put({ key, body }: StorageTypes["Put"]["Args"]): Promise<void> {
    this.#files.set(key, await new Response(body).blob());
  }

  override async remove({ key }: StorageTypes["Remove"]["Args"]): Promise<void> {
    this.#files.delete(key);
  }

  has(key: string): boolean {
    return this.#files.has(key);
  }

  override async get({ key }: StorageTypes["Get"]["Args"]): Promise<StorageTypes["Get"]["Result"]> {
    const content = this.#files.get(key);

    if (content === undefined) {
      throw new Error(`${key} does not exist`);
    }

    return { stream: content.stream() };
  }

  override async delete(_args: StorageTypes["Delete"]["Args"]): Promise<void> {}

  seed({ key, content }: { key: string; content: string }): void {
    this.#files.set(key, new Blob([content]));
  }
}
