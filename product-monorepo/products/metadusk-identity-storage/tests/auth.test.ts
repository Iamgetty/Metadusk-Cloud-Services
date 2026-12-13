import test from "node:test";
import assert from "node:assert/strict";
import { authenticateBearer, AuthenticationError, tenantContextFromClaims } from "../src/auth.js";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { createJwtVerifier } from "../src/auth.js";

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

test("cryptographically verifies RS256 JWT issuer, audience, expiry and JWKS key rotation", async (t) => {
  const issuer = "https://issuer.example.test/";
  const audience = "metadusk-mis-test";
  const jwksUrl = "https://issuer.example.test/.well-known/jwks.json";
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    url: process.env.MIS_JWKS_URL,
    issuer: process.env.MIS_JWT_ISSUER,
    audience: process.env.MIS_JWT_AUDIENCE,
  };
  const first = await generateKeyPair("RS256");
  const second = await generateKeyPair("RS256");
  const firstJwk = await exportJWK(first.publicKey) as JWK;
  const secondJwk = await exportJWK(second.publicKey) as JWK;
  firstJwk.kid = "key-one";
  firstJwk.alg = "RS256";
  secondJwk.kid = "key-two";
  secondJwk.alg = "RS256";
  let keys: JWK[] = [firstJwk];
  let fetchCount = 0;
  process.env.MIS_JWKS_URL = jwksUrl;
  process.env.MIS_JWT_ISSUER = issuer;
  process.env.MIS_JWT_AUDIENCE = audience;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== jwksUrl) return originalFetch(input, init);
    fetchCount += 1;
    return new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalEnv.url === undefined) delete process.env.MIS_JWKS_URL;
    else process.env.MIS_JWKS_URL = originalEnv.url;
    if (originalEnv.issuer === undefined) delete process.env.MIS_JWT_ISSUER;
    else process.env.MIS_JWT_ISSUER = originalEnv.issuer;
    if (originalEnv.audience === undefined) delete process.env.MIS_JWT_AUDIENCE;
    else process.env.MIS_JWT_AUDIENCE = originalEnv.audience;
  });

  const verifier = createJwtVerifier({ jwksCooldownDuration: 0 });
  const token = async (key: typeof first, kid: string, aud = audience, expires = "5m") =>
    new SignJWT({
      tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      scope: "mis.records.read",
    })
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuer(issuer)
      .setAudience(aud)
      .setSubject("client_app_01")
      .setIssuedAt()
      .setExpirationTime(expires)
      .sign(key.privateKey);

  const claims = await verifier(await token(first, "key-one"));
  assert.equal(claims.sub, "client_app_01");
  const noExpiryToken = await new SignJWT({
    tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    scope: "mis.records.read",
  })
    .setProtectedHeader({ alg: "RS256", kid: "key-one" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject("client_app_01")
    .setIssuedAt()
    .sign(first.privateKey);
  await assert.rejects(verifier(noExpiryToken), /exp/);
  assert.equal(claims.tenant_id, "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

  keys = [firstJwk, secondJwk];
  const rotatedClaims = await verifier(await token(second, "key-two"));
  assert.equal(rotatedClaims.sub, "client_app_01");
  assert.ok(fetchCount >= 2, "unknown key ID must trigger JWKS refresh");

  await assert.rejects(verifier(await token(first, "key-one", "wrong-audience")));
  await assert.rejects(verifier(await token(first, "key-one", audience, "-10s")));
});
