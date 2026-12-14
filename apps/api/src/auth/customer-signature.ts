import { createHmac } from "node:crypto";
import { secretEqual } from "./secret-equal.js";

/** Signs the normalized email with the org identity secret. */
export function signCustomerEmail(identitySecret: string, email: string): string {
  return createHmac("sha256", identitySecret).update(email).digest("base64url");
}

export function customerSignatureMatches(
  identitySecret: string,
  email: string,
  signature: string,
): boolean {
  return secretEqual(signature, signCustomerEmail(identitySecret, email));
}
