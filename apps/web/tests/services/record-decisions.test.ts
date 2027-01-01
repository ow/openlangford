import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  atomicClaims,
  decisionBlocks,
  decisionsIn,
  instruments,
  legislativeProof,
  tidy,
} from "~/services/record-decisions.server";

// The pipeline's rules.py reads this same file (apps/pipeline/tests/ledger/test_rules.py).
const shared = JSON.parse(
  readFileSync(resolve(__dirname, "../../../../shared/fixtures/legislative-decisions.json"), "utf8"),
) as {
  claims: { name: string; text: string; result: string; expect: Record<string, unknown>[] }[];
  blocks: { name: string; text: string; expect: { body: string | null; result: string }[] }[];
};

describe("legislative decision rules (shared with the pipeline)", () => {
  it.each(shared.claims.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const claims = atomicClaims(c.text, c.result);
    expect(claims).toHaveLength(c.expect.length);
    claims.forEach((claim, i) => {
      expect(claim).toMatchObject(c.expect[i]);
      expect(
        tidy(c.text)
          .slice(claim.start, claim.end)
          .replace(/^[ ,]+|[ ,]+$/g, ""),
      ).toBe(claim.quote.replace(/^[ ,]+|[ ,]+$/g, ""));
    });
  });
  it.each(shared.blocks.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const blocks = decisionBlocks(c.text);
    expect(blocks.map(({ body, result }) => ({ body, result }))).toEqual(c.expect);
    for (const b of blocks) if (b.body) expect(c.text.slice(b.start).startsWith(b.body)).toBe(true);
  });
  it("keeps order and drops city-wide bylaws", () => {
    expect(
      instruments("Zoning Bylaw No. 300, Amendment No. 514, Bylaw No. 1748 (2844 Millstream Rd), file Z17-0042"),
    ).toEqual(["Bylaw 1748", "Z 17-0042"]);
  });
});

const bylawsSection = shared.blocks[0].text; // June 6, 2022 minutes, 12.13 to 12.15, as printed
const millstream = shared.blocks[2].text; // February 19, 2018 minutes

describe("decisions inside a minutes section holding several bylaws", () => {
  it("finds the Bylaw 2074 adoption and only that", () => {
    const found = decisionsIn(bylawsSection, "Bylaw 2074");
    expect(found.map(({ kind, decided, result }) => ({ kind, decided, result }))).toEqual([
      { kind: "adopted", decided: true, result: "CARRIED" },
    ]);
    expect(found[0].passage).toContain("THATCouncil adopt Bylaw No. 2074.");
    expect(found[0].passage).toMatch(/Motion CARRIED$/);
    expect(found[0].passage).not.toContain("2077");
    expect(bylawsSection.slice(found[0].blockStart).startsWith("THATCouncil adopt")).toBe(true);
  });
  it("does not give a neighbour's reading to another bylaw", () => {
    expect(decisionsIn(bylawsSection, "Bylaw 2077").map((d) => d.kind)).toEqual(["reading"]);
    expect(decisionsIn(bylawsSection, "Bylaw 2079")).toEqual([]);
  });
});

describe("proof of a legislative step from a quoted passage", () => {
  const adopted = (n: number) => ({ outcome: "adopted", action: `Council adopted Bylaw No. ${n}.` });
  it("accepts minutes recording a carried adoption (Millstream, Bylaw 1748)", () => {
    const proof = legislativeProof("That Council adopt Bylaw No. 1748.\n\n      CARRIED.", adopted(1748));
    expect(proof).toMatchObject({ verdict: "states", proof: { kind: "adopted", instruments: ["Bylaw 1748"] } });
    expect(legislativeProof(millstream, adopted(1748))?.verdict).toBe("states");
  });
  it("accepts the Strandlund adoption through the OCR join and ignores its neighbours", () => {
    expect(legislativeProof("THATCouncil adopt Bylaw No. 2074. Motion CARRIED.", adopted(2074))?.verdict).toBe(
      "states",
    );
    expect(legislativeProof(bylawsSection, adopted(2074))?.verdict).toBe("states");
    // The same section read against a bylaw that was only given readings there proves no adoption.
    expect(legislativeProof(bylawsSection, adopted(2077))).toBeNull();
  });
  it("accepts a motion record quoted with its result", () => {
    expect(legislativeProof("That Council adopt Bylaw No. 1748. | RESULT: CARRIED", adopted(1748))?.verdict).toBe(
      "states",
    );
  });
  it("calls a carried motion to consider adoption a proposal", () => {
    const quote =
      "THAT Council consider adopting Road Closure Bylaw No. 2074, 2022 (639 & 641 Strandlund Avenue). Motion CARRIED.";
    expect(legislativeProof(quote, adopted(2074))).toEqual({ verdict: "only_proposes" });
  });
  it("leaves everything it cannot read to the model", () => {
    // No result in the quote: wording alone never proves passage.
    expect(legislativeProof("That Council adopt Bylaw No. 1748.", adopted(1748))).toBeNull();
    // The claim names no instrument (the WSPR budget), or the quote is about another bylaw.
    expect(
      legislativeProof(
        "That Council approve the amendment to the West Shore Parks and Recreation 2020 Budget. CARRIED.",
        { outcome: "approved", action: "Council approved the WSPR 2020 budget amendment." },
      ),
    ).toBeNull();
    expect(legislativeProof("That Council adopt Bylaw No. 1749. CARRIED.", adopted(1748))).toBeNull();
    // A defeated or conditional adoption is not adoption.
    expect(legislativeProof("That Council adopt Bylaw No. 1999. DEFEATED.", adopted(1999))).toBeNull();
    expect(
      legislativeProof("That Council adopt Bylaw No. 1888 subject to registration of the plan. CARRIED.", adopted(1888)),
    ).toBeNull();
    // Prose in a staff report is not a recorded outcome.
    expect(legislativeProof("Staff recommend that Council adopt Bylaw No. 1748, carried over from May.", adopted(1748))).toBeNull();
  });
  it("requires the reading that was claimed", () => {
    const quote = "That Council give Bylaw No. 1748 First Reading. CARRIED.";
    expect(legislativeProof(quote, { outcome: "reading", action: "Council gave Bylaw No. 1748 first reading." })?.verdict).toBe("states");
    expect(legislativeProof(quote, { outcome: "reading", action: "Council gave Bylaw No. 1748 third reading." })).toBeNull();
  });
  it("proves a defeat only from a defeated vote", () => {
    expect(
      legislativeProof("That Council adopt Bylaw No. 1999. DEFEATED.", { outcome: "defeated", action: "Council defeated Bylaw No. 1999." })?.verdict,
    ).toBe("states");
  });
  it("reads the 3680 Trans-Canada permit as issued, and nothing about a purchase", () => {
    const quote = 'THAT Council issue TUP 19-0007 to the City of Langford for a period of 3 years. Motion CARRIED.';
    expect(legislativeProof(quote, { outcome: "approved", action: "Council issued TUP 19-0007 for three years." })?.verdict).toBe("states");
    expect(legislativeProof(quote, { outcome: "approved", action: "Council approved buying 3680 Trans-Canada Highway." })).toBeNull();
  });
});
