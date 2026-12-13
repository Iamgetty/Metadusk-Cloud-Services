import test from "node:test";
import assert from "node:assert/strict";
import { quoteArchiveRestore, type ArchiveRetrievalRateCard } from "../src/archive-retrieval-quote.js";

const rateCard: ArchiveRetrievalRateCard = {
  rateCardId: "mcs-glacier-standard-2026-12-v1",
  region: "eu-north-1",
  storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
  currency: "USD",
  retrievalTier: "STANDARD",
  effectiveAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2027-01-01T00:00:00.000Z",
  sourceUrl: "https://pricing.example.invalid/mcs/glacier-rate-card",
  approvedBy: "mcs_finance_approver",
  dataRetrievalUsdPerGb: 0.02,
  restoreRequestUsdPer1000: 0.05,
  temporaryCopyStorageUsdPerGbMonth: 0.03,
  transferUsdPerGb: 0.09,
};

test("quotes archive retrieval from an approved effective rate card without charging", () => {
  const quote = quoteArchiveRestore({
    storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
    objectBytes: 1_000_000_000,
    restoreDays: 3,
    rateCard,
    now: new Date("2026-12-13T12:00:00.000Z"),
  });
  assert.deepEqual(quote.lineItems, {
    retrieval: 0.02,
    restoreRequest: 0.00005,
    temporaryCopyStorage: 0.003,
    transfer: 0.09,
  });
  assert.equal(quote.estimatedTotal, 0.11305);
  assert.equal(quote.disclaimer, "ESTIMATE_ONLY_NOT_A_BILL_OR_CHARGE");
  assert.equal(quote.approvedBy, "mcs_finance_approver");
});

test("rejects expired, future, wrong-class or unsupported rate cards", () => {
  const now = new Date("2026-12-13T12:00:00.000Z");
  assert.throws(() => quoteArchiveRestore({
    storageClass: rateCard.storageClass, objectBytes: 100, restoreDays: 1,
    rateCard: { ...rateCard, expiresAt: "2026-12-13T11:59:59.000Z" }, now,
  }), /effective/);
  assert.throws(() => quoteArchiveRestore({
    storageClass: rateCard.storageClass, objectBytes: 100, restoreDays: 1,
    rateCard: { ...rateCard, effectiveAt: "2026-12-14T00:00:00.000Z" }, now,
  }), /effective/);
  assert.throws(() => quoteArchiveRestore({
    storageClass: "S3_GLACIER_DEEP_ARCHIVE", objectBytes: 100, restoreDays: 1, rateCard, now,
  }), /does not match/);
  assert.throws(() => quoteArchiveRestore({
    storageClass: rateCard.storageClass, objectBytes: 100, restoreDays: 1,
    rateCard: { ...rateCard, transferUsdPerGb: -1 }, now,
  }), /invalid/);
});

test("rejects invalid payload sizes and restore durations", () => {
  const now = new Date("2026-12-13T12:00:00.000Z");
  assert.throws(() => quoteArchiveRestore({
    storageClass: rateCard.storageClass, objectBytes: 0, restoreDays: 1, rateCard, now,
  }), /objectBytes/);
  assert.throws(() => quoteArchiveRestore({
    storageClass: rateCard.storageClass, objectBytes: 100, restoreDays: 31, rateCard, now,
  }), /restoreDays/);
});
