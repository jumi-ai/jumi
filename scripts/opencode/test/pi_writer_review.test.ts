import { describe, expect, test } from "bun:test";
import { INDEPENDENT_REVIEW_FALLBACK_LINE } from "../src/independent_review_fallback.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import {
  orderPiWorkerRouteNames,
  PI_WRITER_REVIEW_ROUTING_ENV,
  piApplyReviewDisclosure,
  piFailedRouteFromPrevError,
  piFamilyForRouteName,
  piIsSameFamilyReview,
  piStableUnitInterval,
  piWriterFamiliesFromLookup,
  piWriterReviewRoutingEnabled,
  resolvePiReviewRouteNames,
} from "../src/pi_writer_review.ts";
import type { ProvenanceLookup } from "../src/provenance.ts";

const ZEN = "https://opencode.ai/zen/v1";

function catalog(): PiProfileCatalog {
  return {
    "route-a": {
      provider: "alpha",
      model: "m1",
      endpoint: ZEN,
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:A",
      scopes: ["public", "private"],
    },
    "route-b": {
      provider: "beta",
      model: "m2",
      endpoint: ZEN,
      fundingPool: "pool-b",
      payer: "payer-b",
      credentialRef: "env:B",
      scopes: ["public", "private"],
    },
  };
}

function knownLookup(writerType: string, writerModel: string, head = "abc123"): ProvenanceLookup {
  return {
    status: "known",
    forge: "gitea",
    owner: "o",
    repo: "r",
    prNumber: 1,
    branch: "feature",
    headSha: head,
    contributors: [{ type: writerType, model: writerModel }],
    publisher: null,
  };
}

