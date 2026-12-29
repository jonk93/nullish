// 5 MB, also the limit of a receipt sent through the MCP server.
export const ATTACHMENT_MAX_SIZE = 5 * 1024 * 1024;

// PDF and the usual formats of a photo or a scan.
export const ATTACHMENT_CONTENT_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
] as const;

export type AttachmentContentType = (typeof ATTACHMENT_CONTENT_TYPES)[number];

export const ATTACHMENT_EXTENSIONS: Readonly<Record<AttachmentContentType, string>> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
};

// The folder of the receipts in the storage. Not a StoragePath: those hold generated PDFs, which
// the cleanup job removes after a while, and a receipt is kept as long as its movement.
export const ATTACHMENTS_STORAGE_PATH = "receipts";
