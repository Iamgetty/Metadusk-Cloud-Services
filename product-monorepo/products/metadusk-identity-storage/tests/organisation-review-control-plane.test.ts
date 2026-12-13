import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createMisInternalControlPlaneServer } from "../src/internal-control-plane-server.js";
import {
  DynamoDbOrganisationReviewRepository,
  OrganisationReviewAuthorizationError,
  OrganisationReviewConflictError,
  OrganisationReviewService,
  type OrganisationReviewCase,
  type OrganisationReviewRepository,
} from "../src/organisation-review-control-plane.js";

class MemoryReviewRepository implements OrganisationReviewRepository {
  readonly cases = new Map<string, OrganisationReviewCase>();
  readonly decisions: OrganisationReviewCase[] = [];
  readonly tenants = new Map<string, unknown>();
  async create(review: OrganisationReviewCase) {
    if (this.cases.has(review.reviewCaseId)) throw new OrganisationReviewConflictError();
    this.cases.set(review.reviewCaseId, review);
  }
  async get(id: string) { return this.cases.get(id) ?? null; }
  async resubmit(review: OrganisationReviewCase, expectedVersion: number) {
    if (this.cases.get(review.reviewCaseId)?.version !== expectedVersion) throw new OrganisationReviewConflictError();
    this.cases.set(review.reviewCaseId, review);
  }
  async provisionTenant(review: OrganisationReviewCase, expectedVersion: number, tenant: import("../src/tenant-control-plane.js").TenantMetadata) {
    if (this.cases.get(review.reviewCaseId)?.version !== expectedVersion || this.tenants.has(tenant.tenantId)) {
      throw new OrganisationReviewConflictError();
    }
    this.cases.set(review.reviewCaseId, review);
    this.tenants.set(tenant.tenantId, tenant);
  }
  async decide(review: OrganisationReviewCase, expectedVersion: number) {
    if (this.cases.get(review.reviewCaseId)?.version !== expectedVersion) throw new OrganisationReviewConflictError();
    this.cases.set(review.reviewCaseId, review);
    this.decisions.push(review);
  }
}

const submitter = { actorId: "mcs_intake_01", scopes: ["mcs.mis.organisations.review"] };
const approver = { actorId: "mcs_approver_02", scopes: ["mcs.mis.organisations.approve"] };
const intake = {
  organisationName: "Example Organisation",
  legalEntityReference: "legal-case-2026-001",
  accountableContactReference: "contact-record-001",
  servicePurpose: "Store approved organisation identity metadata for account lifecycle workflows.",
  permittedDataCategories: ["ORGANISATION_PROFILE", "ACCOUNT_STATUS"],
  residencyRequirement: "EU region required by customer contract",
  crossBorderRestrictions: "No transfer outside approved residency boundary",
  retentionRequirement: "Retain for the customer-approved period",
  legalHoldExpectations: "Escalate any legal hold to MCS privacy owner",
  expectedMonthlyRecords: 5000,
  expectedMonthlyRequests: 25000,
  requestedScopes: ["mis.records.read", "mis.records.write"],
  evidenceReferences: ["mcs-evidence://case/001", "mcs-legal://entity/001"],
};
const configuration = {
  region: "eu-north-1",
  retentionDays: 365,
  storageLimitBytes: 10_000_000,
  monthlyRequestLimit: 50_000,
  approvedScopes: ["mis.records.read"],
};

test("submits an organisation review without copying documents or credentials into MIS", async () => {
  const repository = new MemoryReviewRepository();
  const service = new OrganisationReviewService(repository, () => new Date("2026-12-13T00:00:00.000Z"), () => "a".repeat(32));
  const review = await service.submit(submitter, intake);
  assert.equal(review.reviewCaseId, "orgrev_" + "a".repeat(32));
  assert.equal(review.status, "IN_REVIEW");
  assert.equal(review.version, 1);
  assert.deepEqual(review.intake.evidenceReferences, intake.evidenceReferences);
  assert.equal("documentBytes" in review, false);
  assert.equal("clientSecret" in review, false);
});

test("requires the organisation review scope and validates intake fields", async () => {
  const service = new OrganisationReviewService(new MemoryReviewRepository());
  await assert.rejects(service.submit({ actorId: "customer", scopes: ["mis.records.write"] }, intake), OrganisationReviewAuthorizationError);
  await assert.rejects(service.submit(submitter, { ...intake, permittedDataCategories: [] }));
  await assert.rejects(service.submit(submitter, { ...intake, expectedMonthlyRequests: -1 }));
});

