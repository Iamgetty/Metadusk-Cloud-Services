# MIS API Operations

## Runtime requirements

- Node.js 24 or the supplied container image.
- A dedicated workload identity with short-lived AWS credentials from the AWS SDK default credential chain.
- DynamoDB table configured through `MIS_IDENTITY_RECORDS_TABLE`.
- An approved machine-to-machine identity issuer exposing a JWKS endpoint over HTTPS.

## Required environment

| Variable | Purpose |
|---|---|
| `MIS_IDENTITY_RECORDS_TABLE` | Exact DynamoDB table name |
| `AWS_REGION` | AWS region, initially `eu-north-1` |
| `MIS_JWKS_URL` | HTTPS JWKS endpoint used to verify signing keys |
| `MIS_JWT_ISSUER` | Exact expected JWT issuer |
| `MIS_JWT_AUDIENCE` | Expected API audience |
| `PORT` | HTTP listen port, default 8080 |
| `MIS_API_AUTOSTART` | Set to `true` for the customer API process entrypoint |\n| `MIS_MCS_JWKS_URL` | Separate HTTPS JWKS endpoint for MCS operator/workload tokens |\n| `MIS_MCS_JWT_ISSUER` | Exact expected MCS token issuer |\n| `MIS_MCS_JWT_AUDIENCE` | Dedicated MCS control-plane audience |

Do not place AWS access keys, signing private keys, client secrets or production tokens in environment files, container images or source control. Use a workload role and a managed secret/identity provider.

## JWT contract

The API accepts signed JWT bearer tokens verified against the configured remote JWKS. It restricts accepted algorithms to RS256 and ES256 and validates issuer, audience and signature. Required claims:

- `sub`: registered client application subject.
- `tenant_id`: opaque tenant identifier issued by the trusted identity provider.
- `scope` or `scp`: one or more scopes.

Supported scopes:
- `mis.records.read`
- `mis.records.write`

The API never trusts a tenant ID in a body, query parameter or client-controlled tenant header. The tenant comes only from the verified JWT.

## Local run

```sh
npm install
npm run typecheck
npm test
npm run build
cp .env.example .env
# Configure the issuer settings and AWS workload credentials securely.
npm start
```

## Container

```sh
docker build -t metadusk-mis-api .
docker run --rm -p 8080:8080 --env-file .env metadusk-mis-api
```

Production deployments should inject configuration from the platform's secret/configuration manager and attach a dedicated workload role. Do not bake `.env` into the image.

## API examples

Create a record:

```sh
curl -X POST "$MIS_API_URL/v1/identities/identity_0001/records" \
  -H "Authorization: Bearer $MIS_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"recordType":"CONTACT_PROFILE","schemaVersion":1,"data":{"displayName":"Example"}}'
```

Read a record:

```sh
curl "$MIS_API_URL/v1/identities/identity_0001/records/$MIS_RECORD_ID" \
  -H "Authorization: Bearer $MIS_ACCESS_TOKEN"
```

Updates and deletes require `If-Match` with the current integer record version. A stale version receives HTTP 409.

## Operational notes and limitations

- `/healthz` is an unauthenticated liveness endpoint and does not prove DynamoDB readiness.
- The current process-local IP rate limiter is a basic single-instance guard, not a distributed production quota system. Enforce production quotas at the API gateway/WAF or a shared rate-limit store.
- Audit events are structured JSON written to stdout; production log collection must forward and retain this stream with access controls and retention.
- No client credential issuance, tenant provisioning, API gateway, billing or production deployment is created by this code.
- Do not expose the API publicly until a production machine-identity issuer is configured, IAM is attached, distributed throttling and audit retention are enabled, and security tests are reviewed.


## Usage outbox worker primitive

The internal worker implementation is in `src/usage-outbox.ts`; `createUsageOutboxRepository()` constructs its DynamoDB repository using the same MIS table and AWS SDK workload credential chain. The runner is deliberately not started by the public API process.

MCS must provide:
- A complete, trusted tenant-ID inventory from the tenant control plane. The worker processes one tenant per bounded run and does not enumerate tenants or perform a table Scan.
- An approved downstream sink. The sink must durably deduplicate by the usage event's `eventId`; delivery is at-least-once.
- A scheduler/worker runtime with least-privilege `dynamodb:Query` and `dynamodb:UpdateItem` permissions on the exact MIS table ARN.
- Monitoring and an operator workflow to inspect and safely replay `DEAD_LETTER` events.

The runner uses conditional leases to prevent concurrent workers from owning the same event, reclaims expired leases, retries failures with exponential backoff and moves events to `DEAD_LETTER` after the configured maximum attempts (default 12). The current code supplies the worker primitive only: no scheduler, tenant inventory integration, sink, Lambda, queue or AWS resource is created.


## Separate MCS tenant control plane

The internal control-plane server is created with `createInternalControlPlaneServer()` and is deliberately not auto-started by the customer API entrypoint. It uses a separate MCS JWT verifier and the `mcs.mis.tenants.manage` scope. It provides tenant provision, metadata read and version-checked status-transition routes under `/internal/v1/tenants`.

Run it as a distinct service/listener behind private networking and MCS workload identity. Do not bind it to the customer-facing listener or expose it publicly. MCS must provide the dedicated token issuer/audience/JWKS configuration, private networking, audit sink/retention and operator review process. The code does not provision these infrastructure controls.
