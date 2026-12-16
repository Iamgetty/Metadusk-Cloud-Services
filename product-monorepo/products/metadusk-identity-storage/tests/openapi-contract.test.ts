import test from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { readFile } from "node:fs/promises";

const openapi = await readFile(new URL("../api/openapi.yaml", import.meta.url), "utf8");
const server = await readFile(new URL("../src/api-server.ts", import.meta.url), "utf8");
const mcsOpenapi = await readFile(new URL("../docs/MCS-INTERNAL-CONTROL-PLANE-OPENAPI.yaml", import.meta.url), "utf8");
const internalServer = await readFile(new URL("../src/internal-control-plane-server.ts", import.meta.url), "utf8");

const operations = [
  { path: "/healthz", method: "get", id: "healthCheck", route: /request\.method === "GET" && request\.url === "\/healthz"/ },
  { path: "/v1/identities/{identityId}/records", method: "get", id: "listIdentityRecords", route: /request\.method === "GET" && !recordId/ },
  { path: "/v1/identities/{identityId}/records", method: "post", id: "createIdentityRecord", route: /request\.method === "POST" && !recordId/ },
  { path: "/v1/identities/{identityId}/records/{recordId}", method: "get", id: "getIdentityRecord", route: /request\.method === "GET" && recordId/ },
  { path: "/v1/identities/{identityId}/records/{recordId}", method: "put", id: "updateIdentityRecord", route: /request\.method === "PUT" && recordId/ },
  { path: "/v1/identities/{identityId}/records/{recordId}", method: "delete", id: "deleteIdentityRecord", route: /request\.method === "DELETE" && recordId/ },
  { path: "/v1/identities/{identityId}/records/{recordId}/restore", method: "post", id: "requestIdentityRecordRestore", route: /request\.method === "POST" && restoreRequestMatch/ },
  { path: "/v1/restores/{restoreId}", method: "get", id: "getIdentityRecordRestoreStatus", route: /request\.method === "GET" && restoreStatusMatch/ },
];

test("OpenAPI operations are unique, documented and implemented by the HTTP server", () => {
  assert.match(openapi, /^openapi: 3\.1\.0$/m);
  assert.match(openapi, /^security:\s*\n\s+- bearerAuth:/m);
  const operationIds = [...openapi.matchAll(/^\s+operationId:\s*([A-Za-z0-9_]+)/gm)].map((match) => match[1]);
  assert.equal(new Set(operationIds).size, operationIds.length, "OpenAPI operationId values must be unique");

  for (const operation of operations) {
    const pathBlock = openapi.split(`  ${operation.path}:\n`)[1];
    assert.ok(pathBlock, `OpenAPI path is missing: ${operation.path}`);
    const nextPath = pathBlock.search(/^  \/[A-Za-z{]/m);
    const block = nextPath < 0 ? pathBlock : pathBlock.slice(0, nextPath);
    assert.match(block, new RegExp(`^    ${operation.method}:\\n`, "m"), `OpenAPI method missing: ${operation.method.toUpperCase()} ${operation.path}`);
    assert.match(block, new RegExp(`operationId: ${operation.id}\\b`));
    if (operation.id !== "healthCheck") {
      assert.match(block, /'400':/, `Operation must document invalid request identifiers: ${operation.id}`);
      assert.match(block, /'401':/, `Authenticated operation must document 401: ${operation.id}`);
      assert.match(block, /'429':/, `Operation must document rate/quota limiting: ${operation.id}`);
    }
    assert.match(server, operation.route, `HTTP handler missing for ${operation.id}`);
  }
});

test("private MCS OpenAPI documents the authenticated usage scheduler invocation boundary", () => {
  const document = parse(mcsOpenapi) as {
    security?: Array<Record<string, string[]>>;
    paths?: Record<string, {
      post?: {
        operationId?: string;
        description?: string;
        requestBody?: {
          required?: boolean;
          content?: Record<string, { schema?: { type?: string; additionalProperties?: boolean; properties?: Record<string, unknown> } }>;
        };
        responses?: Record<string, unknown>;
      };
    }>;
  };
  assert.deepEqual(document.security, [{ mcsBearer: [] }]);
  const operation = document.paths?.["/internal/v1/usage-outbox/scheduler/run"]?.post;
  assert.ok(operation);
  assert.equal(operation.operationId, "runUsageOutboxScheduler");
  assert.match(operation.description ?? "", /mcs\.mis\.usage\.scheduler\.invoke/);
  assert.equal(operation.requestBody?.required, true);
  const body = operation.requestBody?.content?.["application/json"]?.schema;
  assert.equal(body?.type, "object");
  assert.equal(body?.additionalProperties, false);
  assert.deepEqual(body?.properties, {});
  for (const code of ["200", "400", "401", "403", "500", "503"]) {
    assert.ok(operation.responses?.[code], `Scheduler operation must document HTTP ${code}`);
  }
  assert.match(internalServer, /url\.pathname === "\/internal\/v1\/usage-outbox\/scheduler\/run" && request\.method === "POST"/);
});

test("OpenAPI path parameters are declared as required path parameters", () => {
  const lines = openapi.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const pathMatch = lines[index]!.match(/^  (\/[^:]+):$/);
    if (!pathMatch) continue;
    const route = pathMatch[1]!;
    const block: string[] = [];
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (/^  \/[^:]+:$/.test(lines[cursor]!) || /^components:$/.test(lines[cursor]!)) break;
      block.push(lines[cursor]!);
    }
    const parameters = [...route.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!);
    for (const parameter of parameters) {
      const parameterIndex = block.findIndex((line) => line.trim() === `name: ${parameter}`);
      assert.notEqual(parameterIndex, -1, `${route} must declare path parameter ${parameter}`);
      assert.equal(block[parameterIndex - 1]?.trim(), "- in: path", `${parameter} must be declared as a path parameter`);
      assert.equal(block[parameterIndex + 1]?.trim(), "required: true", `${parameter} must be required`);
    }
  }
});