test("requires independent approval and persists only explicitly approved configuration", async () => {
  const repository = new MemoryReviewRepository();
  const service = new OrganisationReviewService(repository, () => new Date("2026-12-13T00:00:00.000Z"), () => "b".repeat(32));
  const review = await service.submit(submitter, intake);
  await assert.rejects(
    service.decide({ actorId: submitter.actorId, scopes: ["mcs.mis.organisations.approve"] },
      review.reviewCaseId, 1, "APPROVED", "Self approval", configuration),
    OrganisationReviewAuthorizationError,
  );
  const approved = await service.decide(approver, review.reviewCaseId, 1, "APPROVED", "Approved after independent review.", configuration);
  assert.equal(approved.status, "APPROVED");
  assert.equal(approved.version, 2);
  assert.equal(approved.decisionBy, approver.actorId);
  assert.deepEqual(approved.approvedConfiguration, configuration);
  await assert.rejects(service.decide(approver, review.reviewCaseId, 1, "REJECTED", "Stale decision"), OrganisationReviewConflictError);
});

test("provisions a PROVISIONING tenant from the approved configuration", async () => {
  const repository = new MemoryReviewRepository();
  const service = new OrganisationReviewService(repository, () => new Date("2026-12-13T00:00:00.000Z"), () => "9".repeat(32));
  const review = await service.submit(submitter, intake);
  const approved = await service.decide(approver, review.reviewCaseId, 1, "APPROVED", "Approved", configuration);
  const provisioner = { actorId: "mcs_tenant_operator", scopes: ["mcs.mis.tenants.manage"] };
  const result = await service.provisionApproved(provisioner, review.reviewCaseId, approved.version);
  assert.equal(result.tenant.tenantId, "tnt_" + "9".repeat(32));
  assert.equal(result.tenant.status, "PROVISIONING");
  assert.equal(result.tenant.region, configuration.region);
  assert.equal(result.tenant.retentionDays, configuration.retentionDays);
  assert.equal(result.tenant.storageLimitBytes, configuration.storageLimitBytes);
  assert.equal(result.tenant.monthlyRequestLimit, configuration.monthlyRequestLimit);
  assert.equal(result.review.status, "PROVISIONED");
  assert.equal(result.review.tenantId, result.tenant.tenantId);
  await assert.rejects(service.provisionApproved(provisioner, review.reviewCaseId, approved.version), OrganisationReviewConflictError);
});

test("allows an information-requested case to be resubmitted with a new version", async () => {
  const repository = new MemoryReviewRepository();
  const service = new OrganisationReviewService(repository, () => new Date("2026-12-13T00:00:00.000Z"), () => "f".repeat(32));
  const review = await service.submit(submitter, intake);
  const needsInfo = await service.decide(approver, review.reviewCaseId, 1, "NEEDS_INFORMATION", "Please clarify residency.");
  assert.equal(needsInfo.status, "NEEDS_INFORMATION");
  const revised = await service.resubmit(submitter, review.reviewCaseId, 2, {
    ...intake, residencyRequirement: "EU only, no cross-border transfer.",
  });
  assert.equal(revised.status, "IN_REVIEW");
  assert.equal(revised.version, 3);
  assert.equal(revised.intake.residencyRequirement, "EU only, no cross-border transfer.");
  await assert.rejects(service.resubmit(submitter, review.reviewCaseId, 2, intake), OrganisationReviewConflictError);
});

test("does not allow approval to expand requested scopes or attach config to a non-approval decision", async () => {
  const service = new OrganisationReviewService(new MemoryReviewRepository(), () => new Date(), () => "c".repeat(32));
  const review = await service.submit(submitter, intake);
  await assert.rejects(service.decide(approver, review.reviewCaseId, 1, "APPROVED", "Approved", {
    ...configuration, approvedScopes: ["mis.records.read", "mis.admin"],
  }));
  await assert.rejects(service.decide(approver, review.reviewCaseId, 1, "REJECTED", "Rejected", configuration));
});

