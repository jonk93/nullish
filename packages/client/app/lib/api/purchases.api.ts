import { Api as AppApi } from "~/lib/api/_api";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import { assertNotEmptyString } from "@usenullish/nullish-common";
import { API_URL } from "~/env";
import { encodeJsonBody } from "~/lib/utils/json";
import type { ApiOrganizationsWritableArgs } from "~/lib/api/_organizations";
import type { ApiPurchasesGetByIdArgs } from "~/lib/api/_purchases";

type PurchaseResponse = Api["Purchases"]["Client"]["PurchaseResponse"];

export class ApiPurchases extends AppApi {
  static create(): ApiPurchases {
    const apiUrl = API_URL;

    assertNotEmptyString(apiUrl, "API_URL");

    return new this({ apiUrl });
  }

  searchOpen = async ({
    organizationId,
    search,
    offset,
    limit,
    signal,
  }: {
    organizationId: string;
    search: string;
    offset: number;
    limit: number;
    signal: AbortSignal;
  }) => {
    const params = new URLSearchParams({
      status: "open",
      limit: String(limit),
      offset: String(offset),
    });
    if (search.trim()) params.set("search", search.trim());
    const response = await fetch(
      `${this.apiUrl}/organizations/${organizationId}/billing/purchases?${params}`,
      { credentials: "include", signal },
    );
    if (!response.ok)
      return await this.throwError({ response, message: "Cannot search open purchases" });
    return ApiSchema.Purchases.GetPurchasesResponseSchema.parse(await response.json());
  };

  create = async ({
    orgId,
    body,
  }: ApiOrganizationsWritableArgs & {
    body: Api["Purchases"]["Client"]["CreatePurchaseBody"];
  }): Promise<PurchaseResponse> => {
    const response = await fetch(`${this.apiUrl}/organizations/${orgId}/billing/purchases`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: encodeJsonBody({ schema: ApiSchema.Purchases.CreatePurchaseRequestSchema, body }),
    });

    if (!response.ok) {
      return await this.throwError({
        response,
        message: `Cannot post /organizations/${orgId}/billing/purchases`,
      });
    }

    return ApiSchema.Purchases.PurchaseResponseSchema.parse(await response.json());
  };

  update = async ({
    id,
    body,
  }: ApiPurchasesGetByIdArgs & {
    body: Api["Purchases"]["Client"]["UpdatePurchaseBody"];
  }): Promise<PurchaseResponse> => {
    const response = await fetch(`${this.apiUrl}/billing/purchases/${id}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: encodeJsonBody({ schema: ApiSchema.Purchases.UpdatePurchaseRequestSchema, body }),
    });

    if (!response.ok) {
      return await this.throwError({ response, message: `Cannot patch /billing/purchases/${id}` });
    }

    return ApiSchema.Purchases.PurchaseResponseSchema.parse(await response.json());
  };

  void = async ({ id }: ApiPurchasesGetByIdArgs): Promise<PurchaseResponse> => {
    const response = await fetch(`${this.apiUrl}/billing/purchases/${id}/void`, {
      method: "POST",
      credentials: "include",
    });

    if (!response.ok) {
      return await this.throwError({
        response,
        message: `Cannot post /billing/purchases/${id}/void`,
      });
    }

    return ApiSchema.Purchases.PurchaseResponseSchema.parse(await response.json());
  };
}
