import { Resource, type ResourceArgs, ResourceProvider } from "./_factories/resource";
import { isInvalidUuid } from "@usenullish/nullish-common";
import { envFrankencoinIndexerUrl } from "@usenullish/nullish-env";
import { SyncWalletService } from "@usenullish/nullish-engine/banking";
import { ApiSchema, CommonSchema, ErrorCode } from "@usenullish/nullish-schema/server";
import { defineActionWithRequestBodyRoute } from "./_factories/action-route-config";
import type { Response200 } from "../types/openapi";
import { errorResponse, toApiError } from "../_errors";
import { RATE_LIMITS, userRateLimitMiddleware } from "../middlewares/rate-limit";
import { withRest } from "../guards/rest";
import { withPermission } from "../guards/permission";

const actionRoute = defineActionWithRequestBodyRoute({
  path: "/banking/relations/{parentId}/sync",
  spec: { tag: "Bank relations" },
  request: {
    params: {
      schema: CommonSchema.Params.RouteParentIdParamsSchema,
    },
    body: { schema: ApiSchema.BankRelationsSync.SyncBankRelationRequestSchema },
  },
  response: {
    body: { schema: ApiSchema.BankRelationsSync.SyncBankRelationResponseSchema },
    description: "Transfers of the wallet imported as bank movements",
  },
});

type ActionRoute = typeof actionRoute;

@ResourceProvider
export class BankRelationsSyncHandlers extends Resource {
  private constructor(args: Omit<ResourceArgs, "paths">) {
    super({ paths: [actionRoute.path], ...args });
  }

  static create(args: Omit<ResourceArgs, "paths">): BankRelationsSyncHandlers {
    return new this(args);
  }

  override useCustomMiddleware() {
    this.app.use(
      this._toHonoPath(actionRoute.path),
      userRateLimitMiddleware({ limit: RATE_LIMITS.walletSync }),
    );
  }

  override register(): void {
    this.registerRoute({ route: actionRoute, handler: this.#defineSync });
  }

  #defineSync = withRest<ActionRoute>(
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

      const result = await SyncWalletService.create({
        db: connection,
        userId: caller.userId,
        bankRelationId: parentId,
        indexerUrl: envFrankencoinIndexerUrl(),
      }).sync(values);

      if (result.status === "error") {
        console.error(result.err);
        return errorResponse({
          context,
          ...toApiError({
            err: result.err,
            fallback: "Failed to sync the wallet",
          }),
        });
      }

      const build = (): Response200<ActionRoute> => result.result;

      return context.json(build(), 200);
    }),
  );
}
