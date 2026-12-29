import { Resource, type ResourceArgs, ResourceProvider } from "./_factories/resource";
import { encodeWithCodecs, isInvalidUuid } from "@usenullish/nullish-common";
import { ImportCardTransactionsService } from "@usenullish/nullish-engine/banking";
import { ApiSchema, CommonSchema, ErrorCode } from "@usenullish/nullish-schema/server";
import { bodyLimit } from "hono/body-limit";
import { defineActionWithRequestBodyRoute } from "./_factories/action-route-config";
import type { Response200 } from "../types/openapi";
import { errorResponse, toApiError } from "../_errors";
import { RATE_LIMITS, userRateLimitMiddleware } from "../middlewares/rate-limit";
import { withRest } from "../guards/rest";
import { withPermission } from "../guards/permission";

const actionRoute = defineActionWithRequestBodyRoute({
  path: "/banking/relations/{parentId}/card-transactions/import",
  spec: { tag: "Bank relations" },
  request: {
    params: {
      schema: CommonSchema.Params.RouteParentIdParamsSchema,
    },
    body: { schema: ApiSchema.BankRelationsCardImport.ImportCardTransactionsRequestSchema },
  },
  response: {
    body: { schema: ApiSchema.BankRelationsCardImport.ImportCardTransactionsResponseSchema },
    description:
      "Transactions of the credit card imported as bank movements, or only checked with dryRun",
  },
});

type ActionRoute = typeof actionRoute;

// The CSV file as text, or its transactions as JSON.
const MAX_BODY_SIZE = 4 * 1024 * 1024;

@ResourceProvider
export class BankRelationsCardImportHandlers extends Resource {
  private constructor(args: Omit<ResourceArgs, "paths">) {
    super({ paths: [actionRoute.path], ...args });
  }

  static create(args: Omit<ResourceArgs, "paths">): BankRelationsCardImportHandlers {
    return new this(args);
  }

  override useCustomMiddleware() {
    this.app.use(
      this._toHonoPath(actionRoute.path),
      userRateLimitMiddleware({ limit: RATE_LIMITS.statementsPreview }),
      bodyLimit({
        maxSize: MAX_BODY_SIZE,
        onError: (context) =>
          errorResponse({
            context,
            error: "The file is too large",
            code: ErrorCode.VALIDATION,
            status: 413,
          }),
      }),
    );
  }

  override register(): void {
    this.registerRoute({ route: actionRoute, handler: this.#defineImport });
  }

  #defineImport = withRest<ActionRoute>(
    withPermission<ActionRoute>(async ({ context, caller }) => {
      const {
        req,
        var: {
          db: { connection },
        },
      } = context;

      const parentId = context.req.param("parentId");

      if (isInvalidUuid(parentId)) {
        return errorResponse({
          context,
          error: "Bad Request",
          code: ErrorCode.VALIDATION,
          status: 400,
        });
      }

      const values = req.valid("json");

      const result = await ImportCardTransactionsService.create({
        db: connection,
        userId: caller.userId,
        bankRelationId: parentId,
      }).import(values);

      if (result.status === "error") {
        console.error(result.err);
        return errorResponse({
          context,
          ...toApiError({
            err: result.err,
            fallback: "Failed to import the card transactions",
          }),
        });
      }

      const build = (): Response200<ActionRoute> =>
        encodeWithCodecs({
          schema: ApiSchema.BankRelationsCardImport.ImportCardTransactionsResponseSchema,
          value: result.result,
        });

      return context.json(build(), 200);
    }),
  );
}
