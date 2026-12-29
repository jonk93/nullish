import { Resource, type ResourceArgs, ResourceProvider } from "./_factories/resource";
import { encodeWithCodecs, type Result } from "@usenullish/nullish-common";
import { PurchaseNotFoundError, PurchasesService } from "@usenullish/nullish-engine/billing";
import { ApiSchema, CommonSchema, ErrorCode } from "@usenullish/nullish-schema/server";
import { bodyLimit } from "hono/body-limit";
import type * as z from "zod";
import {
  defineActionWithoutRequestBodyRoute,
  defineActionWithRequestBodyRoute,
} from "./_factories/action-route-config";
import {
  defineGetByIdRoute,
  defineGetRoute,
  definePatchRoute,
} from "./_factories/crud-route-config";
import type { GuardContext } from "../guards/caller";
import type { ApiCaller } from "../types/api";
import { errorResponse, toApiError } from "../_errors";
import { withRest } from "../guards/rest";
import { withPermission } from "../guards/permission";

const Api = ApiSchema.Purchases;

const spec = { tag: "Purchases" } as const;
const organizationPath = "/organizations/{parentId}/billing/purchases";
const path = "/billing/purchases";

const parentParams = { schema: CommonSchema.Params.RouteParentIdParamsSchema };
const idParams = { schema: CommonSchema.Params.RouteIdParamsSchema };

const listRoute = defineGetRoute({
  path: organizationPath,
  spec,
  request: {
    params: parentParams,
    query: { schema: Api.GetPurchasesFiltersQuerySchema },
  },
  response: {
    body: { schema: Api.GetPurchasesResponseSchema },
    description:
      "The purchases of the organization, with what remains due, their files and the movements which paid them",
  },
});

const createRoute = defineActionWithRequestBodyRoute({
  path: organizationPath,
  spec,
  request: {
    params: parentParams,
    body: { schema: Api.CreatePurchaseRequestSchema },
  },
  response: {
    body: { schema: Api.PurchaseResponseSchema },
    description: "The purchase entered and booked",
  },
});

const getRoute = defineGetByIdRoute({
  path,
  spec,
  request: { params: idParams },
  response: {
    body: { schema: Api.PurchaseResponseSchema },
    description: "The purchase",
  },
});

const updateRoute = definePatchRoute({
  path,
  spec,
  request: {
    params: idParams,
    body: { schema: Api.UpdatePurchaseRequestSchema },
  },
  response: {
    body: { schema: Api.PurchaseResponseSchema },
    description: "The purchase corrected, and its booking with it",
  },
});

const voidRoute = defineActionWithoutRequestBodyRoute({
  path: `${path}/{parentId}/void`,
  spec,
  request: { params: parentParams },
  response: {
    body: { schema: Api.PurchaseResponseSchema },
    description: "The purchase voided and its booking reversed",
  },
});

const movementMatchesRoute = defineGetRoute({
  path: `${path}/{parentId}/movement-matches`,
  spec,
  request: { params: parentParams },
  response: {
    body: { schema: Api.GetMovementMatchesResponseSchema },
    description: "The unreconciled movements which could pay the purchase, the likeliest first",
  },
});

const purchaseMatchesRoute = defineGetRoute({
  path: "/banking/movements/{parentId}/purchase-matches",
  spec,
  request: { params: parentParams },
  response: {
    body: { schema: Api.GetPurchaseMatchesResponseSchema },
    description: "The open purchases the movement could pay, the likeliest first",
  },
});

type Summary = z.output<typeof Api.PurchaseSummarySchema>;

