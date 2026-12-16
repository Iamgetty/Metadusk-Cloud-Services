# ADR 0001: Customer machine-identity issuer ownership for MIS

- **Status:** DECIDED — MAS is the issuer for Metadusk-owned machine applications; implementation contract and production qualification remain pending.
- **Decision clarified:** 2026-12-16
- **Decision owner:** Metadusk corporate owner.
- **Implementing divisions:** MIVC/DII, MAS and MCS.

## Context and ownership

MIS requires a trusted machine-to-machine access token carrying the application subject, MCS-provisioned MIS tenant binding and approved MIS scopes.

The corporate ownership boundary is:

- MIVC/DII owns identity authority, identity records and lifecycle, identity policy, application/organisation relationships, tenant binding and authorization/scope grants.
- MAS owns authentication mechanisms, authenticators, authentication sessions and token services.
- MCS operates MIS and validates service tokens against configured issuer, audience and JWKS.

## Decision

**Option A is selected for Metadusk-owned machine applications: MAS is the authoritative machine-token issuer.**

1. DII remains authoritative for application registration, organisation/application relationships, MIS tenant binding, roles, permissions and approved scope grants.
2. DII supplies a verified, versioned application-to-tenant/scope authorization hand-off to MAS.
3. MAS authenticates the registered machine application and issues a short-lived signed service token using approved signing and key-rotation controls.
4. MIS validates the MAS-issued token using its separately configured issuer, audience and JWKS settings.
5. The verified subject, tenant_id and scope/scp claims establish the service principal, tenant and permitted MIS operations. Request-body tenant IDs are only compared with the verified claim and never establish authorization.

Customer-owned applications may use a separately approved customer issuer after onboarding. That does not replace MAS for Metadusk-owned machine applications. Option B (DII as the issuer with delegated MAS signing) is not selected because it blurs the documented issuer boundary.

## Remaining implementation contract

The following remain required before activation:

- Versioned DII-to-MAS machine-client enrollment and application/tenant/scope authorization hand-off.
- MAS token issuance endpoint, client authentication method and response contract.
- Exact issuer/audience and required claims: iss, sub, aud, tenant_id, scope/scp, iat, nbf, exp, jti and kid.
- Signing-key custody, JWKS publication, rotation overlap and emergency compromise handling.
- Application disablement, tenant suspension, scope reduction and revocation propagation.
- Token refresh/renewal for DII's MIS client; no long-lived static bearer token.
- Audit correlation across DII authorization, MAS issuance and MIS validation.
- MCS private-network, monitoring, incident and support ownership.

## Required evidence

1. DII-to-MAS hand-off and token-client contracts are versioned and reviewed.
2. MAS issuer and JWKS are deployed in isolated non-production.
3. MCS security approves issuer, audience, JWKS, token lifetime, rotation, revocation and private-network requirements.
4. Tenant suspension and application/scope changes propagate to DII authorization and MAS issuance.
5. Positive, negative, cross-tenant, scope, expiry, key-rotation, revocation and issuer-outage tests pass.
6. Support and incident owners are named.

## Consequences while implementation is pending

- MIS remains provider-neutral; its generic JWT/JWKS verifier may be tested with synthetic issuers only.
- Do not hardcode DII or MAS URLs, issuer strings, audiences, production JWKS URLs or undocumented endpoints.
- Do not create or distribute machine credentials from MIS.
- The DII metadata route remains disabled unless a complete operation registry, MAS-backed authentication and live readiness are supplied.
- Ownership is decided; the DII-to-MAS API contract, real issuer/JWKS configuration and non-production conformance remain incomplete.
- This ADR does not authorize AWS provisioning, secret creation, deployment or production activation.
