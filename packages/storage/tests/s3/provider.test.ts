import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { S3StorageProvider } from "../../src/s3";

describe("S3StorageProvider", () => {
  const files = new Map<string, Blob>();
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      requests.push(request.method + " " + pathname);
      if (request.method === "PUT") {
        files.set(pathname, await request.blob());
        return new Response(null);
      }
      if (request.method === "DELETE") {
        files.delete(pathname);
        return new Response(null, { status: 204 });
      }
      if (searchParams.has("list-type")) {
        const prefix = searchParams.get("prefix");
        if (prefix !== "nullish/pdf/") return new Response(null, { status: 400 });
        const next = searchParams.get("continuation-token") === "page2";
        const item = (key: string, date: string) =>
          `<Contents><Key>${key}</Key><LastModified>${date}T00:00:00Z</LastModified><Size>1</Size></Contents>`;
        return new Response(
          `<ListBucketResult><IsTruncated>${!next}</IsTruncated>` +
            (next
              ? item(prefix + "old2", "2026-01-01")
              : "<NextContinuationToken>page2</NextContinuationToken>" +
                item(prefix + "old", "2026-01-01") +
                item(prefix + "new", "2026-02-01") +
                item("nullish/receipts/keep", "2026-01-01")) +
            "</ListBucketResult>",
          { headers: { "Content-Type": "application/xml" } },
        );
      }
      const file = files.get(pathname);
      return file ? new Response(file) : new Response(null, { status: 404 });
    },
  });

  const storage = S3StorageProvider.create({
    bucket: "documents",
    prefix: "/nullish/",
    endpoint: server.url.origin,
    region: "us-east-1",
    accessKeyId: "test",
    secretAccessKey: "test",
  });

  beforeEach(() => {
    files.clear();
    requests.length = 0;
  });
  afterAll(() => {
    server.stop(true);
  });

  test("reads the bytes and content type with a single metadata request", async () => {
    const key = "receipts/a/b.pdf";
    await storage.put({ key, body: new Blob(["hello"], { type: "application/pdf" }) });
    const { stream, contentType } = await storage.get({ key });
    expect(await new Response(stream).text()).toBe("hello");
    expect(contentType).toBe("application/pdf");
    expect(requests).toEqual(
      ["PUT", "HEAD", "GET"].map((method) => method + " /documents/nullish/" + key),
    );
  });

  test("writes streams and removes just the requested key, even on retry", async () => {
    await storage.put({ key: "a.txt", body: new Blob(["stream"]).stream() });
    await storage.put({ key: "b.txt", body: new Uint8Array([1]) });
    await storage.remove({ key: "b.txt" });
    await storage.remove({ key: "b.txt" });
    await expect(storage.get({ key: "b.txt" })).rejects.toThrow();
    expect(await new Response((await storage.get({ key: "a.txt" })).stream).text()).toBe("stream");
  });

  test("follows continuation tokens and keeps current files and receipts", async () => {
    await storage.delete({ path: "pdf", modifiedBefore: new Date("2026-02-01T00:00:00Z") });
    expect(requests.filter((req) => req.startsWith("DELETE"))).toEqual([
      "DELETE /documents/nullish/pdf/old",
      "DELETE /documents/nullish/pdf/old2",
    ]);
  });
});