const service = ({
  context,
  caller,
  organizationId,
}: {
  context: GuardContext;
  caller: ApiCaller;
  organizationId?: string;
}) =>
  PurchasesService.create({
    db: context.var.db.connection,
    userId: caller.userId,
    storage: context.var.workers.storage,
    organizationId,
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
  if (err instanceof PurchaseNotFoundError) {
    return errorResponse({
      context,
      error: err.message,
      code: ErrorCode.NOT_FOUND,
      status: 404,
    });
  }
  console.error(err);
  return errorResponse({ context, ...toApiError({ err, fallback }) });
};

const purchaseResponse = ({
  context,
  result,
  fallback,
}: {
  context: GuardContext;
  result: Result<Summary>;
  fallback: string;
}) => {
  if (result.status === "error") {
    return failure({ context, err: result.err, fallback });
  }
  return context.json(
    encodeWithCodecs({
      schema: Api.PurchaseResponseSchema,
      value: { purchase: result.result },
    }),
    200,
  );
};

// 5 MB of file is 6.7 MB of base64, plus the purchase itself.
const MAX_BODY_SIZE = 7 * 1024 * 1024;

@ResourceProvider
export class PurchasesHandlers extends Resource {
  private constructor(args: Omit<ResourceArgs, "paths">) {
    super({
      paths: [
        organizationPath,
        `${path}/{id}`,
        voidRoute.path,
        movementMatchesRoute.path,
        purchaseMatchesRoute.path,
      ],
      ...args,
    });
  }

  static create(args: Omit<ResourceArgs, "paths">): PurchasesHandlers {
    return new this(args);
  }

  override useCustomMiddleware() {
    this.app.use(
      this._toHonoPath(organizationPath),
      bodyLimit({
        maxSize: MAX_BODY_SIZE,
        onError: (context) =>
          errorResponse({
            context,
            error: "A file is at most 5 MB",
            code: ErrorCode.VALIDATION,
            status: 413,
          }),
      }),
    );
  }

  override register(): void {
    this.registerRoute({ route: listRoute, handler: this.#list });
    this.registerRoute({ route: createRoute, handler: this.#create });
    this.registerRoute({ route: getRoute, handler: this.#get });
    this.registerRoute({ route: updateRoute, handler: this.#update });
    this.registerRoute({ route: voidRoute, handler: this.#void });
    this.registerRoute({
      route: movementMatchesRoute,
      handler: this.#movementMatches,
    });
    this.registerRoute({
      route: purchaseMatchesRoute,
      handler: this.#purchaseMatches,
    });
  }

  #list = withRest<typeof listRoute>(
    withPermission<typeof listRoute>(async ({ context, caller }) => {
      const { parentId: organizationId } = parentParams.schema.parse(context.req.param());
      const filters = Api.GetPurchasesFiltersQuerySchema.parse(context.req.query());
      const result = await service({ context, caller, organizationId }).list(filters);

      if (result.status === "error") {
        return failure({
          context,
          err: result.err,
          fallback: "Failed to list the purchases",
        });
      }
      return context.json(
        encodeWithCodecs({
          schema: Api.GetPurchasesResponseSchema,
          value: { data: result.result },
        }),
        200,
      );
    }),
  );

  #create = withRest<typeof createRoute>(
    withPermission<typeof createRoute>(async ({ context, caller }) => {
      const { parentId: organizationId } = parentParams.schema.parse(context.req.param());
      const { dueOn, ...values } = context.req.valid("json");
      const result = await service({ context, caller, organizationId }).create({
        ...values,
        dueOn: dueOn ?? undefined,
      });
      return purchaseResponse({
        context,
        result,
        fallback: "Failed to enter the purchase",
      });
    }),
  );

  #get = withRest<typeof getRoute>(
    withPermission<typeof getRoute>(async ({ context, caller }) => {
      const { id: purchaseId } = idParams.schema.parse(context.req.param());
      const result = await service({ context, caller }).get({ purchaseId });
      return purchaseResponse({
        context,
        result,
        fallback: "Failed to read the purchase",
      });
    }),
  );

  #update = withRest<typeof updateRoute>(
    withPermission<typeof updateRoute>(async ({ context, caller }) => {
      const { id: purchaseId } = idParams.schema.parse(context.req.param());
      const result = await service({ context, caller }).update({
        purchaseId,
        values: context.req.valid("json"),
      });
      return purchaseResponse({
        context,
        result,
        fallback: "Failed to correct the purchase",
      });
    }),
  );

  #void = withRest<typeof voidRoute>(
    withPermission<typeof voidRoute>(async ({ context, caller }) => {
      const { parentId: purchaseId } = parentParams.schema.parse(context.req.param());
      const result = await service({ context, caller }).void({ purchaseId });
      return purchaseResponse({
        context,
        result,
        fallback: "Failed to void the purchase",
      });
    }),
  );

  #movementMatches = withRest<typeof movementMatchesRoute>(
    withPermission<typeof movementMatchesRoute>(async ({ context, caller }) => {
      const { parentId: purchaseId } = parentParams.schema.parse(context.req.param());
      const result = await service({ context, caller }).matchMovements({
        purchaseId,
      });

      if (result.status === "error") {
        return failure({
          context,
          err: result.err,
          fallback: "Failed to match the movements",
        });
      }
      return context.json(
        encodeWithCodecs({
          schema: Api.GetMovementMatchesResponseSchema,
          value: { data: result.result },
        }),
        200,
      );
    }),
  );

  #purchaseMatches = withRest<typeof purchaseMatchesRoute>(
    withPermission<typeof purchaseMatchesRoute>(async ({ context, caller }) => {
      const { parentId: movementId } = parentParams.schema.parse(context.req.param());
      const result = await service({ context, caller }).matchPurchases({
        movementId,
      });

      if (result.status === "error") {
        return failure({
          context,
          err: result.err,
          fallback: "Failed to match the purchases",
        });
      }
      return context.json(
        encodeWithCodecs({
          schema: Api.GetPurchaseMatchesResponseSchema,
          value: { data: result.result },
        }),
        200,
      );
    }),
  );
}
