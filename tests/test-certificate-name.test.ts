import { expect, test } from "bun:test";
import { certificateName } from "../lib/certificate-name";
import {
  CLOUDFLARE_ORIGIN, CLOUDFLARE_ORIGIN_CA, CLOUDFLARE_ORIGIN_ECC, MULTI_VALUED_RDN, SELF_SIGNED, ZEROSSL,
} from "./fixtures/certificates";

test.each([
  ["Cloudflare's origin CA", CLOUDFLARE_ORIGIN, "CF Origin"],
  ["Cloudflare's other spelling of itself", CLOUDFLARE_ORIGIN_ECC, "CF Origin"],
  ["an authority, by its organisation", ZEROSSL, "ZeroSSL"],
  ["an organisation beside other attributes", MULTI_VALUED_RDN, "Example Trust Services"],
  ["an issuer without an organisation", SELF_SIGNED, "shop.example.com"],
  ["the site's own certificate, not the chain below it", `${ZEROSSL}\n${CLOUDFLARE_ORIGIN_CA}`, "ZeroSSL"],
])("names %s", (_, pem, name) => {
  expect(certificateName(pem)).toBe(name);
});

test("what cannot be read has no name rather than a wrong one", () => {
  for (const text of ["", "-----BEGIN CERTIFICATE-----\nnot base64 !!\n-----END CERTIFICATE-----", ZEROSSL.slice(0, ZEROSSL.length / 2)]) {
    expect(certificateName(text)).toBe("");
  }
});
