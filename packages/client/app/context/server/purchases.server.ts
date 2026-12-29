import { data, type LoaderFunctionArgs } from "react-router";
import { ServerLoader } from "~/context/server/_server";
import { PurchasesService } from "~/lib/services/purchases.services";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import type { Option } from "@usenullish/nullish-common";
import { PurchaseStatus } from "@usenullish/nullish-schema/db";

type Client = Api["Purchases"]["Client"];

export class PurchasesServer extends ServerLoader {
  #service = PurchasesService.create();

  private constructor(init: { context: string }) {
    super(init);
  }

  static create(): PurchasesServer {
    return new PurchasesServer({ context: "purchases" });
  }

  // What waits for a payment by default, the other purchases with ?status=.
  async listPurchases(args: LoaderFunctionArgs): Promise<Option<Client["GetPurchasesResponse"]>> {
    const { searchParams } = new URL(args.request.url);
    const status = searchParams.get("status") ?? PurchaseStatus.OPEN;
    const filters = ApiSchema.Purchases.GetPurchasesFiltersQuerySchema.safeParse({
      status: status === "all" ? undefined : status,
      search: searchParams.get("search")?.trim() || undefined,
      limit: searchParams.get("limit") ?? undefined,
      offset: searchParams.get("offset") ?? undefined,
    });
    if (!filters.success) throw data("Invalid filters", { status: 400 });

    return await this._loadNested({
      args,
      errorFallbackMsg: "Unexpected error while loading the purchases",
      loaderWithOrgIdFn: (params) => this.#service.list({ ...params, filters: filters.data }),
    });
  }

  async getPurchase(args: LoaderFunctionArgs): Promise<Option<Client["PurchaseResponse"]>> {
    return await this._loadNestedWithId({
      args,
      errorFallbackMsgs: {
        load: "Unexpected error while loading the purchase",
        missingId: "Missing purchase ID",
      },
      loaderWithIdsFn: this.#service.getById,
    });
  }

  async listMovementMatches(
    args: LoaderFunctionArgs,
  ): Promise<Option<Client["GetMovementMatchesResponse"]>> {
    return await this._loadNestedWithId({
      args,
      errorFallbackMsgs: {
        load: "Unexpected error while loading the payments of the purchase",
        missingId: "Missing purchase ID",
      },
      loaderWithIdsFn: this.#service.listMovementMatches,
    });
  }
}
