# ADR 0001: Customer machine-identity issuer ownership for MIS

- **Status:** DECIDED — MAS is the issuer for Metadusk-owned machine applications; implementation contract and production qualification remain pending.
- **Date opened:** 2026-12-13
- **Decision clarified:** 2026-12-16
- **Decision owners:** Metadusk corporate owner; MIVC/DII, MAS and MCS implement their assigned boundaries.
- **Affected product:** Metadusk Identity Storage (MIS)

## Context

MIS requires a trusted machine-to-machine access token. The token must carry an application subject, the MCS-provisioned MIS tenant binding and the approved MIS record scopes. MIS validates the token signature, issuer, audience, time claims and scopes; it does not authenticate applications, register credentials or decide identity authorization.

The corporate ownership boundary is explicit:

- MIVC/DII owns identity authority, identity records and lifecycle, identity policy, application/organisation relationships, tenant binding and authorization/scope grants.
- MAS owns authentication mechanisms, authenticators, authentication sessions and token services.
- MCS operates MIS and validates the service token against the configured issuer, audience and JWKS.

Repository implementation alone is not authority to change these ownership boundaries.

## Decision

**Option A is selected for Metadusk-owned machine applications: MAS is the authoritative machine-token issuer.**

1. DII remains authoritative for application registration, organisation/application relationships, MIS tenant binding, roles, permissions and approved scope grants.
2. DII supplies a verified, versioned application-to-tenant/scope authorization hand-off to MAS.
3. MAS authenticates the registered machine application and issues a short-lived signed service token using its approved signing and key-rotation controls.
4. MIS validates the MAS-issued token using its separately configured issuer, audience and JWKS settings.
5. The verified subject, tenant_id and scope/scp claims establish the service principal, tenant and permitted MIS operations. Request-body tenant IDs are only compared with the verified claim and never establish authorization.

An organisation may use its own approved machine-identity issuer for its own customer-managed applications under the separate customer-issuer onboarding path (Option C). That does not replace MAS as the issuer for Metadusk-owned machine applications.

Option B (DII as the legal/operational issuer with delegated MAS signing) is not selected because it blurs the documented issuer and authentication ownership boundary. It must not be introduced without a later explicit owner decision.

## Required implementation contract

The following details remain implementation work and must be agreed in a versioned DII↔MAS contract before activation:

- Machine-client enrollment and proof of possession.
- DII-signed or otherwise authenticated application/tenant/scope authorization hand-off to MAS.
- MAS token issuance endpoint, client authentication method and response contract.
- Exact issuer and audience values, token lifetime, clock-skew policy and required claims: iss, sub, aud, tenant_id, scope/scp, iat, nbf, exp, jti and kid.
- Signing-key custody, JWKS publication, rotation overlap and emergency compromise handling.
- Application disablement, tenant suspension, scope reduction and revocation propagation.
- Refresh/renewal behavior for DII's MIS client; no long-lived static bearer token.
- Audit correlation across DII authorization, MAS issuance and MIS request validation.
- MCS private-network, monitoring, incident and support ownership.

## Non-negotiable MIS contract

Regardless of customer issuer path:

- The issuer and audience are exact configured values.
- The subject identifies a registered client application.
- The tenant claim is an opaque tenant identifier bound by the trusted authority to the approved MIS tenant.
- The scope/scp claim contains only approved values such as mis.records.read and mis.records.write.
- Tokens are signed with an approved asymmetric algorithm; MIS currently allows RS256 and ES256.
- The issuer publishes an HTTPS JWKS endpoint with stable key IDs and a rotation overlap policy.
- Token expiry, not-before, clock skew, cache behavior, revocation and emergency key-compromise procedures are documented.
- MIS never accepts a tenant ID from a request body, query parameter or untrusted header.
- Customer tokens are never accepted by the separate MCS internal control-plane listener.
- No password, client secret, private signing key, refresh token or access token is stored in MIS.
- No static shared bearer secret is used as the production DII-to-MIS credential.

## Required evidence before activation

1. DII↔MAS authorization hand-off and token-client contracts are versioned and reviewed.
2. MAS issuer and JWKS are deployed in an isolated non-production environment.
3. MCS security approves issuer, audience, JWKS, token lifetime, rotation overlap, revocation and private-network requirements.
4. MCS tenant onboarding, suspension and deletion changes propagate to DII authorization and MAS token issuance.
5. Positive, negative, cross-tenant, scope, expiry, key-rotation, revocation and issuer-outage conformance tests pass.
6. Support and incident owners are named for compromised credentials, stale tenant bindings and issuer outage.

## Consequences while implementation is pending

- MIS remains provider-neutral; its generic JWT/JWKS verifier may be tested with synthetic issuers only.
- Do not hardcode DII or MAS URLs, issuer strings, audiences, production JWKS URLs or undocumented endpoints.
- Do not create or distribute machine credentials from MIS.
- The DII metadata route remains disabled unless a complete operation registry, MAS-backed authentication and live readiness are supplied.
- Stage 2.5 ownership is decided; the DII↔MAS API contract, real issuer/JWKS configuration and non-production conformance remain incomplete.
- This ADR does not authorize AWS provisioning, secret creation, deployment or production activation.

## Decision record

**Decision:** MAS is the issuer for Metadusk-owned machine applications; DII owns the application/tenant/scope authorization binding; MCS validates tokens and operates MIS.  
**Approver:** Metadusk corporate owner decision, aligned with the current MAS and MIVC division charters.  
**Implementation status:** Pending DII↔MAS contract, MAS issuer deployment, MCS security acceptance and live non-production qualification.
