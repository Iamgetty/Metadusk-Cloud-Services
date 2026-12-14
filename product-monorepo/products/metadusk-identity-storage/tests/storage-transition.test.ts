import test from "node:test";
import assert from "node:assert/strict";
import {
  executeStorageTransition,
  lifecycleRecordDigest,
  type LifecycleRecord,
  type LifecycleSourceSnapshot,
  type StorageTransitionRepository,
  type StorageTransitionInput,
} from "../src/storage-transition.js";

const record: LifecycleRecord = {
  tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  identityId: "identity_0001",
  recordId: "record_0001",
  version: 3,
  schemaVersion: 1,
  data: { displayName: "Example", nested: { z: 1, a: true } },
};
const input: StorageTransitionInput = {
  transitionId: "transition_00000001",
  destination: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
  tenantId: record.tenantId,
  identityId: record.identityId,
  recordId: record.recordId,
  expectedVersion: record.version,
};

function fakeRepository(options: {
  busy?: boolean;
  corruptDestination?: boolean;
  commitConflict?: boolean;
  transitioned?: boolean;
} = {}) {
  const calls: string[] = [];
  let source: LifecycleSourceSnapshot | null = {
    record,
    state: options.transitioned ? "TRANSITIONED" : "ACTIVE",
    ...(options.transitioned ? {
      transitionId: input.transitionId,
      destinationRef: input.destination + "/" + input.transitionId,
      digest: lifecycleRecordDigest(record),
    } : {}),
  };
  let destination: { record: LifecycleRecord; digest: string } | null = options.transitioned
    ? { record, digest: lifecycleRecordDigest(record) }
    : null;
  let deleted = false;
  const repository: StorageTransitionRepository = {
    async acquireLease() {
      calls.push("lease");
      return options.busy ? null : { leaseId: "lease_00000001" };
    },
    async readSource() {
      calls.push("read-source");
      return source;
    },
    async writeDestination(command) {
      calls.push("write-destination");
      destination = { record: command.record, digest: command.digest };
      return { destinationRef: command.destination + "/" + command.transitionId };
    },
    async readDestination() {
      calls.push("read-destination");
      if (!destination) return null;
      return options.corruptDestination
        ? { record: destination.record, digest: "bad-digest" }
        : destination;
    },
    async markSourceTransitioned(command) {
      calls.push("mark-source");
      if (options.commitConflict) return "CONFLICT";
      source = {
        record,
        state: "TRANSITIONED",
        transitionId: command.transitionId,
        destinationRef: command.destinationRef,
        digest: command.digest,
      };
      return "COMMITTED";
    },
    async deleteSourcePayload() {
      calls.push("delete-source");
      deleted = true;
      return "DELETED" as const;
    },
    async releaseLease() {
      calls.push("release-lease");
    },
  };
  return { repository, calls, wasDeleted: () => deleted };
}

test("digest is stable regardless of object key insertion order", () => {
  const reversed: LifecycleRecord = {
    ...record,
    data: { nested: { a: true, z: 1 }, displayName: "Example" },
  };
  assert.equal(lifecycleRecordDigest(record), lifecycleRecordDigest(reversed));
});

test("copies, verifies, conditionally commits and only then deletes source", async () => {
  const fake = fakeRepository();
  const result = await executeStorageTransition(fake.repository, input);
  assert.equal(result.status, "COMPLETED");
  assert.equal(fake.wasDeleted(), true);
  assert.ok(fake.calls.indexOf("read-destination") < fake.calls.indexOf("mark-source"));
  assert.ok(fake.calls.indexOf("mark-source") < fake.calls.indexOf("delete-source"));
  assert.equal(fake.calls.at(-1), "release-lease");
});

test("busy lease does not read or mutate source", async () => {
  const fake = fakeRepository({ busy: true });
  const result = await executeStorageTransition(fake.repository, input);
  assert.deepEqual(result, { status: "BUSY" });
  assert.deepEqual(fake.calls, ["lease"]);
  assert.equal(fake.wasDeleted(), false);
});

test("destination verification failure retains source payload", async () => {
  const fake = fakeRepository({ corruptDestination: true });
  await assert.rejects(executeStorageTransition(fake.repository, input), /Destination verification failed/);
  assert.equal(fake.wasDeleted(), false);
  assert.equal(fake.calls.includes("mark-source"), false);
});

