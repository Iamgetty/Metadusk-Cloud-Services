# MIS Tests

Required suites: unit, repository integration, API contract, tenant isolation (including cross-tenant negative cases), authorization, conditional-write concurrency, retention/deletion, backup/restore and security regression.


The DynamoDB Local integration suite also verifies that the tenant-wide fixed-window rate limiter admits only the configured number of concurrent requests across independent calls, denies excess requests, and resets at the next window boundary. The HTTP API suite verifies that a limiter denial is returned as HTTP 429. This qualifies shared-counter behavior against DynamoDB Local; production multi-region behavior and account-level capacity/latency still require deployment qualification.
