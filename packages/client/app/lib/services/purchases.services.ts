import type { Cookie } from "~/lib/schemas/cookie";
import { type Result, tryCatch } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import { ApiPurchasesSsr } from "~/lib/api/purchases.ssr.api";
import { ApiPurchases } from "~/lib/api/purchases.api";
import type {
  ApiOrganizationsGetByIdArgs,
  ApiOrganizationsWritableArgs,
} from "~/lib/api/_organizations";
import type { ApiPurchasesGetByIdArgs } from "~/lib/api/_purchases";
import { Service } from "./_services";

type Client = Api["Purchases"]["Client"];

export class PurchasesService extends Service {
  private constructor() {
    super();
  }

  static create(): PurchasesService {
    return new this();
  }

  list = async ({
    cookie,
    ...rest
  }: {
    cookie: Cookie;
    filters?: Client["GetPurchasesFilters"];
  } & ApiOrganizationsGetByIdArgs): Promise<Result<Client["GetPurchasesResponse"]>> => {
    return await tryCatch(async () => {
      return await ApiPurchasesSsr.create({ cookie }).list(rest);
    });
  };

  getById = async ({
    cookie,
    id,
  }: { cookie: Cookie } & ApiPurchasesGetByIdArgs): Promise<Result<Client["PurchaseResponse"]>> => {
    return await tryCatch(async () => {
      return await ApiPurchasesSsr.create({ cookie }).getById({ id });
    });
  };

  listMovementMatches = async ({
    cookie,
    id,
  }: { cookie: Cookie } & ApiPurchasesGetByIdArgs): Promise<
    Result<Client["GetMovementMatchesResponse"]>
  > => {
    return await tryCatch(async () => {
      return await ApiPurchasesSsr.create({ cookie }).listMovementMatches({ id });
    });
  };

  submit = async ({
    organizationId: orgId,
    purchase: body,
  }: {
    organizationId: ApiOrganizationsWritableArgs["orgId"];
    purchase: Client["CreatePurchaseBody"];
  }): Promise<Result<Client["PurchaseResponse"]>> => {
    return await tryCatch(async () => {
      return await ApiPurchases.create().create({ orgId, body });
    });
  };

  update = async ({
    purchaseId: id,
    values: body,
  }: {
    purchaseId: ApiPurchasesGetByIdArgs["id"];
    values: Client["UpdatePurchaseBody"];
  }): Promise<Result<Client["PurchaseResponse"]>> => {
    return await tryCatch(async () => {
      return await ApiPurchases.create().update({ id, body });
    });
  };

  void = async ({
    purchaseId: id,
  }: {
    purchaseId: ApiPurchasesGetByIdArgs["id"];
  }): Promise<Result<Client["PurchaseResponse"]>> => {
    return await tryCatch(async () => {
      return await ApiPurchases.create().void({ id });
    });
  };
}