test("source version mismatch fails closed", async () => {
  const fake = fakeRepository();
  const changed: StorageTransitionRepository = {
    ...fake.repository,
    async readSource() {
      return { record: { ...record, version: 4 }, state: "ACTIVE" };
    },
  };
  const result = await executeStorageTransition(changed, input);
  assert.deepEqual(result, { status: "CONFLICT" });
  assert.equal(fake.wasDeleted(), false);
});

test("conditional source transition conflict retains the source", async () => {
  const fake = fakeRepository({ commitConflict: true });
  const result = await executeStorageTransition(fake.repository, input);
  assert.deepEqual(result, { status: "CONFLICT" });
  assert.equal(fake.wasDeleted(), false);
});

test("resumes a committed transition by verifying destination before cleanup", async () => {
  const fake = fakeRepository({ transitioned: true });
  const result = await executeStorageTransition(fake.repository, input);
  assert.equal(result.status, "COMPLETED");
  assert.equal(fake.calls.includes("write-destination"), false);
  assert.equal(fake.calls.includes("mark-source"), false);
  assert.equal(fake.wasDeleted(), true);
});


import {
  executeDurableStorageTransition,
  type LifecycleOperationLedgerPort,
} from "../src/storage-transition.js";
type LifecycleOperationStage = "REQUESTED" | "COPYING" | "DESTINATION_VERIFIED" | "SOURCE_COMMITTED" | "COMPLETED";

function fakeLedger(initialStage: LifecycleOperationStage = "REQUESTED", busy = false) {
  let stage = initialStage;
  let leased = false;
  let digest: string | undefined;
  let destinationRef: string | undefined;
  const stages: LifecycleOperationStage[] = [stage];
  const ledger: LifecycleOperationLedgerPort = {
    async create() {
      return { stage, ...(digest === undefined ? {} : { digest }), ...(destinationRef === undefined ? {} : { destinationRef }) };
    },
    async claim(): Promise<{
      operation: { readonly stage: LifecycleOperationStage; readonly digest?: string; readonly destinationRef?: string };
      leaseId: string;
    } | null> {
      if (busy || leased || stage === "COMPLETED") return null;
      leased = true;
      return { operation: { stage, ...(digest === undefined ? {} : { digest }), ...(destinationRef === undefined ? {} : { destinationRef }) }, leaseId: "ledger_lease" };
    },
    async advance(input) {
      if (!leased || input.expectedStage !== stage) throw new Error("ledger stage conflict");
      stage = input.nextStage;
      digest = input.digest ?? digest;
      destinationRef = input.destinationRef ?? destinationRef;
      stages.push(stage);
      return { stage, ...(digest === undefined ? {} : { digest }), ...(destinationRef === undefined ? {} : { destinationRef }) };
    },
    async release() {
      leased = false;
    },
  };
  return { ledger, stages, currentStage: () => stage, isLeased: () => leased };
}

test("durable transition checkpoints each irreversible boundary in order", async () => {
  const repository = fakeRepository();
  const ledger = fakeLedger();
  const result = await executeDurableStorageTransition(repository.repository, ledger.ledger, {
    ...input,
    leaseId: "worker_lease",
  });
  assert.equal(result.status, "COMPLETED");
  assert.deepEqual(ledger.stages, [
    "REQUESTED", "COPYING", "DESTINATION_VERIFIED", "SOURCE_COMMITTED", "COMPLETED",
  ]);
  assert.equal(ledger.currentStage(), "COMPLETED");
  assert.equal(ledger.isLeased(), false);
  assert.equal(repository.wasDeleted(), true);
});

test("destination verification failure leaves durable checkpoint at COPYING", async () => {
  const repository = fakeRepository({ corruptDestination: true });
  const ledger = fakeLedger();
  await assert.rejects(
    executeDurableStorageTransition(repository.repository, ledger.ledger, {
      ...input,
      leaseId: "worker_lease",
    }),
    /Destination verification failed/,
  );
  assert.equal(ledger.currentStage(), "COPYING");
  assert.equal(ledger.isLeased(), false);
  assert.equal(repository.wasDeleted(), false);
});

