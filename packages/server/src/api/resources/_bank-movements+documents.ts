import { Resource, type ResourceArgs, ResourceProvider } from "./_factories/resource";
import { encodeWithCodecs } from "@usenullish/nullish-common";
import {
  ListMovementDocumentsService,
  MovementDocumentNotFoundError,
  MovementDocumentsService,
} from "@usenullish/nullish-engine/banking";
import { MOVEMENT_DOCUMENT_EXTENSIONS } from "@usenullish/nullish-schema/db";
import { ApiSchema, CommonSchema, ErrorCode } from "@usenullish/nullish-schema/server";
import { bodyLimit } from "hono/body-limit";
import * as z from "zod";
import { defineActionWithRequestBodyRoute } from "./_factories/action-route-config";
import { defineDeleteRoute, defineGetRoute } from "./_factories/crud-route-config";
import { defineDownloadRoute } from "./_factories/download-route-config";
import type { GuardContext } from "../guards/caller";
import type { ApiCaller } from "../types/api";
import { errorResponse, toApiError } from "../_errors";
import { withRest } from "../guards/rest";
import { withPermission } from "../guards/permission";

const route = {
  path: "/banking/movements/{parentId}/documents",
  spec: { tag: "Bank movements" },
} as const;

const params = { schema: CommonSchema.Params.RouteParentIdParamsSchema };
const childParams = { schema: CommonSchema.Params.ChildRouteIdParamsSchema };

const listRoute = defineGetRoute({
  ...route,
  request: { params },
  response: {
    body: { schema: ApiSchema.BankMovementsDocuments.GetBankMovementDocumentsResponseSchema },
    description: "The receipts attached to the bank movement",
  },
});

const listManyRoute = defineGetRoute({
  path: "/banking/movement-documents",
  spec: route.spec,
  request: {
    params: { schema: z.strictObject({}) },
    query: { schema: ApiSchema.BankMovementsDocuments.GetBankMovementsDocumentsQuerySchema },
  },
  response: {
    body: { schema: ApiSchema.BankMovementsDocuments.GetBankMovementDocumentsResponseSchema },
    description: "The receipts attached to several bank movements",
  },
});

const attachRoute = defineActionWithRequestBodyRoute({
  ...route,
  request: {
    params,
    body: { schema: ApiSchema.BankMovementsDocuments.AttachBankMovementDocumentRequestSchema },
  },
  response: {
    body: { schema: ApiSchema.BankMovementsDocuments.BankMovementDocumentResponseSchema },
    description: "The receipt attached to the bank movement",
  },
});

const deleteRoute = defineDeleteRoute({
  ...route,
  request: { params: childParams },
  response: { description: "The receipt was removed from the bank movement" },
});

const downloadRoute = defineDownloadRoute({
  ...route,
  path: `${route.path}/{id}/download`,
  request: { params: childParams },
  response: {
    description: "The file of the receipt",
    contentType: "application/octet-stream",
  },
});

const service = ({
  context,
  caller,
  movementId,
}: {
  context: GuardContext;
  caller: ApiCaller;
  movementId: string;
}) =>
  MovementDocumentsService.create({
    db: context.var.db.connection,
    userId: caller.userId,
    storage: context.var.workers.storage,
    movementId,
  });

const failure = ({
  context,
  err,
  fallback,
}: {
  context: GuardContext;
  err: unknown;
  fallback: string;
}) => {
  if (err instanceof MovementDocumentNotFoundError) {
    return errorResponse({ context, error: err.message, code: ErrorCode.NOT_FOUND, status: 404 });
  }
  console.error(err);
  return errorResponse({ context, ...toApiError({ err, fallback }) });
};

const listResponse = ({
  context,
  result,
}: {
  context: GuardContext;
  result: Awaited<ReturnType<MovementDocumentsService["list"]>>;
}) => {
  if (result.status === "error") {
    return failure({ context, err: result.err, fallback: "Failed to list the receipts" });
  }
  return context.json(
    encodeWithCodecs({
      schema: ApiSchema.BankMovementsDocuments.GetBankMovementDocumentsResponseSchema,
      value: { data: result.result },
    }),
    200,
  );
};