test("DynamoDB review decision and audit event are one conditional transaction", async () => {
  const commands: unknown[] = [];
  const client = {
    async send(command: unknown) {
      commands.push(command);
      if (command instanceof GetCommand) return { Item: {
        entityType: "MIS_ORGANISATION_REVIEW",
        reviewCaseId: "orgrev_" + "d".repeat(32),
        status: "IN_REVIEW", version: 1,
        intake, createdAt: "2026-12-13T00:00:00.000Z", createdBy: submitter.actorId,
        updatedAt: "2026-12-13T00:00:00.000Z", updatedBy: submitter.actorId,
      } };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected DynamoDB command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbOrganisationReviewRepository(client, "mis-table");
  const service = new OrganisationReviewService(repository, () => new Date("2026-12-13T00:00:00.000Z"));
  await service.decide(approver, "orgrev_" + "d".repeat(32), 1, "APPROVED", "Approved", configuration);
  const transaction = commands.find((command) => command instanceof TransactWriteCommand) as TransactWriteCommand;
  assert.equal(transaction.input.TransactItems?.length, 2);
  assert.match(String(transaction.input.TransactItems?.[0]?.Put?.ConditionExpression), /#version = :expected/);
  assert.match(String(transaction.input.TransactItems?.[1]?.Put?.Item?.SK), /^AUDIT#0000000002$/);
});

test("DynamoDB approved-review provisioning atomically writes review, tenant and both audit records", async () => {
  const commands: unknown[] = [];
  const client = {
    async send(command: unknown) {
      commands.push(command);
      if (command instanceof GetCommand) return { Item: {
        entityType: "MIS_ORGANISATION_REVIEW",
        reviewCaseId: "orgrev_" + "d".repeat(32),
        status: "APPROVED", version: 2, intake,
        createdAt: "2026-12-13T00:00:00.000Z", createdBy: submitter.actorId,
        updatedAt: "2026-12-13T00:00:00.000Z", updatedBy: approver.actorId,
        decisionBy: approver.actorId, decidedAt: "2026-12-13T00:00:00.000Z",
        approvedConfiguration: configuration,
      } };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected DynamoDB command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbOrganisationReviewRepository(client, "mis-table");
  const service = new OrganisationReviewService(repository, () => new Date("2026-12-13T00:00:00.000Z"), () => "8".repeat(32));
  const result = await service.provisionApproved(
    { actorId: "mcs_tenant_operator", scopes: ["mcs.mis.tenants.manage"] },
    "orgrev_" + "d".repeat(32),
    2,
  );
  const transaction = commands.find((command) => command instanceof TransactWriteCommand) as TransactWriteCommand;
  assert.equal(transaction.input.TransactItems?.length, 4);
  assert.equal(result.review.status, "PROVISIONED");
  assert.equal(result.tenant.status, "PROVISIONING");
  assert.equal(result.tenant.region, configuration.region);
  assert.equal(transaction.input.TransactItems?.[0]?.Put?.ConditionExpression, "#version = :expected AND #status = :approved");
  assert.equal(transaction.input.TransactItems?.[2]?.Put?.Item?.entityType, "MIS_TENANT");
  assert.equal(transaction.input.TransactItems?.[3]?.Put?.Item?.action, "TENANT_PROVISIONED_FROM_ORGANISATION_REVIEW");
});

test("private MCS HTTP routes authenticate review intake and enforce independent decision", async (t) => {
  const service = new OrganisationReviewService(new MemoryReviewRepository(), () => new Date("2026-12-13T00:00:00.000Z"), () => "e".repeat(32));
  const server = createMisInternalControlPlaneServer({
    tenants: {
      provision: async () => { throw new Error("unused"); },
      get: async () => { throw new Error("unused"); },
      listAudit: async () => [],
      transition: async () => { throw new Error("unused"); },
    } as never,
    organisationReviews: service,
    verifyMcsToken: async (token) => {
      if (token === "intake") return { sub: submitter.actorId, scope: "mcs.mis.organisations.review" };
      if (token === "approver") return { sub: approver.actorId, scope: "mcs.mis.organisations.approve" };
      if (token === "provision") return { sub: "mcs_tenant_operator", scope: "mcs.mis.tenants.manage" };
      throw new Error("invalid token");
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}/internal/v1/organisation-reviews`;
  const created = await fetch(base, {
    method: "POST",
    headers: { authorization: "Bearer intake", "content-type": "application/json" },
    body: JSON.stringify(intake),
  });
  assert.equal(created.status, 201);
  const review = (await created.json() as { review: OrganisationReviewCase }).review;
  const selfApproval = await fetch(`${base}/${review.reviewCaseId}/decision`, {
    method: "POST",
    headers: { authorization: "Bearer intake", "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: 1, decision: "APPROVED", decisionNote: "Self approval", configuration }),
  });
  assert.equal(selfApproval.status, 403);
  const decision = await fetch(`${base}/${review.reviewCaseId}/decision`, {
    method: "POST",
    headers: { authorization: "Bearer approver", "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: 1, decision: "APPROVED", decisionNote: "Approved", configuration }),
  });
  assert.equal(decision.status, 200);
  assert.equal((await decision.json() as { review: OrganisationReviewCase }).review.status, "APPROVED");
  const provisioned = await fetch(`${base}/${review.reviewCaseId}/provision`, {
    method: "POST",
    headers: { authorization: "Bearer provision", "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: 2 }),
  });
  assert.equal(provisioned.status, 201);
  const result = await provisioned.json() as { review: OrganisationReviewCase; tenant: { status: string; region: string } };
  assert.equal(result.review.status, "PROVISIONED");
  assert.equal(result.tenant.status, "PROVISIONING");
  assert.equal(result.tenant.region, configuration.region);
});
