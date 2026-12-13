import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbIdentityRecordRepository } from "./dynamodb-identity-record-repository.js";

/**
 * Creates the MIS persistence adapter using the AWS SDK default credential
 * provider chain (for example, an attached workload role). Never pass static
 * access keys through application configuration.
 */
export function createIdentityRecordRepository() {
  const tableName = process.env.MIS_IDENTITY_RECORDS_TABLE;
  if (!tableName) {
    throw new Error("MIS_IDENTITY_RECORDS_TABLE is required; MIS will not use in-memory fallback storage.");
  }
  const region = process.env.AWS_REGION ?? "eu-north-1";
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  return new DynamoDbIdentityRecordRepository(client, tableName);
}
