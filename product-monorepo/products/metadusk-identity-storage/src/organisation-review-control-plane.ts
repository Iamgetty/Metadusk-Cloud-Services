import { randomUUID } from "node:crypto";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { McsControlPlaneContext, TenantMetadata } from "./tenant-control-plane.js";

export type OrganisationReviewStatus = "IN_REVIEW" | "NEEDS_INFORMATION" | "APPROVED" | "REJECTED" | "PROVISIONED";

export interface OrganisationReviewIntake {
  readonly organisationName: string;
  /** Opaque reference in the approved MCS legal-entity system; no identity documents are stored here. */
  readonly legalEntityReference: string;
  /** Opaque reference to accountable contact details held in an approved MCS system. */
  readonly accountableContactReference: string;
  readonly servicePurpose: string;
  readonly permittedDataCategories: readonly string[];
  readonly residencyRequirement: string;
  readonly crossBorderRestrictions: string;
  readonly retentionRequirement: string;
  readonly legalHoldExpectations: string;
  readonly expectedMonthlyRecords: number;
  readonly expectedMonthlyRequests: number;
  readonly requestedScopes: readonly string[];
  /** Opaque references to evidence held outside MIS. */
  readonly evidenceReferences: readonly string[];
}

export interface ApprovedOrganisationConfiguration {
  readonly region: string;
  readonly retentionDays: number;
  readonly storageLimitBytes: number | null;
  readonly monthlyRequestLimit: number | null;
  readonly approvedScopes: readonly string[];
}

export interface OrganisationReviewCase {
  readonly reviewCaseId: string;
  readonly status: OrganisationReviewStatus;
  readonly version: number;
  readonly intake: OrganisationReviewIntake;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly decisionNote?: string;
  readonly decisionBy?: string;
  readonly decidedAt?: string;
  readonly approvedConfiguration?: ApprovedOrganisationConfiguration;
  readonly tenantId?: string;
}

export class OrganisationReviewAuthorizationError extends Error {
  constructor() { super("MCS organisation review scope is required."); this.name = "OrganisationReviewAuthorizationError"; }
}
export class OrganisationReviewConflictError extends Error {
  constructor() { super("Organisation review state or version conflict."); this.name = "OrganisationReviewConflictError"; }
}
export class OrganisationReviewNotFoundError extends Error {
  constructor() { super("Organisation review case not found."); this.name = "OrganisationReviewNotFoundError"; }
}

function requireScope(context: McsControlPlaneContext, scope: string): void {
  if (!context?.actorId || !context.scopes.includes(scope)) throw new OrganisationReviewAuthorizationError();
}

function boundedText(value: unknown, field: string, max = 1000): asserts value is string {
  if (typeof value !== "string" || value.trim().length < 2 || value.length > max) {
    throw new Error(field + " must contain between 2 and " + max + " characters.");
  }
}

function stringList(value: unknown, field: string, maxItems = 50): asserts value is readonly string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxItems ||
      value.some((entry) => typeof entry !== "string" || entry.trim().length < 1 || entry.length > 200) ||
      new Set(value).size !== value.length) {
    throw new Error(field + " must contain 1 to " + maxItems + " unique non-empty strings.");
  }
}

function validateIntake(input: OrganisationReviewIntake): void {
  if (!input || typeof input !== "object") throw new Error("An organisation review intake is required.");
  boundedText(input.organisationName, "organisationName", 160);
  boundedText(input.legalEntityReference, "legalEntityReference", 160);
  boundedText(input.accountableContactReference, "accountableContactReference", 160);
  boundedText(input.servicePurpose, "servicePurpose", 2000);
  stringList(input.permittedDataCategories, "permittedDataCategories");
  boundedText(input.residencyRequirement, "residencyRequirement", 500);
  boundedText(input.crossBorderRestrictions, "crossBorderRestrictions", 1000);
  boundedText(input.retentionRequirement, "retentionRequirement", 1000);
  boundedText(input.legalHoldExpectations, "legalHoldExpectations", 1000);
  if (!Number.isSafeInteger(input.expectedMonthlyRecords) || input.expectedMonthlyRecords < 0 ||
      !Number.isSafeInteger(input.expectedMonthlyRequests) || input.expectedMonthlyRequests < 0) {
    throw new Error("Expected monthly volumes must be non-negative safe integers.");
  }
  stringList(input.requestedScopes, "requestedScopes");
  stringList(input.evidenceReferences, "evidenceReferences");
}

