import { isIP, isIPv4, isIPv6 } from "node:net";
import type { ContainerInfo, DesiredState, DnsRecord, RecordType } from "./types";

const PREFIX = "dockroute.";
const RECORD_TYPES: RecordType[] = ["A", "AAAA", "CNAME"];
const DEFAULT_TTL = 300;
// DNS TTLs are whole seconds (RFC 2181 §8). Match the raw label rather than the
// parsed number: Number() also accepts "300.5", "1e3" and "0x10".
const TTL_PATTERN = /^[1-9][0-9]*$/;
// One DNS label: 1-63 chars of [a-z0-9_-], not starting or ending with '-'.
const HOSTNAME_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const MAX_HOSTNAME_LENGTH = 253;
const TUNNEL_SERVICE_SCHEMES = ["http:", "https:", "tcp:", "ssh:"];

/** Label keys with a fixed meaning; everything else under dockroute.* with a
 * dotted suffix (e.g. cloudflare.proxied) is passed through as a provider hint. */
const KNOWN_KEYS = new Set(["enabled", "hostname", "type", "target", "ttl", "tunnel.service"]);

export interface ParseOptions {
  defaultTarget?: string;
}

export const emptyDesiredState = (): DesiredState => ({ records: [], tunnelRoutes: [] });

/**
 * Turns a container's dockroute.* labels into its desired state (DNS records
 * or tunnel routes). Returns an empty state for containers that are not opted
 * in or are misconfigured (misconfiguration is logged, never fatal).
 */
export function desiredFromContainer(
  container: ContainerInfo,
  opts: ParseOptions = {},
): DesiredState {
  const labels = container.Labels ?? {};
  if (labels[`${PREFIX}enabled`] !== "true") return emptyDesiredState();

  const name = container.Names?.[0] ?? container.Id.slice(0, 12);
  warnUnknownKeys(name, labels);

  const rawHostnames = (labels[`${PREFIX}hostname`] ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  if (rawHostnames.length === 0) {
    console.warn(`[labels] ${name}: dockroute.enabled but no dockroute.hostname, skipping`);
    return emptyDesiredState();
  }
  const hostnames = normalizeHostnames(name, rawHostnames);
  if (hostnames.length === 0) return emptyDesiredState();

  const tunnelService = labels[`${PREFIX}tunnel.service`];
  if (tunnelService !== undefined) {
    return tunnelState(container, name, hostnames, tunnelService, labels);
  }
  return dnsState(container, name, hostnames, labels, opts);
}

function tunnelState(
  container: ContainerInfo,
  name: string,
  hostnames: string[],
  service: string,
  labels: Record<string, string>,
): DesiredState {
  if (labels[`${PREFIX}type`] !== undefined || labels[`${PREFIX}target`] !== undefined) {
    console.warn(
      `[labels] ${name}: dockroute.tunnel.service set, ignoring dockroute.type/dockroute.target`,
    );
  }
  if (!isValidServiceUrl(service)) {
    console.warn(
      `[labels] ${name}: invalid dockroute.tunnel.service "${service}" ` +
        `(expected ${TUNNEL_SERVICE_SCHEMES.map((s) => `${s}//`).join(", ")}), skipping`,
    );
    return emptyDesiredState();
  }

  return {
    records: [],
    tunnelRoutes: hostnames.map((hostname) => ({
      hostname,
      service,
      source: container.Id,
    })),
  };
}

function dnsState(
  container: ContainerInfo,
  name: string,
  hostnames: string[],
  labels: Record<string, string>,
  opts: ParseOptions,
): DesiredState {
  const rawType = (labels[`${PREFIX}type`] ?? "A").toUpperCase();
  if (!RECORD_TYPES.includes(rawType as RecordType)) {
    console.warn(`[labels] ${name}: unsupported record type "${rawType}", skipping`);
    return emptyDesiredState();
  }

  const target = labels[`${PREFIX}target`]?.trim() || opts.defaultTarget;
  if (!target) {
    console.warn(`[labels] ${name}: no dockroute.target and no default target, skipping`);
    return emptyDesiredState();
  }
  const type = rawType as RecordType;
  if (!isValidTarget(type, target)) {
    console.warn(
      `[labels] ${name}: dockroute.target "${target}" is not a valid ${targetRequirement(type)}, skipping`,
    );
    return emptyDesiredState();
  }

  const rawTtl = labels[`${PREFIX}ttl`];
  let ttl = DEFAULT_TTL;
  if (rawTtl !== undefined) {
    if (TTL_PATTERN.test(rawTtl)) {
      ttl = Number(rawTtl);
    } else {
      console.warn(`[labels] ${name}: invalid dockroute.ttl "${rawTtl}", using ${DEFAULT_TTL}`);
    }
  }
  const providerSpecific = providerHints(labels);

  const records: DnsRecord[] = hostnames.map((hostname) => ({
    hostname,
    type,
    target,
    ttl,
    source: container.Id,
    ...(providerSpecific ? { providerSpecific } : {}),
  }));
  return { records, tunnelRoutes: [] };
}

/**
 * DNS names are case-insensitive and providers return them lowercased, so a
 * hostname is lowercased and one trailing dot (FQDN syntax) is dropped here,
 * once, for every provider. Invalid hostnames are skipped with a warning and
 * repeats are dropped. Wildcards (`*.example.com`) are only lowercased.
 */
function normalizeHostnames(name: string, raw: string[]): string[] {
  const out: string[] = [];
  for (const original of raw) {
    let hostname = original.toLowerCase();
    if (!hostname.startsWith("*")) {
      if (hostname.endsWith(".")) hostname = hostname.slice(0, -1);
      if (!isValidHostname(hostname)) {
        console.warn(`[labels] ${name}: invalid hostname "${original}", skipping it`);
        continue;
      }
    }
    if (!out.includes(hostname)) out.push(hostname);
  }
  return out;
}

function isValidHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) return false;
  return hostname.split(".").every((label) => HOSTNAME_LABEL.test(label));
}

