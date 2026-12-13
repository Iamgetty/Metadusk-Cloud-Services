# MIS ↔ MIVC DII / MAS Machine Identity Integration Contract

**Status:** MIS token-verification contract is implemented. Cross-division provider integration is not connected and must not be guessed.  
**Identity-domain owner:** Metadusk Identity and Verification Center (MIVC), through Digital Identity Infrastructure (DII).  
**Authentication-system owner:** Metadusk Authentication System (MAS).  
**Infrastructure/operator:** Metadusk Cloud Services (MCS).  
**Consumer:** Metadusk Identity Storage (MIS).

## Ownership boundary

The Metadusk portfolio records DII as the identity and access-management domain within MIVC. DII owns identity authority, identity lifecycle, application/organisation registration, identity-to-tenant binding, roles, permissions and authorization policy.

MAS is a separate operating division for authentication mechanisms, authenticators, authentication sessions and token issuance/validation. Customer-owned external OIDC/OAuth identity providers may also be supported through an explicit contract.

MIS is a storage service. It verifies a signed access token and enforces its own record scopes. It does not authenticate end users or applications, issue tokens, create client secrets, register identity applications, decide identity trust or own the identity lifecycle.

**Important architecture reconciliation:** the MIVC DII repository currently contains OAuth/OIDC and token-related implementation, while the MAS charter assigns authentication and token issuance to MAS. This cross-division ownership boundary must be resolved through an approved ADR/contract before MIS integrates directly with either runtime. Do not assume that DII or MAS is the production issuer based only on repository contents.

## Responsibility split

| Responsibility | Owner |
|---|---|
| MCS organisation onboarding, MIS tenant provision, region, retention and quotas | MCS |
| Identity/application/organisation records and tenant/application binding | MIVC DII |
| Authentication mechanisms, client credentials, session/token issuance and revocation | MAS or approved customer IdP, subject to the DII/MAS ownership ADR |
| Identity roles, permissions and authorization policy | MIVC DII |
| Signed-token verification, tenant derivation and MIS record-scope enforcement | MIS |
| AWS infrastructure, storage, availability, backup and operations | MCS |

## MIS customer token contract

MIS currently supports a provider-neutral signed JWT verifier. An approved machine-to-machine issuer must provide:
- `iss`: exact configured `MIS_JWT_ISSUER`.
- `aud`: exact configured `MIS_JWT_AUDIENCE`.
- `sub`: registered client application subject.
- `tenant_id`: opaque MIS tenant identifier bound to the application by the trusted identity/authorization authority.
- `scope` or `scp`: space-delimited string or string array containing one or more of `mis.records.read`, `mis.records.write`.
- `exp`, `iat` and, where applicable, `nbf`.
- JWT header `kid` resolving to a public key in the configured HTTPS JWKS endpoint.

Accepted signature algorithms are RS256 and ES256 only. The verifier validates signature, issuer and audience and rejects invalid/missing tenant or subject claims. The configured issuer and JWKS URL must be approved by MCS security. Token lifetime, clock skew, JWKS cache/rotation overlap and revocation behavior must be agreed with the actual issuer.

MIS derives tenant identity only from the verified `tenant_id` claim. It never accepts tenant identity from a request body, query parameter or untrusted header.

## DII and issuer integration sequence

1. MCS reviews the organisation and provisions the MIS tenant in `PROVISIONING`.
2. A different MCS operator approves activation with assigned region, retention and quotas.
3. MIVC DII records the organisation/application relationship, binds the application to the approved MIS tenant and defines allowed MIS scopes.
4. MAS or the customer's approved OIDC issuer authenticates the machine application and issues a short-lived signed token carrying the DII-approved tenant binding and scopes.
5. MIS verifies the token using the approved issuer/JWKS configuration and derives the tenant from its signed claim.
6. DII updates or revokes the application/tenant authorization binding; MAS or the external issuer revokes credentials/tokens according to its contract. MIS denies new requests when the signed authorization is invalid or revoked according to the agreed revocation model.

No customer credential or token secret is delivered through MIS. DII owns identity/authorization metadata; MAS/approved IdP owns authentication secrets and token issuance.

## MCS internal control-plane token

The MCS-only listener uses a separate verifier and configuration:
- `MIS_MCS_JWKS_URL`
- `MIS_MCS_JWT_ISSUER`
- `MIS_MCS_JWT_AUDIENCE`

Its tokens must have a dedicated audience and the `mcs.mis.tenants.manage` scope. Tenant activation additionally requires `mcs.mis.tenants.approve`, and the approver must differ from the provisioning actor. Customer tokens must never be accepted by the internal listener.

## Required cross-division decisions

The decision record and approval checklist are tracked in [ADR 0001 — Customer Machine Identity Issuer Ownership](adr/0001-customer-machine-identity-issuer-ownership.md). Its status is proposed/pending; it is not an approved issuer selection.

Before integration, MCS/MIVC/MAS owners must approve:
- Whether MAS is the sole issuer for Metadusk machine applications or whether DII may issue specific OAuth/OIDC tokens under a delegated MAS architecture.
- Exact DII application/tenant-binding API or event contract and scope vocabulary.
- Token claims, issuer/audience, token lifetime, JWKS publication and rotation overlap.
- Client credential creation, delivery, rotation and emergency revocation owner.
- How DII authorization changes reach the issuer and how revocation is enforced by MIS.
- Audit event correlation and support ownership.
- Non-production conformance environment and test identities.

## Current repository evidence and limitation

- MIVC's repository contains a DII service implementation and service contracts, but its parent division charter places DII under MIVC and separates MAS authentication ownership.
- The MAS repository currently identifies itself as a repository foundation; its presence does not prove an operational issuer is available.
- No production DII/MAS integration endpoint, customer credential workflow or external issuer has been configured in MIS.
- The MIS implementation remains provider-neutral and accepts a configured issuer/JWKS. No credentials or AWS resources are created by this contract.

Do not invent DII/MAS endpoints or bind MIS to a particular issuer until the cross-division ADR is approved.
