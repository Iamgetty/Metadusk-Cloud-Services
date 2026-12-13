import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const openapi = await readFile(new URL("../api/openapi.yaml", import.meta.url), "utf8");
const server = await readFile(new URL("../src/api-server.ts", import.meta.url), "utf8");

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
