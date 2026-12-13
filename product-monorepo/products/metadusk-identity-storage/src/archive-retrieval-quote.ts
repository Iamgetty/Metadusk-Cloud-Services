export type QuotedArchiveStorageClass =
  | "S3_GLACIER_FLEXIBLE_RETRIEVAL"
  | "S3_GLACIER_DEEP_ARCHIVE";

export interface ArchiveRetrievalRateCard {
  readonly rateCardId: string;
  readonly region: string;
  readonly storageClass: QuotedArchiveStorageClass;
  readonly currency: "USD";
  readonly retrievalTier: "STANDARD";
  readonly effectiveAt: string;
  readonly expiresAt: string;
  readonly sourceUrl: string;
  readonly approvedBy: string;
  readonly dataRetrievalUsdPerGb: number;
  readonly restoreRequestUsdPer1000: number;
  readonly temporaryCopyStorageUsdPerGbMonth: number;
  readonly transferUsdPerGb: number;
}

export interface ArchiveRetrievalQuote {
  readonly rateCardId: string;
  readonly region: string;
  readonly storageClass: QuotedArchiveStorageClass;
  readonly retrievalTier: "STANDARD";
  readonly currency: "USD";
  readonly objectBytes: number;
  readonly restoreDays: number;
  readonly lineItems: {
    readonly retrieval: number;
    readonly restoreRequest: number;
    readonly temporaryCopyStorage: number;
    readonly transfer: number;
  };
  readonly estimatedTotal: number;
  readonly quotedAt: string;
  readonly validUntil: string;
  readonly approvedBy: string;
  readonly sourceUrl: string;
  readonly disclaimer: "ESTIMATE_ONLY_NOT_A_BILL_OR_CHARGE";
}

function money(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

export function quoteArchiveRestore(input: {
  readonly storageClass: QuotedArchiveStorageClass;
  readonly objectBytes: number;
  readonly restoreDays: number;
  readonly rateCard: ArchiveRetrievalRateCard;
  readonly now?: Date;
}): ArchiveRetrievalQuote {
  const { rateCard } = input;
  const now = input.now ?? new Date();
  if (!Number.isSafeInteger(input.objectBytes) || input.objectBytes < 1 || input.objectBytes > Number.MAX_SAFE_INTEGER) {
    throw new Error("objectBytes must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(input.restoreDays) || input.restoreDays < 1 || input.restoreDays > 30) {
    throw new Error("restoreDays must be an integer between 1 and 30.");
  }
  if (rateCard.storageClass !== input.storageClass || rateCard.currency !== "USD" ||
      rateCard.retrievalTier !== "STANDARD") {
    throw new Error("Rate card does not match the requested archive retrieval class.");
  }
  if (!rateCard.rateCardId.trim() || !rateCard.region.trim() || !rateCard.approvedBy.trim() ||
      !Number.isFinite(Date.parse(rateCard.effectiveAt)) || !Number.isFinite(Date.parse(rateCard.expiresAt)) ||
      Date.parse(rateCard.effectiveAt) > now.getTime() || Date.parse(rateCard.expiresAt) <= now.getTime()) {
    throw new Error("An approved, currently effective archive retrieval rate card is required.");
  }
  const source = new URL(rateCard.sourceUrl);
  if (source.protocol !== "https:" || source.username || source.password) {
    throw new Error("Rate card source must be an HTTPS reference.");
  }
  for (const value of [
    rateCard.dataRetrievalUsdPerGb,
    rateCard.restoreRequestUsdPer1000,
    rateCard.temporaryCopyStorageUsdPerGbMonth,
    rateCard.transferUsdPerGb,
  ]) {
    if (!Number.isFinite(value) || value < 0 || value > 1_000_000) {
      throw new Error("Rate card contains an invalid or unsupported price.");
    }
  }

  // Decimal GB is used consistently; MCS must publish the unit with its rate card.
  const gigabytes = input.objectBytes / 1_000_000_000;
  const lineItems = {
    retrieval: money(gigabytes * rateCard.dataRetrievalUsdPerGb),
    restoreRequest: money(rateCard.restoreRequestUsdPer1000 / 1_000),
    temporaryCopyStorage: money(gigabytes * (input.restoreDays / 30) * rateCard.temporaryCopyStorageUsdPerGbMonth),
    transfer: money(gigabytes * rateCard.transferUsdPerGb),
  };
  const estimatedTotal = money(Object.values(lineItems).reduce((sum, amount) => sum + amount, 0));
  return {
    rateCardId: rateCard.rateCardId,
    region: rateCard.region,
    storageClass: input.storageClass,
    retrievalTier: rateCard.retrievalTier,
    currency: rateCard.currency,
    objectBytes: input.objectBytes,
    restoreDays: input.restoreDays,
    lineItems,
    estimatedTotal,
    quotedAt: now.toISOString(),
    validUntil: rateCard.expiresAt,
    approvedBy: rateCard.approvedBy,
    sourceUrl: rateCard.sourceUrl,
    disclaimer: "ESTIMATE_ONLY_NOT_A_BILL_OR_CHARGE",
  };
}
