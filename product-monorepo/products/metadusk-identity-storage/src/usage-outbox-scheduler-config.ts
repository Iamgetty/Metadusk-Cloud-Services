export type UsageOutboxSchedulerRuntimeConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly maxTenantsPerRun: number;
      readonly leaseMilliseconds: number;
    };

type Environment = Readonly<Record<string, string | undefined>>;

function readBoundedInteger(
  value: string | undefined,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required when the usage scheduler is enabled.`);
  }
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`${name} must be a whole number.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

/**
 * Reads activation and bounded-work settings for an MCS-invoked scheduler.
 * This module never starts a timer, registers a job, or creates infrastructure.
 * Disabled is the default; enabling requires explicit MCS-approved bounds.
 */
export function readUsageOutboxSchedulerConfig(
  env: Environment = process.env,
): UsageOutboxSchedulerRuntimeConfig {
  const enabledValue = env.MIS_USAGE_SCHEDULER_ENABLED ?? "false";
  if (enabledValue !== "true" && enabledValue !== "false") {
    throw new Error("MIS_USAGE_SCHEDULER_ENABLED must be true or false.");
  }
  if (enabledValue === "false") return { enabled: false };

  return {
    enabled: true,
    maxTenantsPerRun: readBoundedInteger(
      env.MIS_USAGE_SCHEDULER_MAX_TENANTS_PER_RUN,
      "MIS_USAGE_SCHEDULER_MAX_TENANTS_PER_RUN",
      1,
      100,
    ),
    leaseMilliseconds: readBoundedInteger(
      env.MIS_USAGE_SCHEDULER_LEASE_MS,
      "MIS_USAGE_SCHEDULER_LEASE_MS",
      65_000,
      900_000,
    ),
  };
}