test("every documented operation has a success response and valid response codes", () => {
  for (const operation of operations) {
    const pathBlock = openapi.split(`  ${operation.path}:\n`)[1];
    assert.ok(pathBlock, `OpenAPI path is missing: ${operation.path}`);
    const nextPath = pathBlock.search(/^  \/[A-Za-z{]/m);
    const block = nextPath < 0 ? pathBlock : pathBlock.slice(0, nextPath);
    const methodBlock = block.split(new RegExp(`^    ${operation.method}:\\n`, "m"))[1];
    assert.ok(methodBlock, `OpenAPI method is missing: ${operation.id}`);
    const nextMethod = methodBlock.search(/^    (get|post|put|delete):/m);
    const operationBlock = nextMethod < 0 ? methodBlock : methodBlock.slice(0, nextMethod);
    const responseCodes = [...operationBlock.matchAll(/^        '(\d{3})':/gm)].map((match) => match[1]!);
    assert.ok(responseCodes.some((code) => code.startsWith("2")), `${operation.id} must document a 2xx response`);
    for (const code of responseCodes) assert.match(code, /^[1-5]\d\d$/, `${operation.id} has invalid response code ${code}`);
  }
});


type OpenApiParameter = {
  name: string;
  in: string;
  required?: boolean;
  schema?: { type?: string; minLength?: number; maxLength?: number; pattern?: string };
};

type OpenApiOperation = {
  operationId?: string;
  parameters?: OpenApiParameter[];
  responses?: Record<string, unknown>;
  security?: Array<Record<string, string[]>>;
  requestBody?: {
    required?: boolean;
    content?: Record<string, { schema?: { $ref?: string } }>;
  };
};

type OpenApiPathItem = {
  parameters?: OpenApiParameter[];
  get?: OpenApiOperation;
  post?: OpenApiOperation;
  put?: OpenApiOperation;
  delete?: OpenApiOperation;
};

type OpenApiDocument = {
  openapi?: string;
  security?: Array<Record<string, string[]>>;
  paths?: Record<string, OpenApiPathItem>;
  components?: {
    securitySchemes?: Record<string, { type?: string; scheme?: string }>;
    schemas?: Record<string, unknown>;
  };
};

test("OpenAPI YAML parses and every operation has structurally valid request and response contracts", () => {
  const document = parse(openapi) as OpenApiDocument;
  assert.equal(document.openapi, "3.1.0");
  assert.ok(document.paths);
  assert.deepEqual(document.security, [{ bearerAuth: [] }]);
  assert.equal(document.components?.securitySchemes?.bearerAuth?.type, "http");
  assert.equal(document.components?.securitySchemes?.bearerAuth?.scheme, "bearer");

  for (const expected of operations) {
    const pathItem: OpenApiPathItem | undefined = document.paths?.[expected.path];
    assert.ok(pathItem, `Missing parsed OpenAPI path ${expected.path}`);
    const operation: OpenApiOperation | undefined = pathItem[expected.method as "get" | "post" | "put" | "delete"];
    assert.ok(operation, `Missing parsed operation ${expected.method.toUpperCase()} ${expected.path}`);
    assert.equal(operation.operationId, expected.id);

    const pathParameters: OpenApiParameter[] = [
      ...(pathItem.parameters ?? []),
      ...(operation.parameters ?? []),
    ];
    for (const [, name] of expected.path.matchAll(/\{([^}]+)\}/g)) {
      const parameter: OpenApiParameter | undefined = pathParameters.find((candidate: OpenApiParameter) => candidate.name === name && candidate.in === "path");
      assert.ok(parameter, `${expected.path} is missing path parameter ${name}`);
      assert.equal(parameter.required, true);
    }

    const responseCodes = Object.keys(operation.responses ?? {});
    assert.ok(responseCodes.some((code) => code.startsWith("2")), `${expected.id} needs a success response`);
    for (const code of responseCodes) assert.match(code, /^[1-5]\d\d$/, `${expected.id} has invalid response code ${code}`);

    if (expected.id !== "healthCheck") {
      assert.ok(responseCodes.includes("400"), `${expected.id} must document invalid request identifiers`);
      assert.ok(responseCodes.includes("401"), `${expected.id} must document authentication failure`);
      assert.ok(responseCodes.includes("429"), `${expected.id} must document rate/quota denial`);
    }

    if (expected.id === "healthCheck") {
      assert.deepEqual(pathItem.get?.security, []);
    }
  }

  const restorePath = document.paths?.["/v1/identities/{identityId}/records/{recordId}/restore"];
  const restoreRequestId = restorePath?.parameters?.find((parameter) => parameter.name === "X-Request-ID");
  assert.equal(restoreRequestId?.in, "header");
  assert.equal(restoreRequestId?.required, true);

  const recordPath = document.paths?.["/v1/identities/{identityId}/records/{recordId}"];
  for (const method of ["put", "delete"] as const) {
    const ifMatch = recordPath?.[method]?.parameters?.find((parameter) => parameter.name === "If-Match");
    assert.equal(ifMatch?.in, "header");
    assert.equal(ifMatch?.required, true);
  }

  for (const operation of [
    document.paths?.["/v1/identities/{identityId}/records"]?.post,
    document.paths?.["/v1/identities/{identityId}/records/{recordId}"]?.put,
    restorePath?.post,
  ]) {
    assert.equal(operation?.requestBody?.required, true);
    const ref = operation?.requestBody?.content?.["application/json"]?.schema?.$ref;
    assert.ok(ref?.startsWith("#/components/schemas/"), "JSON request body must reference a component schema");
    const schemaName = ref?.split("/").at(-1);
    assert.ok(schemaName && document.components?.schemas?.[schemaName], `Unresolved request schema reference: ${ref}`);
  }

  const identityInput = document.components?.schemas?.IdentityRecordInput as {
    additionalProperties?: boolean;
    required?: string[];
    properties?: Record<string, unknown>;
  };
  assert.equal(identityInput.additionalProperties, false);
  assert.deepEqual(identityInput.required, ["recordType", "schemaVersion", "data"]);
  assert.deepEqual(Object.keys(identityInput.properties ?? {}).sort(), ["data", "recordType", "schemaVersion"]);
});
