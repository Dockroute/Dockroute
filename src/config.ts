import { readFileSync } from "node:fs";
import { type DockerEndpoint, resolveDockerEndpoint } from "./docker/endpoint";
import { nonBlank } from "./env";

export const POLICIES = ["sync", "upsert-only", "create-only"] as const;
export type Policy = (typeof POLICIES)[number];

const DEFAULT_RESYNC_SECONDS = 60;
const DEFAULT_DELETE_GRACE_SECONDS = 60;
/** The prefix and the longest record type ("cname") share one 63-character DNS label. */
const MAX_TXT_PREFIX_LENGTH = 63 - "cname".length;

export interface CloudflareConfig {
  apiToken?: string;
  accountId?: string;
  tunnelId?: string;
}

export interface Config {
  docker: DockerEndpoint;
  provider: string;
  defaultTarget?: string;
  resyncSeconds: number;
  ownerId: string;
  policy: Policy;
  /**
   * How long a record must be continuously absent from the desired state
   * before its deletion is executed. Protects against container restarts,
   * where deleting the record costs far more than the outage itself.
   * `0` deletes as soon as the container leaves the running set.
   */
  deleteGraceSeconds: number;
  txtPrefix: string;
  /** Optional allowlist of zones DockRoute may touch. Empty = all. */
  domainFilter: string[];
  cloudflare: CloudflareConfig;
}

export function loadConfig(env = process.env): Config {
  const policy = nonBlank(env.DOCKROUTE_POLICY) ?? "sync";
  if (!POLICIES.includes(policy as Policy)) {
    throw new Error(`Invalid DOCKROUTE_POLICY "${policy}". Valid values: ${POLICIES.join(", ")}`);
  }

  const provider = nonBlank(env.DOCKROUTE_PROVIDER) ?? "log";
  const cloudflare: CloudflareConfig = {
    apiToken: secretFromFileOrVariable(env, "CLOUDFLARE_API_TOKEN"),
    accountId: secretFromFileOrVariable(env, "CLOUDFLARE_ACCOUNT_ID"),
    tunnelId: secretFromFileOrVariable(env, "CLOUDFLARE_TUNNEL_ID"),
  };
  if (provider === "cloudflare" && !cloudflare.apiToken) {
    throw new Error("CLOUDFLARE_API_TOKEN is required when DOCKROUTE_PROVIDER=cloudflare");
  }

  return {
    docker: resolveDockerEndpoint(env),
    provider,
    defaultTarget: nonBlank(env.DOCKROUTE_DEFAULT_TARGET),
    resyncSeconds: secondsFromEnv(
      "DOCKROUTE_RESYNC_SECONDS",
      env.DOCKROUTE_RESYNC_SECONDS,
      DEFAULT_RESYNC_SECONDS,
      1,
    ),
    ownerId: ownerIdFromEnv(env.DOCKROUTE_OWNER_ID),
    policy: policy as Policy,
    deleteGraceSeconds: secondsFromEnv(
      "DOCKROUTE_DELETE_GRACE_SECONDS",
      env.DOCKROUTE_DELETE_GRACE_SECONDS,
      DEFAULT_DELETE_GRACE_SECONDS,
      0,
    ),
    txtPrefix: txtPrefixFromEnv(env.DOCKROUTE_TXT_PREFIX),
    // DNS names are case-insensitive; zones and hostnames are compared lowercased.
    domainFilter: (env.DOCKROUTE_DOMAIN_FILTER ?? "")
      .split(",")
      .map((d) => d.trim().toLowerCase().replace(/\.$/, ""))
      .filter(Boolean),
    cloudflare,
  };
}

/**
 * The owner id is written into every ownership TXT and must parse back
 * unchanged, or DockRoute treats its own records as foreign. Surrounding
 * whitespace is trimmed (the parser trims it anyway); a comma splits the TXT
 * payload, so it is rejected. Nothing else is rewritten: the owner id is an
 * identity, and changing it would orphan existing records.
 */
function ownerIdFromEnv(raw: string | undefined): string {
  const ownerId = nonBlank(raw)?.trim() ?? "default";
  if (ownerId.includes(",")) {
    throw new Error(`Invalid DOCKROUTE_OWNER_ID "${ownerId}". It must not contain a comma (",").`);
  }
  return ownerId;
}

/**
 * The TXT prefix becomes the start of the first DNS label of every ownership
 * TXT name, and providers return names in lower case. Anything other than one
 * lower-case label fragment cannot be parsed back. A prefix too long to fit in
 * that label next to the record type makes the TXT create fail after its data
 * record was written, leaving that record without ownership.
 */
function txtPrefixFromEnv(raw: string | undefined): string {
  const prefix = nonBlank(raw)?.trim() ?? "_dockroute-";
  if (!/^[a-z0-9_-]+$/.test(prefix)) {
    throw new Error(
      `Invalid DOCKROUTE_TXT_PREFIX "${prefix}". Allowed characters: a-z, 0-9, "_" and "-" (lower case, no dots).`,
    );
  }
  if (prefix.length > MAX_TXT_PREFIX_LENGTH) {
    throw new Error(
      `Invalid DOCKROUTE_TXT_PREFIX "${prefix}". It must be at most ${MAX_TXT_PREFIX_LENGTH} characters, so it fits in one DNS label with the record type.`,
    );
  }
  return prefix;
}

/**
 * Reads a numeric env var. A blank value means "not set": Portainer and Unraid
 * submit a cleared optional field as an empty string, and that has to mean the
 * default, never a fatal error. `min` is inclusive.
 */
function secondsFromEnv(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
): number {
  const value = raw?.trim() ? Number(raw) : fallback;
  if (!Number.isFinite(value) || value < min) {
    throw new Error(`Invalid ${name} "${raw}". Expected a number of seconds >= ${min}.`);
  }
  return value;
}

/**
 * Reads `NAME`, or the file `NAME_FILE` points at (Docker secrets). A blank
 * variable still means "not set", but a `_FILE` that is set must yield a value:
 * setting both, or pointing at a missing, unreadable or blank file, fails at
 * startup instead of silently dropping the secret.
 */
function secretFromFileOrVariable(
  env: typeof process.env,
  variableName: string,
): string | undefined {
  const plainValue = nonBlank(env[variableName]);
  const filePath = nonBlank(env[`${variableName}_FILE`]);

  if (plainValue && filePath) {
    throw new Error(`Cannot use ${variableName} and ${variableName}_FILE at the same time.`);
  }

  if (!filePath) {
    return plainValue;
  }

  let content: string;
  try {
    content = readFileSync(filePath, "utf8").trim();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read ${variableName}_FILE at ${filePath}: ${reason}`, {
      cause: error,
    });
  }

  if (!content) {
    throw new Error(`${variableName}_FILE (${filePath}) is empty`);
  }

  return content;
}
