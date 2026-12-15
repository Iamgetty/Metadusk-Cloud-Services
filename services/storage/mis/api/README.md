# MIS API

Reserved for the future MIS product API. Runtime, authorization integration, persistence adapters, migrations, observability and deployment configuration belong within this product boundary. No production service is implemented by this scaffold.


## DII metadata API implementation status

The v1 service implementation is being built in this directory:

- `metadata-operation-router.ts` provides authenticated, tenant-derived routing, per-operation scopes, bounded JSON input/output, no-store responses and recursive rejection of authentication-secret material.
- `dynamodb-metadata-repository.ts` provides server-constructed tenant partition keys, strongly consistent reads, conditional version writes, atomic one-time consumption and a transactional lifecycle/session-revocation/audit primitive.
- `../tests/metadata-operation-router.test.ts` and `../tests/dynamodb-metadata-repository.test.ts` cover the current service boundary and repository primitives.

This is an implementation foundation, not a deployable/qualified MIS service yet. The remaining service work includes the concrete metadata registries and per-operation schemas, authenticated service-principal verifier/key rotation, audit-chain receipt verification, idempotency request records, deletion/export and retention workflows, infrastructure/table schema, backup/restore and operational qualification. Operations without a registered handler return HTTP 501; they do not report success.

No AWS resources or billable infrastructure are created by this branch.