function validateConfiguration(config: ApprovedOrganisationConfiguration): void {
  if (!config || typeof config !== "object") throw new Error("Approved service configuration is required.");
  if (!/^[a-z]{2}-[a-z]+-\d$/.test(config.region)) throw new Error("region must be a valid AWS region identifier.");
  if (!Number.isSafeInteger(config.retentionDays) || config.retentionDays < 1 || config.retentionDays > 3650) {
    throw new Error("retentionDays must be between 1 and 3650.");
  }
  for (const [field, value] of [["storageLimitBytes", config.storageLimitBytes], ["monthlyRequestLimit", config.monthlyRequestLimit]] as const) {
    if (value !== null && (!Number.isSafeInteger(value) || value < 1)) throw new Error(field + " must be a positive integer or null.");
  }
  stringList(config.approvedScopes, "approvedScopes");
}

export interface OrganisationReviewRepository {
  create(review: OrganisationReviewCase): Promise<void>;
  get(reviewCaseId: string): Promise<OrganisationReviewCase | null>;
  decide(review: OrganisationReviewCase, expectedVersion: number): Promise<void>;
  resubmit(review: OrganisationReviewCase, expectedVersion: number): Promise<void>;
  provisionTenant(review: OrganisationReviewCase, expectedVersion: number, tenant: TenantMetadata): Promise<void>;
}

export class OrganisationReviewService {
  constructor(
    private readonly repository: OrganisationReviewRepository,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => randomUUID().replaceAll("-", ""),
  ) {}

  async submit(context: McsControlPlaneContext, intake: OrganisationReviewIntake): Promise<OrganisationReviewCase> {
    requireScope(context, "mcs.mis.organisations.review");
    validateIntake(intake);
    const timestamp = this.now().toISOString();
    const review: OrganisationReviewCase = {
      reviewCaseId: "orgrev_" + this.newId(),
      status: "IN_REVIEW",
      version: 1,
      intake: structuredClone(intake),
      createdAt: timestamp,
      createdBy: context.actorId,
      updatedAt: timestamp,
      updatedBy: context.actorId,
    };
    await this.repository.create(review);
    return review;
  }

  async get(context: McsControlPlaneContext, reviewCaseId: string): Promise<OrganisationReviewCase> {
    if (!context?.actorId || (!context.scopes.includes("mcs.mis.organisations.review") && !context.scopes.includes("mcs.mis.organisations.approve"))) {
      throw new OrganisationReviewAuthorizationError();
    }
    if (!/^orgrev_[A-Za-z0-9_-]{32,64}$/.test(reviewCaseId)) throw new Error("reviewCaseId is invalid.");
    const review = await this.repository.get(reviewCaseId);
    if (!review) throw new OrganisationReviewNotFoundError();
    return review;
  }

  async resubmit(
    context: McsControlPlaneContext,
    reviewCaseId: string,
    expectedVersion: number,
    intake: OrganisationReviewIntake,
  ): Promise<OrganisationReviewCase> {
    requireScope(context, "mcs.mis.organisations.review");
    if (!/^orgrev_[A-Za-z0-9_-]{32,64}$/.test(reviewCaseId)) throw new Error("reviewCaseId is invalid.");
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new Error("A positive expectedVersion is required.");
    validateIntake(intake);
    const current = await this.repository.get(reviewCaseId);
    if (!current) throw new OrganisationReviewNotFoundError();
    if (current.version !== expectedVersion || current.status !== "NEEDS_INFORMATION") {
      throw new OrganisationReviewConflictError();
    }
    const timestamp = this.now().toISOString();
    const updated: OrganisationReviewCase = {
      reviewCaseId: current.reviewCaseId,
      status: "IN_REVIEW",
      version: current.version + 1,
      intake: structuredClone(intake),
      createdAt: current.createdAt,
      createdBy: current.createdBy,
      updatedAt: timestamp,
      updatedBy: context.actorId,
    };
    await this.repository.resubmit(updated, expectedVersion);
    return updated;
  }

