import test from "node:test";
import assert from "node:assert/strict";
import { authenticateBearer, AuthenticationError, tenantContextFromClaims } from "../src/auth.js";
import type { JWTPayload } from "jose";

test("maps trusted JWT tenant, subject and scopes into tenant context", () => {
  const context = tenantContextFromClaims({
    sub: "client_app_01",
    tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    scope: "mis.records.read mis.records.write",
  } as JWTPayload);
  assert.deepEqual(context, {
    tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    subjectId: "client_app_01",
    scopes: ["mis.records.read", "mis.records.write"],
  });
});

test("rejects tokens without a tenant claim", () => {
  assert.throws(() => tenantContextFromClaims({
    sub: "client_app_01",
    scope: "mis.records.read",
  } as JWTPayload), AuthenticationError);
});

test("requires bearer authorization and delegates cryptographic verification", async () => {
  const verify = async (token: string) => {
    assert.equal(token, "signed-test-token");
    return { sub: "client_app_01", tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", scope: "mis.records.read" } as JWTPayload;
  };
  const context = await authenticateBearer("Bearer signed-test-token", verify);
  assert.equal(context.tenantId, "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  await assert.rejects(authenticateBearer(undefined, verify), AuthenticationError);
});

test("normalizes all verifier failures to unauthenticated", async () => {
  await assert.rejects(
    authenticateBearer("Bearer invalid", async () => { throw new Error("signature invalid"); }),
    AuthenticationError,
  );
});


test("rejects tenant identifiers outside the provisioned MIS tenant namespace", () => {
  assert.throws(() => tenantContextFromClaims({
    sub: "client_app_01",
    tenant_id: "tenant_0001",
    scope: "mis.records.read",
  } as JWTPayload), AuthenticationError);
});
