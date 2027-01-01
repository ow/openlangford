import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  atomicClaims,
  blockClaims,
  decisionBlocks,
  decisionsIn,
  instruments,
  legislativeProof,
  motionClaims,
  tidy,
} from "~/services/record-decisions.server";

// The pipeline's rules.py reads this same file (apps/pipeline/tests/ledger/test_rules.py).
const shared = JSON.parse(
  readFileSync(resolve(__dirname, "../../../../shared/fixtures/legislative-decisions.json"), "utf8"),
) as {
  claims: { name: string; text: string; result: string; expect: Record<string, unknown>[] }[];
  blocks: { name: string; text: string; expect: { body: string | null; result: string }[] }[];
  records: { name: string; text: string; expect: Record<string, unknown>[] }[];
};
const claimText = (name: string) => shared.claims.find((c) => c.name.includes(name))!.text;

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
  // A whole record: each motion read under the heading the minutes print over it.
  it.each(shared.records.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const claims = decisionBlocks(c.text).flatMap((b) => (b.body ? blockClaims(b) : []));
    expect(claims).toHaveLength(c.expect.length);
    claims.forEach((claim, i) => expect(claim).toMatchObject(c.expect[i]));
  });
  it("names the amending bylaw and not its parent, a series number or an amendment number", () => {
    expect(instruments(claimText("1819 / 2267"))).toEqual(["Bylaw 2267"]);
    expect(instruments(claimText("Bylaw 2147, Amendment No. 1, Bylaw 2207"))).toEqual(["Bylaw 2207"]);
    expect(instruments(claimText("CRD Bylaw 4719"))).toEqual(["Bylaw 4719"]);
    expect(instruments("That Council adopt Bylaw No. 2068 and Bylaw No. 2074.")).toEqual(["Bylaw 2068", "Bylaw 2074"]);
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
    expect(proof).toMatchObject({
      verdict: "states",
      proofs: [{ kind: "adopted", instruments: ["Bylaw 1748"] }],
      statement: "Council adopted Bylaw 1748.",
      unproved: [],
    });
    expect(legislativeProof(millstream, adopted(1748))?.verdict).toBe("states");
  });
  it("accepts the Strandlund adoption through the OCR join and ignores its neighbours", () => {
    expect(legislativeProof("THATCouncil adopt Bylaw No. 2074. Motion CARRIED.", adopted(2074))?.verdict).toBe(
      "states",
    );
    expect(legislativeProof(bylawsSection, adopted(2074))?.verdict).toBe("states");
    // The same section read against a bylaw that was only given readings there: a final no, not a question for a model.
    expect(legislativeProof(bylawsSection, adopted(2077))).toEqual({
      verdict: "does_not_state",
      reason: "The quoted motion takes a different step on this bylaw or file.",
    });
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
  it("leaves what it cannot read to the model", () => {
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
    // Only a heading names the bylaw; the motion says "the bylaw". The rules do not guess which.
    expect(
      legislativeProof("BYLAW NO. 1748 (ADOPTION)\nMOVED BY: COUNCILLOR WADE\nSECONDED: COUNCILLOR SEATON\nThat the bylaw be adopted.\nCARRIED.", adopted(1748)),
    ).toBeNull();
    // Prose in a staff report is not a recorded outcome.
    expect(legislativeProof("Staff recommend that Council adopt Bylaw No. 1748, carried over from May.", adopted(1748))).toBeNull();
  });
  it("says a final no to a defeated or conditional adoption", () => {
    expect(legislativeProof("That Council adopt Bylaw No. 1999. DEFEATED.", adopted(1999))).toEqual({
      verdict: "does_not_state",
      reason: "The quoted motion does not print a result that passes this step.",
    });
    expect(
      legislativeProof("That Council adopt Bylaw No. 1888 subject to registration of the plan. CARRIED.", adopted(1888)),
    ).toEqual({ verdict: "does_not_state", reason: "The quoted motion makes this step conditional." });
  });
  it("never reads consent to another body's bylaw as Council adopting it (motions 3146 and 3705)", () => {
    const no = { verdict: "does_not_state", reason: "Council consented to another body's bylaw. It did not adopt one." };
    expect(legislativeProof(claimText("CRD Bylaw 4719") + " Motion CARRIED.", adopted(4719))).toEqual(no);
    expect(legislativeProof(claimText("CRD Bylaw 4166") + " | RESULT: CARRIED", adopted(4166))).toEqual(no);
    // The numbers in the CRD bylaw's title are not Langford bylaws, so a claim about "Bylaw No. 1" names nothing.
    expect(legislativeProof(claimText("CRD Bylaw 4719") + " Motion CARRIED.", adopted(1))).toBeNull();
  });
  it("does not read adoption named as a point in time (motions 2547 and 4189)", () => {
    expect(legislativeProof(claimText("after adoption adopts nothing") + " Motion CARRIED.", adopted(2143))).toEqual({
      verdict: "does_not_state",
      reason: "The quoted motion takes a different step on this bylaw or file.",
    });
    expect(legislativeProof(claimText("a deadline counted from adoption") + " CARRIED.", adopted(2028))).toEqual({
      verdict: "does_not_state",
      reason: "The quoted motion names this bylaw or file without taking the step on it.",
    });
    // The real adoption of the same bylaw is still proved.
    expect(legislativeProof(claimText("real adoption is still read") + " Motion CARRIED.", adopted(2143))?.verdict).toBe("states");
  });
  it("proves the amending bylaw and never its parent (motions 2313 and 802)", () => {
    const tax = claimText("Bylaw 2147, Amendment No. 1, Bylaw 2207") + " Motion CARRIED.";
    expect(legislativeProof(tax, adopted(2207))).toMatchObject({ verdict: "states", statement: "Council adopted Bylaw 2207.", unproved: [] });
    expect(legislativeProof(tax, adopted(2147))).toEqual({
      verdict: "does_not_state",
      reason: "The quoted motion names this bylaw only as the one being amended. The step is taken on the amending bylaw.",
    });
    const elections = claimText("1819 / 2267") + " Motion CARRIED.";
    expect(legislativeProof(elections, adopted(2267))?.verdict).toBe("states");
    expect(legislativeProof(elections, adopted(1819))?.verdict).toBe("does_not_state");
  });
  it("checks every bylaw a statement names, and verifies nothing else it says", () => {
    const joint = "THAT Council adopt Bylaw No. 2068 and Bylaw No. 2074. Motion CARRIED.";
    expect(
      legislativeProof(joint, { outcome: "adopted", action: "Council adopted Bylaw No. 2068 and Bylaw No. 2074." }),
    ).toMatchObject({ verdict: "states", statement: "Council adopted Bylaw 2068 and Bylaw 2074.", unproved: [] });
    // One of two named bylaws is in the quote: only that one is proved.
    const two = legislativeProof("THATCouncil adopt Bylaw No. 2074. Motion CARRIED.", {
      outcome: "adopted",
      action: "Council adopted Bylaw No. 2074 and Bylaw No. 2077.",
    });
    expect(two).toMatchObject({ verdict: "states", statement: "Council adopted Bylaw 2074." });
    expect(two?.verdict === "states" && two.unproved).toEqual(["Bylaw 2077, which the quote does not record this step on"]);
    // The Strandlund run's coupled statement: adoption is proved, the land title deposit is not.
    const coupled = legislativeProof("THATCouncil adopt Bylaw No. 2074. Motion CARRIED.", {
      outcome: "adopted",
      action: "Council adopted Road Closure Bylaw No. 2074, 2022 (639 & 641 Strandlund Avenue) and the closure plan was deposited at the Land Title Office.",
    });
    expect(coupled).toMatchObject({ verdict: "states", statement: "Council adopted Bylaw 2074." });
    expect(coupled?.verdict === "states" && coupled.unproved).toEqual(['what it says beyond the step ("deposited")']);
    // A reading proved, an adoption also claimed.
    const reading = legislativeProof("That Council give Bylaw No. 1748 Second and Third Readings. CARRIED.", {
      outcome: "reading",
      action: "Council gave Bylaw No. 1748 second and third readings and adopted it.",
    });
    expect(reading).toMatchObject({ verdict: "states", statement: "Council gave Bylaw 1748 second and third reading." });
    expect(reading?.verdict === "states" && reading.unproved).toEqual(["the adoption it also names"]);
  });
  it("treats a heading that contradicts the motion as a conflict, even when the quote leaves the heading out", () => {
    const record = shared.records[0].text; // Bylaw 1596: FIRST READING over "That Council adopt"
    const no = {
      verdict: "does_not_state",
      reason:
        "The record disagrees with itself: the heading over this motion says FIRST READING, and the motion under it says otherwise. An editor has to settle it.",
    };
    expect(legislativeProof(record, adopted(1596))).toEqual(no);
    const quote = "That Council adopt Bylaw No. 1596.\n\nCARRIED.";
    expect(legislativeProof(quote, adopted(1596), record)).toEqual(no);
    // Without the record the quote alone reads as an adoption; the investigator always passes the record.
    expect(legislativeProof(quote, adopted(1596))?.verdict).toBe("states");
    // The neighbouring bylaw in the same record is untouched.
    expect(
      legislativeProof(record, { outcome: "reading", action: "Council gave Bylaw No. 1608 second and third readings." })?.verdict,
    ).toBe("states");
  });
  it("reads the Markdown minutes of October 19, 2015 and refuses both adoptions (section 42150, as stored)", () => {
    const stored = shared.records.find((r) => r.name.startsWith("Section 42150"))!.text;
    expect(decisionsIn(stored).map((d) => [d.instruments[0], d.kind, d.decided, d.conflict])).toEqual([
      ["Bylaw 1596", "adopted", false, "the heading over this motion says FIRST READING"],
      ["Bylaw 1597", "adopted", false, "the heading over this motion says FIRST READING"],
    ]);
    const conflict = { verdict: "does_not_state", reason: expect.stringContaining("the heading over this motion says FIRST READING") };
    expect(legislativeProof(stored, adopted(1596))).toEqual(conflict);
    // The quote an investigator selects holds the motion and its bold outcome, and not the heading above them.
    expect(legislativeProof("That Council adopt Bylaw No. 1597.\n\n**Carried.**", adopted(1597), stored)).toEqual(conflict);
    // A first reading is not proved from it either: neither line is taken over the other.
    expect(
      legislativeProof(stored, { outcome: "reading", action: "Council gave Bylaw No. 1596 first reading." })?.verdict,
    ).toBe("does_not_state");
  });
  it("proves no step on a bylaw that only the heading names, and keeps the step on the bylaw the motion names (section 42125)", () => {
    const stored = shared.records.find((r) => r.name.startsWith("Section 42125"))!.text;
    const nineL = stored.slice(stored.indexOf("### l)"));
    const no = {
      verdict: "does_not_state",
      reason: "The heading over the quoted motion names Bylaw 1576 and the motion is on Bylaw 1561. The passage records no step on Bylaw 1576.",
    };
    const firstReading = { outcome: "reading", action: "Council gave Bylaw No. 1576 first reading." };
    // Quoted with its heading, or as the whole section: final by rule, so no model is asked about Bylaw 1576.
    expect(legislativeProof(nineL, firstReading, stored)).toEqual(no);
    expect(legislativeProof(nineL, adopted(1576), stored)).toEqual(no);
    expect(legislativeProof(stored, adopted(1576))).toEqual(no);
    // Quoted as the motion alone: the record shows the heading it sits under.
    const motion = "That Council adopt Bylaw No. 1561.\n\n**Carried.**";
    expect(legislativeProof(motion, firstReading, stored)).toEqual(no);
    // Without the record, a motion that names only another bylaw is left to a reader, as before.
    expect(legislativeProof(motion, firstReading)).toBeNull();
    // Bylaw 1561 was adopted that night. Both passages still prove it, and only it.
    for (const quote of [nineL, motion, stored])
      expect(legislativeProof(quote, adopted(1561), stored)).toMatchObject({ verdict: "states", statement: "Council adopted Bylaw 1561.", unproved: [] });
    expect(legislativeProof(nineL, { outcome: "adopted", action: "Council adopted Bylaw No. 1561 and Bylaw No. 1576." }, stored)).toMatchObject({
      verdict: "states", statement: "Council adopted Bylaw 1561.", unproved: ["Bylaw 1576, which the quote does not record this step on"] });
    // A heading and a motion that agree are untouched.
    const agrees = nineL.replace("That Council adopt Bylaw No. 1561.", "That Council give Bylaw No. 1576 first reading.");
    expect(legislativeProof(agrees, firstReading, agrees)?.verdict).toBe("states");
  });
  it("reads a motion row under its agenda item's title (motions 7188 and 7189)", () => {
    const title = 'j) Bylaw No. 1596 "Langford Zoning Bylaw, Amendment No. 439, (734 Latoria Rd), 2015". (FIRST READING)';
    expect(motionClaims("That Council adopt Bylaw No. 1596.", "CARRIED", title)).toMatchObject([
      { kind: "adopted", decided: false, conflict: "the heading over this motion says FIRST READING" },
    ]);
    for (const clean of ["j) Bylaw No. 1596 (ADOPTION)", "BYLAWS", null, "Bylaw No. 1596 (Third Reading and Adoption)"])
      expect(motionClaims("That Council adopt Bylaw No. 1596.", "CARRIED", clean)).toMatchObject([{ decided: true, conflict: null }]);
    // The motion record and the item record as the tools print them: the title is on the first line, never in the quote.
    const no = { verdict: "does_not_state", reason: expect.stringContaining("The record disagrees with itself") };
    const motion = `Motion at Regular Council (2015-10-19), agenda item 17188: ${title}\nThat Council adopt Bylaw No. 1596.\nRESULT: CARRIED`;
    expect(legislativeProof("That Council adopt Bylaw No. 1596.\nRESULT: CARRIED", adopted(1596), motion)).toEqual(no);
    const item = `Agenda item 17188: ${title} (Regular Council, 2015-10-19)\nMOTION motion:7188: That Council adopt Bylaw No. 1596. | RESULT: CARRIED`;
    expect(legislativeProof("That Council adopt Bylaw No. 1596. | RESULT: CARRIED", adopted(1596), item)).toEqual(no);
    // The real adoption, under its own item, is still proved.
    const later = "Agenda item 27188: j) Bylaw No. 1596 (ADOPTION) (Regular Council, 2016-01-18)\nMOTION motion:7688: That Council adopt Bylaw No. 1596. | RESULT: CARRIED";
    expect(legislativeProof("That Council adopt Bylaw No. 1596. | RESULT: CARRIED", adopted(1596), later)?.verdict).toBe("states");
  });
  it("requires the reading that was claimed", () => {
    const quote = "That Council give Bylaw No. 1748 First Reading. CARRIED.";
    expect(legislativeProof(quote, { outcome: "reading", action: "Council gave Bylaw No. 1748 first reading." })?.verdict).toBe("states");
    expect(legislativeProof(quote, { outcome: "reading", action: "Council gave Bylaw No. 1748 third reading." })).toEqual({
      verdict: "does_not_state",
      reason: "The quoted motion takes a different step on this bylaw or file.",
    });
  });
  it("proves a defeat only from a defeated vote", () => {
    expect(
      legislativeProof("That Council adopt Bylaw No. 1999. DEFEATED.", { outcome: "defeated", action: "Council defeated Bylaw No. 1999." })?.verdict,
    ).toBe("states");
  });
  it("gives a decision to the file its motion names, whatever the report over it is titled (4373 West Shore Parkway)", () => {
    // Review of #143: the staff report is titled TUP26-0007, its text and motion 3959 are about TUP26-0005. Wording made up.
    const section =
      "Staff Report - TUP26-0007 - 4373 West Shore Parkway\n\nMOVED BY: COUNCILLOR WADE\nSECONDED: COUNCILLOR SEATON\n\nTHAT Council issue Temporary Use Permit No. TUP26-0005 for 4373 West Shore Parkway.\n\nMotion CARRIED.";
    expect(decisionsIn(section, "TUP 26-0007")).toEqual([]);
    expect(decisionsIn(section, "TUP 26-0005").map((d) => [d.kind, d.decided])).toEqual([["issued", true]]);
    const issued = { outcome: "approved", action: "Council issued TUP26-0007 for 988 McCallum Road." };
    expect(legislativeProof(section, issued)).toBeNull(); // not proved by rule; the investigator then refuses it on the missing number
  });
  it("reads the 3680 Trans-Canada permit as issued, and nothing about a purchase", () => {
    const quote = 'THAT Council issue TUP 19-0007 to the City of Langford for a period of 3 years. Motion CARRIED.';
    expect(legislativeProof(quote, { outcome: "approved", action: "Council issued TUP 19-0007 for three years." })?.verdict).toBe("states");
    expect(legislativeProof(quote, { outcome: "approved", action: "Council approved buying 3680 Trans-Canada Highway." })).toBeNull();
  });
});