test("recovery from source-committed state verifies destination and completes ledger", async () => {
  const repository = fakeRepository({ transitioned: true });
  const ledger = fakeLedger("DESTINATION_VERIFIED");
  const result = await executeDurableStorageTransition(repository.repository, ledger.ledger, {
    ...input,
    leaseId: "recovery_worker",
  });
  assert.equal(result.status, "COMPLETED");
  assert.deepEqual(ledger.stages, [
    "DESTINATION_VERIFIED", "SOURCE_COMMITTED", "COMPLETED",
  ]);
  assert.equal(repository.calls.includes("write-destination"), false);
  assert.equal(repository.calls.includes("mark-source"), false);
  assert.equal(repository.wasDeleted(), true);
});

test("durable worker does not run when another worker owns the ledger lease", async () => {
  const repository = fakeRepository();
  const ledger = fakeLedger("REQUESTED", true);
  const result = await executeDurableStorageTransition(repository.repository, ledger.ledger, {
    ...input,
    leaseId: "competing_worker",
  });
  assert.deepEqual(result, { status: "BUSY" });
  assert.deepEqual(repository.calls, []);
  assert.equal(repository.wasDeleted(), false);
});

test("reports retained source payload as a safe completed archive copy", async () => {
  const fake = fakeRepository();
  const retained: StorageTransitionRepository = {
    ...fake.repository,
    async deleteSourcePayload() {
      fake.calls.push("retain-source");
      return "RETAINED";
    },
  };
  const result = await executeStorageTransition(retained, input);
  assert.deepEqual(result, {
    status: "SOURCE_RETAINED",
    digest: lifecycleRecordDigest(record),
    destinationRef: input.destination + "/" + input.transitionId,
    sourcePayloadRetained: true,
  });
  assert.equal(fake.wasDeleted(), false);
});


test("recovers when destination write succeeds but its response is lost", async () => {
  const fake = fakeRepository();
  const ledger = fakeLedger();
  let firstWrite = true;
  const interrupted: StorageTransitionRepository = {
    ...fake.repository,
    async writeDestination(command) {
      const written = await fake.repository.writeDestination(command);
      if (firstWrite) {
        firstWrite = false;
        throw new Error("simulated response loss after durable destination write");
      }
      return written;
    },
  };
  await assert.rejects(
    executeDurableStorageTransition(interrupted, ledger.ledger, { ...input, leaseId: "worker_first" }),
    /response loss after durable destination write/,
  );
  assert.equal(ledger.currentStage(), "COPYING");
  assert.equal(fake.wasDeleted(), false);

  const recovered = await executeDurableStorageTransition(interrupted, ledger.ledger, {
    ...input,
    leaseId: "worker_retry",
  });
  assert.equal(recovered.status, "COMPLETED");
  assert.equal(ledger.currentStage(), "COMPLETED");
  assert.equal(fake.calls.filter((call) => call === "write-destination").length, 2);
  assert.equal(fake.wasDeleted(), true);
});

test("recovers when source transition commits but its response is lost", async () => {
  const fake = fakeRepository();
  const ledger = fakeLedger();
  let firstCommit = true;
  const interrupted: StorageTransitionRepository = {
    ...fake.repository,
    async markSourceTransitioned(command) {
      const committed = await fake.repository.markSourceTransitioned(command);
      if (firstCommit) {
        firstCommit = false;
        throw new Error("simulated response loss after source marker commit");
      }
      return committed;
    },
  };
  await assert.rejects(
    executeDurableStorageTransition(interrupted, ledger.ledger, { ...input, leaseId: "worker_first" }),
    /response loss after source marker commit/,
  );
  assert.equal(ledger.currentStage(), "DESTINATION_VERIFIED");
  assert.equal(fake.wasDeleted(), false);

  const recovered = await executeDurableStorageTransition(interrupted, ledger.ledger, {
    ...input,
    leaseId: "worker_retry",
  });
  assert.equal(recovered.status, "COMPLETED");
  assert.equal(ledger.currentStage(), "COMPLETED");
  assert.equal(fake.calls.filter((call) => call === "mark-source").length, 1);
  assert.equal(fake.wasDeleted(), true);
});
