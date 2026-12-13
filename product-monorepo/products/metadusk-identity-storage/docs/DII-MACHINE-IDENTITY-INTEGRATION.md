# MIS ↔ DII Machine Identity Integration Contract

**Status:** MIS-side token contract documented; DII endpoint/provider integration not yet connected.  
**Ownership:** DII owns application registration, credential lifecycle and token issuance. MIS only verifies access tokens.

## Responsibility boundary

DII (or another explicitly approved machine-identity issuer) is responsible for:
- Registering a customer application and binding it to one approved MIS tenant.
- Issuing, rotating and revoking client credentials.
- Issuing short-lived signed machine-to-machine access tokens.
- Publishing signing keys through an HTTPS JWKS endpoint.
- Enforcing application/tenant binding and allowed scopes.

MIS is responsible for:
- Verifying signature, issuer, audience, expiry/not-before and allowed signing algorithm.
- Deriving tenant identity only from the verified `tenant_id` claim.
- Enforcing `mis.records.read` and `mis.records.write`.
- Rejecting missing/invalid tenant and subject claims.
- Never accepting client-supplied tenant IDs as authorization context.

MIS must not generate, store, return or rotate customer client secrets, private signing keys, passwords, MFA seeds or recovery secrets.

## Customer token contract

The customer API verifier expects:
- `iss`: exact configured `MIS_JWT_ISSUER`.
- `aud`: exact configured `MIS_JWT_AUDIENCE`.
- `sub`: registered client application subject.
- `tenant_id`: opaque MIS tenant identifier assigned by MCS and bound to the DII application registration.
- `scope` or `scp`: space-delimited string or string array containing one or more of `mis.records.read`, `mis.records.write`.
- `exp`, `iat` and, where applicable, `nbf`.
- JWT header `kid` resolving to the active public key in the configured JWKS.

Accepted signature algorithms are RS256 and ES256 only. The JWKS endpoint must use HTTPS. The verifier uses a remote JWKS resolver with key caching/refresh behavior. DII must support key rotation with an overlap period sufficient for already-issued short-lived tokens to expire.

## MCS internal control-plane token

The MCS-only listener uses a separate verifier and separate configuration:
- `MIS_MCS_JWKS_URL`
- `MIS_MCS_JWT_ISSUER`
- `MIS_MCS_JWT_AUDIENCE`

Its tokens must have a dedicated audience and the `mcs.mis.tenants.manage` scope. Tenant activation additionally requires `mcs.mis.tenants.approve`, and the approver must differ from the provisioning actor. Customer tokens must never be accepted by the internal listener.

## Required integration sequence

1. MCS approves the organisation and creates the MIS tenant in `PROVISIONING`.
2. A different MCS approver reviews and activates the tenant with the assigned region, retention and quotas.
3. DII registers a machine application bound to the activated tenant and returns credentials through DII's own secure customer workflow.
4. DII issues a short-lived access token using the customer token contract above.
5. Customer calls MIS using the token; MIS derives tenant from the verified claim.
6. MCS/DII revokes the application credentials or disables the application when access must stop.

## Contract decisions still required from DII/MCS

- DII registration and tenant-binding API or event contract.
- Credential delivery, rotation, emergency revocation and support process.
- Exact token lifetime and JWKS cache/rotation overlap.
- Whether client applications may receive multiple record scopes or separate app registrations per integration.
- Audit event correlation and operator ownership.
- Contract tests against DII's real non-production issuer.

No DII API endpoint, credential store, customer secret workflow or external identity-provider integration is invented or implemented by this document.