  async provisionApproved(
    context: McsControlPlaneContext,
    reviewCaseId: string,
    expectedVersion: number,
  ): Promise<{ review: OrganisationReviewCase; tenant: TenantMetadata }> {
    requireScope(context, "mcs.mis.tenants.manage");
    if (!/^orgrev_[A-Za-z0-9_-]{32,64}$/.test(reviewCaseId)) throw new Error("reviewCaseId is invalid.");
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new Error("A positive expectedVersion is required.");
    const current = await this.repository.get(reviewCaseId);
    if (!current) throw new OrganisationReviewNotFoundError();
    if (current.version !== expectedVersion || current.status !== "APPROVED" || !current.approvedConfiguration) {
      throw new OrganisationReviewConflictError();
    }
    const timestamp = this.now().toISOString();
    const tenant: TenantMetadata = {
      tenantId: "tnt_" + this.newId(),
      displayName: current.intake.organisationName,
      region: current.approvedConfiguration.region,
      retentionDays: current.approvedConfiguration.retentionDays,
      storageLimitBytes: current.approvedConfiguration.storageLimitBytes,
      monthlyRequestLimit: current.approvedConfiguration.monthlyRequestLimit,
      status: "PROVISIONING",
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
      createdBy: context.actorId,
      updatedBy: context.actorId,
    };
    const review: OrganisationReviewCase = {
      ...current,
      status: "PROVISIONED",
      version: current.version + 1,
      tenantId: tenant.tenantId,
      updatedAt: timestamp,
      updatedBy: context.actorId,
    };
    await this.repository.provisionTenant(review, expectedVersion, tenant);
    return { review, tenant };
  }

  async decide(
    context: McsControlPlaneContext,
    reviewCaseId: string,
    expectedVersion: number,
    decision: "NEEDS_INFORMATION" | "APPROVED" | "REJECTED",
    decisionNote: string,
    configuration?: ApprovedOrganisationConfiguration,
  ): Promise<OrganisationReviewCase> {
    requireScope(context, "mcs.mis.organisations.approve");
    if (!/^orgrev_[A-Za-z0-9_-]{32,64}$/.test(reviewCaseId)) throw new Error("reviewCaseId is invalid.");
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new Error("A positive expectedVersion is required.");
    boundedText(decisionNote, "decisionNote", 1000);
    const current = await this.repository.get(reviewCaseId);
    if (!current) throw new OrganisationReviewNotFoundError();
    if (current.version !== expectedVersion || current.status !== "IN_REVIEW") throw new OrganisationReviewConflictError();
    if (current.createdBy === context.actorId) throw new OrganisationReviewAuthorizationError();
    if (decision === "APPROVED") {
      if (!configuration) throw new Error("Approved service configuration is required.");
      validateConfiguration(configuration);
      if (configuration.approvedScopes.some((scope) => !current.intake.requestedScopes.includes(scope))) {
        throw new Error("approvedScopes must be a subset of requestedScopes.");
      }
    } else if (configuration !== undefined) {
      throw new Error("Service configuration is only accepted for an approved review.");
    }
    const timestamp = this.now().toISOString();
    const updated: OrganisationReviewCase = {
      ...current,
      status: decision,
      version: current.version + 1,
      updatedAt: timestamp,
      updatedBy: context.actorId,
      decisionNote: decisionNote.trim(),
      decisionBy: context.actorId,
      decidedAt: timestamp,
      ...(decision === "APPROVED" && configuration ? { approvedConfiguration: configuration } : {}),
    };
    await this.repository.decide(updated, expectedVersion);
    return updated;
  }
}

/** Review cases and their immutable decision events share the existing MIS table. */
export class DynamoDbOrganisationReviewRepository implements OrganisationReviewRepository {
  constructor(private readonly client: DynamoDBDocumentClient, private readonly tableName: string) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async create(review: OrganisationReviewCase): Promise<void> {
    const pk = "ORG_REVIEW#" + review.reviewCaseId;
    await this.client.send(new TransactWriteCommand({ TransactItems: [
      { Put: {
        TableName: this.tableName,
        Item: { PK: pk, SK: "CASE", entityType: "MIS_ORGANISATION_REVIEW", ...review },
        ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      } },
      { Put: {
        TableName: this.tableName,
        Item: this.auditItem(review, "ORGANISATION_REVIEW_SUBMITTED"),
        ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      } },
    ] }));
  }

