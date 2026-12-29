import { ApiSsr } from "~/lib/api/_api.ssr";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import type { Cookie } from "~/lib/schemas/cookie";
import { API_URL } from "~/env";
import { assertNotEmptyString, nonNullish } from "@usenullish/nullish-common";
import type { ApiOrganizationsGetByIdArgs } from "~/lib/api/_organizations";
import type { ApiPurchasesGetByIdArgs } from "~/lib/api/_purchases";

export class ApiPurchasesSsr extends ApiSsr {
  static create(args: { cookie: Cookie }): ApiPurchasesSsr {
    const apiUrl = API_URL;

    assertNotEmptyString(apiUrl, "API_URL");

    return new this({ apiUrl, ...args });
  }

  list = async ({
    orgId,
    filters: { status, paid } = {},
  }: ApiOrganizationsGetByIdArgs & {
    filters?: Api["Purchases"]["Client"]["GetPurchasesFilters"];
  }): Promise<Api["Purchases"]["Client"]["GetPurchasesResponse"]> => {
    const params = new URLSearchParams({
      ...(nonNullish(status) && { status }),
      ...(nonNullish(paid) && { paid: `${paid}` }),
    });

    const response = await fetch(
      `${this.apiUrl}/organizations/${orgId}/billing/purchases?${params}`,
      { headers: { ...this.cookieHeader() } },
    );

    if (!response.ok) {
      return await this.throwError({
        response,
        message: `Cannot get /organizations/${orgId}/billing/purchases`,
      });
    }

    return ApiSchema.Purchases.GetPurchasesResponseSchema.parse(await response.json());
  };

  getById = async ({
    id,
  }: ApiPurchasesGetByIdArgs): Promise<Api["Purchases"]["Client"]["PurchaseResponse"]> => {
    const response = await fetch(`${this.apiUrl}/billing/purchases/${id}`, {
      headers: { ...this.cookieHeader() },
    });

    if (!response.ok) {
      return await this.throwError({ response, message: `Cannot get /billing/purchases/${id}` });
    }

    return ApiSchema.Purchases.PurchaseResponseSchema.parse(await response.json());
  };

  listMovementMatches = async ({
    id,
  }: ApiPurchasesGetByIdArgs): Promise<
    Api["Purchases"]["Client"]["GetMovementMatchesResponse"]
  > => {
    const response = await fetch(`${this.apiUrl}/billing/purchases/${id}/movement-matches`, {
      headers: { ...this.cookieHeader() },
    });

    if (!response.ok) {
      return await this.throwError({
        response,
        message: `Cannot get /billing/purchases/${id}/movement-matches`,
      });
    }

    return ApiSchema.Purchases.GetMovementMatchesResponseSchema.parse(await response.json());
  };
}
