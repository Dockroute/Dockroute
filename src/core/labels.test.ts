import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { desiredFromContainer } from "./labels";
import type { ContainerInfo } from "./types";

function container(labels: Record<string, string>): ContainerInfo {
  return { Id: "abc123def4567890", Names: ["/whoami"], Labels: labels, State: "running" };
}

const empty = { records: [], tunnelRoutes: [] };

describe("desiredFromContainer", () => {
  let warnSpy: ReturnType<typeof spyOn> | undefined;

  afterEach(() => {
    warnSpy?.mockRestore();
    warnSpy = undefined;
  });

  test("ignores containers without dockroute.enabled", () => {
    expect(desiredFromContainer(container({}))).toEqual(empty);
    expect(desiredFromContainer(container({ "dockroute.hostname": "a.example.com" }))).toEqual(
      empty,
    );
  });

  test("builds an A record with defaults", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const { records } = desiredFromContainer(
      container({ "dockroute.enabled": "true", "dockroute.hostname": "a.example.com" }),
      { defaultTarget: "192.168.1.10" },
    );
    expect(records).toEqual([
      {
        hostname: "a.example.com",
        type: "A",
        target: "192.168.1.10",
        ttl: 300,
        source: "abc123def4567890",
      },
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("supports multiple comma-separated hostnames", () => {
    const { records } = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "a.example.com, b.example.com",
        "dockroute.target": "10.0.0.1",
      }),
    );
    expect(records.map((r) => r.hostname)).toEqual(["a.example.com", "b.example.com"]);
  });

  test("honours explicit type, target and ttl", () => {
    const [record] = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "cname.example.com",
        "dockroute.type": "cname",
        "dockroute.target": "origin.example.com",
        "dockroute.ttl": "60",
      }),
    ).records;
    expect(record).toMatchObject({ type: "CNAME", target: "origin.example.com", ttl: 60 });
  });

  test("validates targets against their record type", () => {
    for (const [type, target] of [
      ["A", "192.0.2.1"],
      ["AAAA", "2001:db8::1"],
      ["CNAME", "origin.example.com"],
    ] as const) {
      const { records } = desiredFromContainer(
        container({
          "dockroute.enabled": "true",
          "dockroute.hostname": "app.example.com",
          "dockroute.type": type,
          "dockroute.target": target,
        }),
      );
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ type, target });
    }
  });

  test("skips targets that do not match their record type", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    for (const [type, target, expected] of [
      ["A", "2001:db8::1", "IPv4 address for an A record"],
      ["AAAA", "192.0.2.1", "IPv6 address for an AAAA record"],
      ["CNAME", "192.0.2.1", "hostname for a CNAME record (use an A or AAAA record for an IP)"],
      ["CNAME", "2001:db8::1", "hostname for a CNAME record (use an A or AAAA record for an IP)"],
    ] as const) {
      expect(
        desiredFromContainer(
          container({
            "dockroute.enabled": "true",
            "dockroute.hostname": "app.example.com",
            "dockroute.type": type,
            "dockroute.target": target,
          }),
        ),
      ).toEqual(empty);
      expect(warnSpy).toHaveBeenLastCalledWith(
        `[labels] /whoami: dockroute.target "${target}" is not a valid ${expected}, skipping`,
      );
    }
  });

  test("trims explicit targets before validation and storage", () => {
    for (const [type, target, expectedTarget] of [
      ["A", " 192.0.2.1 ", "192.0.2.1"],
      ["AAAA", " 2001:db8::1 ", "2001:db8::1"],
      ["CNAME", " origin.example.com ", "origin.example.com"],
    ] as const) {
      const { records } = desiredFromContainer(
        container({
          "dockroute.enabled": "true",
          "dockroute.hostname": "app.example.com",
          "dockroute.type": type,
          "dockroute.target": target,
        }),
      );
      expect(records[0]).toMatchObject({ type, target: expectedTarget });
    }
  });

  test("treats a blank explicit target as missing", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    const withDefault = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "app.example.com",
        "dockroute.type": "CNAME",
        "dockroute.target": "   ",
      }),
      { defaultTarget: "origin.example.com" },
    );
    expect(withDefault.records[0]).toMatchObject({
      type: "CNAME",
      target: "origin.example.com",
    });
    expect(warnSpy).not.toHaveBeenCalled();

    expect(
      desiredFromContainer(
        container({
          "dockroute.enabled": "true",
          "dockroute.hostname": "app.example.com",
          "dockroute.type": "CNAME",
          "dockroute.target": "   ",
        }),
      ),
    ).toEqual(empty);
    expect(warnSpy).toHaveBeenLastCalledWith(
      "[labels] /whoami: no dockroute.target and no default target, skipping",
    );
  });

  test("validates an inherited default target", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    expect(
      desiredFromContainer(
        container({
          "dockroute.enabled": "true",
          "dockroute.hostname": "app.example.com",
          "dockroute.type": "AAAA",
        }),
        { defaultTarget: "192.0.2.1" },
      ),
    ).toEqual(empty);
    expect(warnSpy).toHaveBeenCalledWith(
      '[labels] /whoami: dockroute.target "192.0.2.1" is not a valid IPv6 address for an AAAA record, skipping',
    );
  });

  test.each(["5m", "300.5", "1e-3", "1e3", "0x10", "0", "-60", ""])(
    "warns and uses the default when an explicit ttl is invalid (%p)",
    (rawTtl) => {
      warnSpy = spyOn(console, "warn").mockImplementation(() => {});
      const [record] = desiredFromContainer(
        container({
          "dockroute.enabled": "true",
          "dockroute.hostname": "a.example.com",
          "dockroute.target": "10.0.0.1",
          "dockroute.ttl": rawTtl,
        }),
      ).records;

      expect(record?.ttl).toBe(300);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        `[labels] /whoami: invalid dockroute.ttl "${rawTtl}", using 300`,
      );
    },
  );

  test("skips when no target is resolvable or type is unsupported", () => {
    expect(
      desiredFromContainer(
        container({ "dockroute.enabled": "true", "dockroute.hostname": "a.example.com" }),
      ),
    ).toEqual(empty);
    expect(
      desiredFromContainer(
        container({
          "dockroute.enabled": "true",
          "dockroute.hostname": "a.example.com",
          "dockroute.type": "MX",
          "dockroute.target": "10.0.0.1",
        }),
      ),
    ).toEqual(empty);
  });

  test("passes provider-specific labels through", () => {
    const [record] = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "a.example.com",
        "dockroute.target": "10.0.0.1",
        "dockroute.cloudflare.proxied": "true",
      }),
    ).records;
    expect(record?.providerSpecific).toEqual({ "cloudflare.proxied": "true" });
  });

  test("builds tunnel routes for every hostname when tunnel.service is set", () => {
    const state = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "a.example.com, b.example.com",
        "dockroute.tunnel.service": "http://whoami:8080",
      }),
    );
    expect(state.records).toEqual([]);
    expect(state.tunnelRoutes).toEqual([
      { hostname: "a.example.com", service: "http://whoami:8080", source: "abc123def4567890" },
      { hostname: "b.example.com", service: "http://whoami:8080", source: "abc123def4567890" },
    ]);
  });

  test("tunnel mode wins over dockroute.type/target", () => {
    const state = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "a.example.com",
        "dockroute.tunnel.service": "https://whoami:443",
        "dockroute.type": "AAAA",
        "dockroute.target": "10.0.0.1",
      }),
    );
    expect(state.records).toEqual([]);
    expect(state.tunnelRoutes).toHaveLength(1);
  });

  test("skips invalid tunnel service URLs", () => {
    for (const service of ["whoami:8080", "ftp://whoami:21", "not a url"]) {
      expect(
        desiredFromContainer(
          container({
            "dockroute.enabled": "true",
            "dockroute.hostname": "a.example.com",
            "dockroute.tunnel.service": service,
          }),
        ),
      ).toEqual(empty);
    }
  });

  test("warns once per unknown undotted dockroute key on opted-in containers", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const state = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "a.example.com",
        "dockroute.target": "10.0.0.1",
        "dockroute.tll": "60",
        "dockroute.hostnames": "extra.example.com",
      }),
    );

    expect(state.records).toHaveLength(1);
    expect(state.records[0]).toMatchObject({
      hostname: "a.example.com",
      target: "10.0.0.1",
      ttl: 300,
    });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(
      "[labels] /whoami: unknown label dockroute.tll (typo?), ignoring",
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "[labels] /whoami: unknown label dockroute.hostnames (typo?), ignoring",
    );
  });

  test("does not warn for known keys or dotted provider hints", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const state = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "a.example.com",
        "dockroute.target": "10.0.0.1",
        "dockroute.ttl": "60",
        "dockroute.cloudflare.proxied": "true",
      }),
    );

    expect(state.records[0]?.providerSpecific).toEqual({ "cloudflare.proxied": "true" });
    expect(state.records[0]?.ttl).toBe(60);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("never warns about unknown keys when dockroute.enabled is not true", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    expect(
      desiredFromContainer(
        container({
          "dockroute.tll": "60",
          "dockroute.hostname": "a.example.com",
        }),
      ),
    ).toEqual(empty);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("lowercases a hostname and drops one trailing dot", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const state = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "WhoAmI.Example.com.",
        "dockroute.target": "10.0.0.1",
      }),
    );

    expect(state.records.map((r) => r.hostname)).toEqual(["whoami.example.com"]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("normalizes tunnel route hostnames too", () => {
    const state = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "App.Example.com.",
        "dockroute.tunnel.service": "http://app:80",
      }),
    );

    expect(state.tunnelRoutes.map((r) => r.hostname)).toEqual(["app.example.com"]);
  });

  test("drops hostnames that repeat after normalization", () => {
    const state = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "a.example.com, A.example.com., a.example.com, b.example.com",
        "dockroute.target": "10.0.0.1",
      }),
    );

    expect(state.records.map((r) => r.hostname)).toEqual(["a.example.com", "b.example.com"]);
  });

  test("skips invalid hostnames with a warning and keeps the valid ones", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const longLabel = `${"x".repeat(64)}.example.com`;
    const state = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": `bad host, -x.example.com, ${longLabel}, ok.example.com, a..example.com`,
        "dockroute.target": "10.0.0.1",
      }),
    );

    expect(state.records.map((r) => r.hostname)).toEqual(["ok.example.com"]);
    for (const bad of ["bad host", "-x.example.com", longLabel, "a..example.com"]) {
      expect(warnSpy).toHaveBeenCalledWith(
        `[labels] /whoami: invalid hostname "${bad}", skipping it`,
      );
    }
  });

  test("accepts 63-char labels, underscores and names up to 253 chars", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const label63 = "a".repeat(63);
    const long = `${label63}.${label63}.${label63}.${"b".repeat(57)}.com`; // 253 chars
    const tooLong = `c${long}`; // 254 chars
    const state = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": `_acme.example.com, ${long}, ${tooLong}`,
        "dockroute.target": "10.0.0.1",
      }),
    );

    expect(long).toHaveLength(253);
    expect(state.records.map((r) => r.hostname)).toEqual(["_acme.example.com", long]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  test("only lowercases wildcard hostnames", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const state = desiredFromContainer(
      container({
        "dockroute.enabled": "true",
        "dockroute.hostname": "*.Example.com",
        "dockroute.target": "10.0.0.1",
      }),
    );

    expect(state.records.map((r) => r.hostname)).toEqual(["*.example.com"]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("returns an empty state when every hostname is invalid", () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    expect(
      desiredFromContainer(
        container({
          "dockroute.enabled": "true",
          "dockroute.hostname": "bad host",
          "dockroute.target": "10.0.0.1",
        }),
      ),
    ).toEqual(empty);
  });
});
