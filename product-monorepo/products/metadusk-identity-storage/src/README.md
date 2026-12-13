# MIS source

- `types.ts` — domain and repository contracts.
- `validation.ts` — opaque identifier and prohibited-secret validation.
- `identity-record-service.ts` — tenant-scoped create/read/update/delete use cases.
- `dynamodb-identity-record-repository.ts` — conditional DynamoDB persistence adapter.
- `create-repository.ts` — environment-based adapter factory using the AWS SDK default credential chain.

The HTTP authentication layer must construct `AuthenticatedTenantContext` from validated machine credentials. Never construct it from request body, query parameters or an untrusted tenant header.

The API server/handler is not implemented yet. Do not expose the domain service directly to an untrusted network until authentication, scope enforcement, request parsing, rate limiting, audit events and error mapping are implemented.