describe("pi writer/reviewer toggle", () => {
  test("default off, only 1 enables", () => {
    expect(piWriterReviewRoutingEnabled({})).toBe(false);
    expect(piWriterReviewRoutingEnabled({ [PI_WRITER_REVIEW_ROUTING_ENV]: "" })).toBe(false);
    expect(piWriterReviewRoutingEnabled({ [PI_WRITER_REVIEW_ROUTING_ENV]: "0" })).toBe(false);
    expect(piWriterReviewRoutingEnabled({ [PI_WRITER_REVIEW_ROUTING_ENV]: "1" })).toBe(true);
    expect(PI_WRITER_REVIEW_ROUTING_ENV).toBe("JUMI_PI_WRITER_REVIEW_ROUTING");
  });

  test("family ignores effort/payer/pool/credential", () => {
    expect(piFamilyForRouteName(catalog(), "route-a")).toBe("alpha|m1");
    expect(piFamilyForRouteName(catalog(), "route-b")).toBe("beta|m2");
    expect(piFamilyForRouteName(catalog(), "missing")).toBeUndefined();
  });

  test("worker disabled keeps order, singleton stays compatible", () => {
    expect(orderPiWorkerRouteNames({ names: ["route-a", "route-b"], catalog: catalog(), enabled: false })).toEqual([
      "route-a",
      "route-b",
    ]);
    expect(
      orderPiWorkerRouteNames({ names: ["route-a"], catalog: catalog(), enabled: true, random: () => 0.99 })
    ).toEqual(["route-a"]);
  });

  test("implement random start proves both pairings", () => {
    const cat = catalog();
    expect(
      orderPiWorkerRouteNames({ names: ["route-a", "route-b"], catalog: cat, enabled: true, random: () => 0 })
    ).toEqual(["route-a", "route-b"]);
    expect(
      orderPiWorkerRouteNames({ names: ["route-a", "route-b"], catalog: cat, enabled: true, random: () => 0.99 })
    ).toEqual(["route-b", "route-a"]);
  });

  test("implement retries keep the choice past the failed route without re-consulting random", () => {
    const cat = catalog();
    let calls = 0;
    const random = () => {
      calls++;
      return 0;
    };
    expect(
      orderPiWorkerRouteNames({
        names: ["route-a", "route-b"],
        catalog: cat,
        enabled: true,
        random,
        failedRouteName: "route-a",
      })
    ).toEqual(["route-b", "route-a"]);
    expect(calls).toBe(0);
  });

  test("stable hash keeps retries deterministic without injected random", () => {
    const cat = catalog();
    const first = orderPiWorkerRouteNames({
      names: ["route-a", "route-b"],
      catalog: cat,
      enabled: true,
      stableKey: "o/r#1:implement",
    });
    const second = orderPiWorkerRouteNames({
      names: ["route-a", "route-b"],
      catalog: cat,
      enabled: true,
      stableKey: "o/r#1:implement",
    });
    expect(first).toEqual(second);
    expect(piStableUnitInterval("o/r#1:implement")).toBeGreaterThanOrEqual(0);
    expect(piStableUnitInterval("o/r#1:implement")).toBeLessThan(1);
  });

  test("follow-up prefers recorded writer family when still eligible", () => {
    const cat = catalog();
    expect(
      orderPiWorkerRouteNames({
        names: ["route-a", "route-b"],
        catalog: cat,
        enabled: true,
        writerFamilies: ["beta|m2"],
      })
    ).toEqual(["route-b", "route-a"]);
    expect(
      orderPiWorkerRouteNames({
        names: ["route-a", "route-b"],
        catalog: cat,
        enabled: true,
        writerFamilies: ["beta|m2"],
        random: () => 0,
      })
    ).toEqual(["route-b", "route-a"]);
  });

  test("follow-up falls back to ordinary chain when writer family is gone", () => {
    expect(
      orderPiWorkerRouteNames({
        names: ["route-a", "route-b"],
        catalog: catalog(),
        enabled: true,
        writerFamilies: ["gamma|m9"],
      })
    ).toEqual(["route-a", "route-b"]);
  });

  test("follow-up with gone writer still rotates past the failed route", () => {
    let calls = 0;
    const random = () => {
      calls++;
      return 0;
    };
    expect(
      orderPiWorkerRouteNames({
        names: ["route-a", "route-b"],
        catalog: catalog(),
        enabled: true,
        random,
        failedRouteName: "route-a",
        writerFamilies: ["gamma|m9"],
      })
    ).toEqual(["route-b", "route-a"]);
    expect(calls).toBe(0);
  });

  test("follow-up rotates past the failed route when it is the sticky writer", () => {
    let calls = 0;
    const random = () => {
      calls++;
      return 0;
    };
    expect(
      orderPiWorkerRouteNames({
        names: ["route-a", "route-b"],
        catalog: catalog(),
        enabled: true,
        random,
        failedRouteName: "route-b",
        writerFamilies: ["beta|m2"],
      })
    ).toEqual(["route-a", "route-b"]);
    expect(calls).toBe(0);
  });

  test("failed route marker parses pi:name", () => {
    expect(piFailedRouteFromPrevError(null)).toBeUndefined();
    expect(piFailedRouteFromPrevError("pi worker failed: boom")).toBeUndefined();
    expect(piFailedRouteFromPrevError("quota pi:route-b backoff")).toBe("route-b");
    expect(piFailedRouteFromPrevError("pi:route-b failed")).toBe("route-b");
  });

  test("failed route marker ignores pi: inside other words", () => {
    expect(piFailedRouteFromPrevError("api: route-a")).toBeUndefined();
    expect(piFailedRouteFromPrevError("api:route-a")).toBeUndefined();
    expect(piFailedRouteFromPrevError("copy: route-a failed")).toBeUndefined();
    expect(piFailedRouteFromPrevError("happy:route-a broke")).toBeUndefined();
    expect(
      orderPiWorkerRouteNames({
        names: ["route-a", "route-b"],
        catalog: catalog(),
        enabled: true,
        random: () => 0,
        failedRouteName: piFailedRouteFromPrevError("api: route-a"),
      })
    ).toEqual(["route-a", "route-b"]);
  });

  test("writer families dedupe contributors plus publisher", () => {
    const lookup: ProvenanceLookup = {
      ...knownLookup("alpha", "m1"),
      contributors: [
        { type: "alpha", model: "m1" },
        { type: "alpha", model: "m1" },
      ],
      publisher: { type: "beta", model: "m2" },
    };
    expect(piWriterFamiliesFromLookup(lookup)).toEqual(["alpha|m1", "beta|m2"]);
  });
});