// 5 MB of file is 6.7 MB of base64, plus its name and type.
const MAX_BODY_SIZE = 7 * 1024 * 1024;

@ResourceProvider
export class BankMovementsDocumentsHandlers extends Resource {
  private constructor(args: Omit<ResourceArgs, "paths">) {
    super({
      paths: [route.path, `${route.path}/{id}`, downloadRoute.path, listManyRoute.path],
      ...args,
    });
  }

  static create(args: Omit<ResourceArgs, "paths">): BankMovementsDocumentsHandlers {
    return new this(args);
  }

  override useCustomMiddleware() {
    this.app.use(
      this._toHonoPath(route.path),
      bodyLimit({
        maxSize: MAX_BODY_SIZE,
        onError: (context) =>
          errorResponse({
            context,
            error: "A receipt is at most 5 MB",
            code: ErrorCode.VALIDATION,
            status: 413,
          }),
      }),
    );
  }

  override register(): void {
    this.registerRoute({ route: listRoute, handler: this.#list });
    this.registerRoute({ route: listManyRoute, handler: this.#listMany });
    this.registerRoute({ route: attachRoute, handler: this.#attach });
    this.registerRoute({ route: deleteRoute, handler: this.#delete });
    this.registerRoute({ route: downloadRoute, handler: this.#download });
  }

  #list = withRest<typeof listRoute>(
    withPermission<typeof listRoute>(async ({ context, caller }) => {
      const { parentId: movementId } = params.schema.parse(context.req.param());
      const result = await service({ context, caller, movementId }).list();
      return listResponse({ context, result });
    }),
  );

  #listMany = withRest<typeof listManyRoute>(
    withPermission<typeof listManyRoute>(async ({ context, caller }) => {
      const { movementIds } =
        ApiSchema.BankMovementsDocuments.GetBankMovementsDocumentsQuerySchema.parse(
          context.req.query(),
        );
      const result = await ListMovementDocumentsService.create({
        db: context.var.db.connection,
        userId: caller.userId,
      }).list({ movementIds });
      return listResponse({ context, result });
    }),
  );

  #attach = withRest<typeof attachRoute>(
    withPermission<typeof attachRoute>(async ({ context, caller }) => {
      const { parentId: movementId } = params.schema.parse(context.req.param());
      const result = await service({ context, caller, movementId }).attach(
        context.req.valid("json"),
      );
      if (result.status === "error") {
        return failure({ context, err: result.err, fallback: "Failed to attach the receipt" });
      }
      return context.json(
        encodeWithCodecs({
          schema: ApiSchema.BankMovementsDocuments.BankMovementDocumentResponseSchema,
          value: { document: result.result },
        }),
        200,
      );
    }),
  );

  #delete = withRest<typeof deleteRoute>(
    withPermission<typeof deleteRoute>(async ({ context, caller }) => {
      const { parentId: movementId, id: documentId } = childParams.schema.parse(
        context.req.param(),
      );
      const result = await service({ context, caller, movementId }).remove({ documentId });
      if (result.status === "error") {
        return failure({ context, err: result.err, fallback: "Failed to remove the receipt" });
      }
      return context.body(null, 204);
    }),
  );

  #download = withRest<typeof downloadRoute>(
    withPermission<typeof downloadRoute>(async ({ context, caller }) => {
      const { parentId: movementId, id: documentId } = childParams.schema.parse(
        context.req.param(),
      );
      const result = await service({ context, caller, movementId }).read({ documentId });
      if (result.status === "error") {
        return failure({ context, err: result.err, fallback: "Failed to read the receipt" });
      }

      const {
        bytes,
        document: { contentType, fileName },
      } = result.result;
      const extension = MOVEMENT_DOCUMENT_EXTENSIONS[contentType];
      const name = fileName.toLowerCase().endsWith(`.${extension}`)
        ? fileName
        : `${fileName}.${extension}`;
      const encoded = encodeURIComponent(name).replace(
        /['()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16)}`,
      );

      context.header("Content-Type", contentType);
      context.header("X-Content-Type-Options", "nosniff");
      context.header("Cache-Control", "private, no-store");
      context.header("Content-Disposition", `inline; filename*=UTF-8''${encoded}`);
      return context.body(bytes, 200);
    }),
  );
}
