import { ATTACHMENT_MAX_SIZE } from "@usenullish/nullish-schema/db";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";

export class JournalFileNotAcceptedError extends Error {}

export const readJournalFile = async (
  file: File,
): Promise<Api["JournalFiles"]["Client"]["AttachJournalFileBody"]> => {
  const { contentType, fileName } = ApiSchema.JournalFiles.AttachJournalFileRequestSchema.shape;
  const type = contentType.safeParse(file.type);
  const name = fileName.safeParse(file.name);

  if (!type.success || !name.success || file.size === 0 || file.size > ATTACHMENT_MAX_SIZE) {
    throw new JournalFileNotAcceptedError();
  }

  return {
    fileName: name.data,
    contentType: type.data,
    content: new Uint8Array(await file.arrayBuffer()).toBase64(),
  };
};