function isValidTarget(type: RecordType, target: string): boolean {
  switch (type) {
    case "A":
      return isIPv4(target);
    case "AAAA":
      return isIPv6(target);
    case "CNAME":
      return isIP(target) === 0;
  }
}

function targetRequirement(type: RecordType): string {
  switch (type) {
    case "A":
      return "IPv4 address for an A record";
    case "AAAA":
      return "IPv6 address for an AAAA record";
    case "CNAME":
      return "hostname for a CNAME record (use an A or AAAA record for an IP)";
  }
}

function isValidServiceUrl(service: string): boolean {
  try {
    return TUNNEL_SERVICE_SCHEMES.includes(new URL(service).protocol);
  } catch {
    return false;
  }
}

/** Warn once per unknown undotted dockroute.<key> (likely typos). Dotted
 * suffixes stay provider hints and are left alone. */
function warnUnknownKeys(name: string, labels: Record<string, string>): void {
  for (const key of Object.keys(labels)) {
    if (!key.startsWith(PREFIX)) continue;
    const suffix = key.slice(PREFIX.length);
    if (suffix.includes(".") || KNOWN_KEYS.has(suffix)) continue;
    console.warn(`[labels] ${name}: unknown label ${PREFIX}${suffix} (typo?), ignoring`);
  }
}

/** Collects dockroute.<provider>.<key> labels (e.g. cloudflare.proxied). */
function providerHints(labels: Record<string, string>): Record<string, string> | undefined {
  let hints: Record<string, string> | undefined;
  for (const [key, value] of Object.entries(labels)) {
    if (!key.startsWith(PREFIX)) continue;
    const suffix = key.slice(PREFIX.length);
    if (KNOWN_KEYS.has(suffix) || !suffix.includes(".")) continue;
    hints ??= {};
    hints[suffix] = value;
  }
  return hints;
}
