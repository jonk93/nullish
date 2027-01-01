import { expect, test } from "bun:test";
import { renderHtmlTemplate } from "../src/render";

test("custom invoice keeps an embedded logo, the amount due and the QR section", async () => {
  const logo = '<img alt="Example" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">';
  const template = `<header>${logo}[[ nullish.organization.name ]]</header>[[ nullish.invoice.payable ]][[ nullish.qrBill | raw ]]`;
  const qrBill = '<svg data-qr-bill="true"></svg>';
  const html = await renderHtmlTemplate({
    template,
    data: { nullish: { organization: { name: "Example" }, invoice: { payable: "CHF 1,812.00" }, qrBill } },
  });
  expect(html).toContain(logo);
  expect(html).toContain("CHF 1,812.00");
  expect(html).toContain(qrBill);
});
