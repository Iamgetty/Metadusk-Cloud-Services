# ADR 0001: Customer machine-identity issuer ownership for MIS

- **Status:** PROPOSED — decision required; not approved
- **Date opened:** 2026-12-13
- **Decision owners:** MIVC/DII, MAS and MCS
- **Affected product:** Metadusk Identity Storage (MIS)

## Context

MIS requires a trusted machine-to-machine access token. The token must carry an application subject, the MCS-provisioned MIS tenant binding and the approved MIS record scopes. MIS validates the token signature, issuer, audience, time claims and scopes; it does not authenticate applications, register credentials or decide identity authorization.

The current architecture documents a responsibility boundary but identifies conflicting evidence: the MIVC DII repository contains OAuth/OIDC and token-related implementation, while the MAS charter assigns authentication and token issuance to MAS. Repository implementation alone is not authority to select a production issuer.

No issuer, API endpoint, client-credential workflow, production JWKS URL or production audience is configured in MIS. This ADR must be approved before a direct provider integration is built.

## Decision required

Select the authoritative machine-token issuer and define how the DII-owned application/tenant authorization binding is conveyed to that issuer and then to MIS.

## Options

### A. MAS is the sole Metadusk machine-token issuer

- DII remains authoritative for application registration, organisation/application relationships, MIS tenant binding, roles, permissions and scope grants.
- MAS authenticates the registered machine application and issues the short-lived signed token.
- MAS obtains or validates the DII-approved tenant binding and scopes through an approved API/event/delegation contract.
- MIS trusts only the approved MAS issuer and its published JWKS for Metadusk machine applications.

**Requires:** an approved DII-to-MAS authorization hand-off, issuer contract, revocation propagation and audit correlation.

### B. DII issues application access tokens under delegated MAS authentication

- DII remains authoritative for identity/application/tenant relationships and authorization.
- MAS supplies the authentication mechanism and token-signing/issuance capability under an explicitly delegated architecture.
- The parties must define which system is the legal and operational issuer, which issuer claim is used, who operates signing keys and who handles revocation.

**Requires:** an approved delegation model, signing-key custody/rotation rules, issuer metadata and operational ownership.

### C. External customer OIDC/OAuth issuer

- An organisation may use its own approved machine-identity provider.
- DII (or another approved authority) supplies the verified application-to-MIS-tenant binding and allowed scopes.
- MCS approves each issuer registration and MIS validates only the configured issuer/JWKS/audience tuple.

**Requires:** issuer onboarding, tenant-binding attestation, key rotation, revocation and support controls. This option does not replace the Metadusk internal issuer decision for Metadusk-owned machine applications.

## Non-negotiable MIS contract

Regardless of the selected option:

- The issuer and audience are exact configured values.
- The subject identifies a registered client application.
- The tenant_id claim is an opaque tenant identifier bound by the trusted authority to the approved MIS tenant.
- The scope/scp claim contains only approved values such as mis.records.read and mis.records.write.
- Tokens are signed with an approved asymmetric algorithm; MIS currently allows RS256 and ES256.
- The issuer publishes an HTTPS JWKS endpoint with stable key IDs and a rotation overlap policy.
- Token expiry, not-before, clock skew, cache behavior, revocation and emergency key compromise procedures are documented.
- MIS never accepts a tenant ID from a request body, query parameter or untrusted header.
- Customer tokens are never accepted by the separate MCS internal control-plane listener.
- No password, client secret, private signing key, refresh token or access token is stored in MIS.

## Required approvals and evidence

The ADR is not approved until all of the following are recorded:

1. MIVC/DII owner confirms the authoritative application/organisation/tenant binding and scope-grant interface.
2. MAS owner confirms whether it is the issuer or delegated issuer, plus signing-key and revocation ownership.
3. MCS security approves issuer, audience, JWKS, token lifetime, rotation overlap and private-network requirements.
4. MCS product/operations confirms tenant onboarding, suspension and deletion propagation to application authorization.
5. A non-production environment supplies test applications and tenants for positive, negative, expiry, rotation and revocation conformance tests.
6. Support and incident owners are named for compromised credentials, stale tenant bindings and issuer outage.

## Consequences while pending

- MIS remains provider-neutral and its generic JWT/JWKS verifier may be tested with synthetic issuers.
- Do not hardcode DII or MAS URLs, issuer strings, audiences, scopes beyond the MIS API contract, or undocumented endpoints.
- Do not create or distribute machine credentials from MIS.
- Stage 2.5 remains incomplete until the ADR is approved and a real non-production integration passes.
- This ADR does not authorize AWS provisioning, secret creation, deployment or production activation.

## Decision record

**Decision:** Pending.  
**Approver(s):** Pending MIVC/DII, MAS and MCS sign-off.  
**Evidence/links:** To be added after the approved contract and non-production conformance run exist.