describe("pi review routing", () => {
  test("disabled keeps ordinary chain", () => {
    const out = resolvePiReviewRouteNames({
      names: ["route-a", "route-b"],
      catalog: catalog(),
      provenance: knownLookup("alpha", "m1"),
      enabled: false,
    });
    expect(out.routes).toEqual(["route-a", "route-b"]);
    expect(out.fallbackAtSelection).toBe(false);
  });

  test("unknown/pending/failed use ordinary chain with diagnostic and never refuse", () => {
    const base = knownLookup("alpha", "m1");
    const unknown: ProvenanceLookup = { ...base, status: "unknown", contributors: [], publisher: null };
    const pending: ProvenanceLookup = { ...base, status: "pending", jobId: 7, jobKind: "implement" };
    const failed: ProvenanceLookup = { ...base, status: "failed" };
    for (const provenance of [unknown, pending, failed]) {
      const out = resolvePiReviewRouteNames({
        names: ["route-a", "route-b"],
        catalog: catalog(),
        provenance,
        enabled: true,
      });
      expect(out.routes).toEqual(["route-a", "route-b"]);
      expect(out.fallbackAtSelection).toBe(false);
      expect(out.diagnostic).toContain("ordinary reviewer chain applies with independence not attested");
    }
    expect(
      resolvePiReviewRouteNames({
        names: ["route-a", "route-b"],
        catalog: catalog(),
        provenance: unknown,
        enabled: true,
      }).diagnostic
    ).toContain("provenance-unknown/independence-not-established");
  });

  test("known writer prefers non-writer families first", () => {
    const out = resolvePiReviewRouteNames({
      names: ["route-a", "route-b"],
      catalog: catalog(),
      provenance: knownLookup("alpha", "m1"),
      enabled: true,
    });
    expect(out.routes).toEqual(["route-b", "route-a"]);
    expect(out.writerFamilies).toEqual(["alpha|m1"]);
    expect(out.fallbackAtSelection).toBe(false);
  });

  test("mixed writers covering the chain fall back within the approved chain", () => {
    const lookup: ProvenanceLookup = {
      ...knownLookup("alpha", "m1"),
      contributors: [
        { type: "alpha", model: "m1" },
        { type: "beta", model: "m2" },
      ],
    };
    const out = resolvePiReviewRouteNames({
      names: ["route-a", "route-b"],
      catalog: catalog(),
      provenance: lookup,
      enabled: true,
    });
    expect(out.routes).toEqual(["route-a", "route-b"]);
    expect(out.fallbackAtSelection).toBe(true);
    expect(out.diagnostic).toContain("falling back to the whole reviewer chain");
  });

  test("same-family disclosure is parent-owned", () => {
    expect(piIsSameFamilyReview("route-a", catalog(), ["alpha|m1"])).toBe(true);
    expect(piIsSameFamilyReview("route-b", catalog(), ["alpha|m1"])).toBe(false);
    expect(piIsSameFamilyReview("route-a", catalog(), [])).toBe(false);
    const disclosed = piApplyReviewDisclosure("hello", true);
    expect(disclosed).toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
    expect(piApplyReviewDisclosure(`${disclosed}`, false)).not.toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
    expect(piApplyReviewDisclosure(`forged ${INDEPENDENT_REVIEW_FALLBACK_LINE} line`, false)).not.toContain(
      INDEPENDENT_REVIEW_FALLBACK_LINE
    );
  });
});