  async get(reviewCaseId: string): Promise<OrganisationReviewCase | null> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: "ORG_REVIEW#" + reviewCaseId, SK: "CASE" },
      ConsistentRead: true,
    }));
    if (!result.Item) return null;
    const { PK: _pk, SK: _sk, entityType: _entityType, ...review } = result.Item;
    return review as OrganisationReviewCase;
  }

  async resubmit(review: OrganisationReviewCase, expectedVersion: number): Promise<void> {
    const pk = "ORG_REVIEW#" + review.reviewCaseId;
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { Put: {
          TableName: this.tableName,
          Item: { PK: pk, SK: "CASE", entityType: "MIS_ORGANISATION_REVIEW", ...review },
          ConditionExpression: "#version = :expected AND #status = :needsInformation",
          ExpressionAttributeNames: { "#version": "version", "#status": "status" },
          ExpressionAttributeValues: { ":expected": expectedVersion, ":needsInformation": "NEEDS_INFORMATION" },
        } },
        { Put: {
          TableName: this.tableName,
          Item: this.auditItem(review, "ORGANISATION_REVIEW_RESUBMITTED"),
          ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        } },
      ] }));
    } catch (error) {
      if (error instanceof Error && ["ConditionalCheckFailedException", "TransactionCanceledException"].includes(error.name)) {
        throw new OrganisationReviewConflictError();
      }
      throw error;
    }
  }

  async provisionTenant(review: OrganisationReviewCase, expectedVersion: number, tenant: TenantMetadata): Promise<void> {
    const reviewPk = "ORG_REVIEW#" + review.reviewCaseId;
    const tenantPk = "TENANT#" + tenant.tenantId;
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { Put: {
          TableName: this.tableName,
          Item: { PK: reviewPk, SK: "CASE", entityType: "MIS_ORGANISATION_REVIEW", ...review },
          ConditionExpression: "#version = :expected AND #status = :approved",
          ExpressionAttributeNames: { "#version": "version", "#status": "status" },
          ExpressionAttributeValues: { ":expected": expectedVersion, ":approved": "APPROVED" },
        } },
        { Put: {
          TableName: this.tableName,
          Item: this.auditItem(review, "ORGANISATION_REVIEW_TENANT_PROVISIONED"),
          ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        } },
        { Put: {
          TableName: this.tableName,
          Item: { PK: tenantPk, SK: "METADATA", entityType: "MIS_TENANT", ...tenant },
          ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        } },
        { Put: {
          TableName: this.tableName,
          Item: {
            PK: tenantPk,
            SK: "AUDIT#0000000001",
            entityType: "MIS_TENANT_AUDIT",
            tenantId: tenant.tenantId,
            version: 1,
            action: "TENANT_PROVISIONED_FROM_ORGANISATION_REVIEW",
            actorId: tenant.createdBy,
            occurredAt: tenant.createdAt,
            status: tenant.status,
            region: tenant.region,
            retentionDays: tenant.retentionDays,
            storageLimitBytes: tenant.storageLimitBytes,
            monthlyRequestLimit: tenant.monthlyRequestLimit,
          },
          ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        } },
      ] }));
    } catch (error) {
      if (error instanceof Error && ["ConditionalCheckFailedException", "TransactionCanceledException"].includes(error.name)) {
        throw new OrganisationReviewConflictError();
      }
      throw error;
    }
  }

  async decide(review: OrganisationReviewCase, expectedVersion: number): Promise<void> {
    const pk = "ORG_REVIEW#" + review.reviewCaseId;
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { Put: {
          TableName: this.tableName,
          Item: { PK: pk, SK: "CASE", entityType: "MIS_ORGANISATION_REVIEW", ...review },
          ConditionExpression: "#version = :expected AND #status = :inReview",
          ExpressionAttributeNames: { "#version": "version", "#status": "status" },
          ExpressionAttributeValues: { ":expected": expectedVersion, ":inReview": "IN_REVIEW" },
        } },
        { Put: {
          TableName: this.tableName,
          Item: this.auditItem(review, "ORGANISATION_REVIEW_" + review.status),
          ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        } },
      ] }));
    } catch (error) {
      if (error instanceof Error && ["ConditionalCheckFailedException", "TransactionCanceledException"].includes(error.name)) {
        throw new OrganisationReviewConflictError();
      }
      throw error;
    }
  }

  private auditItem(review: OrganisationReviewCase, action: string) {
    return {
      PK: "ORG_REVIEW#" + review.reviewCaseId,
      SK: "AUDIT#" + String(review.version).padStart(10, "0"),
      entityType: "MIS_ORGANISATION_REVIEW_AUDIT",
      reviewCaseId: review.reviewCaseId,
      version: review.version,
      action,
      actorId: review.updatedBy,
      occurredAt: review.updatedAt,
      status: review.status,
      decisionNote: review.decisionNote ?? null,
    };
  }
}
