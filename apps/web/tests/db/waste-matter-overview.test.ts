import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const migration = (name: string) => readFileSync(new URL(`../../../../supabase/migrations/${name}`, import.meta.url), "utf8");

it("updates only the two stale overviews after the verified recording, preserving legal and timeline fields", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE municipalities (id integer PRIMARY KEY, slug text);
      CREATE TABLE meetings (id integer PRIMARY KEY, slug text, meeting_date date, status text, municipality_id int);
      CREATE TABLE agenda_items (id integer PRIMARY KEY, meeting_id integer, matter_id integer, item_order text, meta jsonb);
      CREATE TABLE matters (id integer PRIMARY KEY, municipality_id integer, slug text, status text, last_seen date, merged_into int, meta jsonb, plain_english_summary text);
      INSERT INTO municipalities VALUES (1, 'langford');
      INSERT INTO meetings VALUES (991, '2026-12-08-regular-council', '2026-12-08', 'Occurred', 1);
      INSERT INTO agenda_items VALUES (13775, 991, 195, '12.1', '{}');
      INSERT INTO matters VALUES
        (195, 1, 'waste-management-contract-scope', 'Active', '2026-12-08', null,
          '{"status_line":"Report received Jun 15, 2026; staff plan to seek proposals with Colwood."}',
          'Langford is exploring a contracted curbside garbage and organics service for residences with six units or less, replacing the current system of separate private subscriptions. Three preliminary service models estimated annual costs per serviced dwelling of $239.87, $283.91 and $254.86; actual costs will depend on contractor proposals.'),
        (1665, 1, 'residential-garbage-and-organics-collection', 'Adopted', '2026-10-05', null,
          '{"status_line":"Bylaw adopted October 5, 2026; a collection contract had not yet been awarded.","timeline_headlines":{"6740":"Municipal waste collection bylaw adopted"}}',
          'A municipally contracted curbside garbage and organics service will be required for residential properties with up to six units, with some exemptions possible. Staff expect the fee to be under $300.00 per year and say coordinated collection could reduce average costs, truck traffic and illegal dumping.');
    `);
    const read = async () => (await db.query("SELECT status, last_seen::text, meta, plain_english_summary FROM matters ORDER BY id")).rows;
    const before = await read();
    const fix = migration("20261209220000_update_waste_matter_summaries_after_procurement.sql");
    await db.exec(fix);
    expect(await read()).toEqual(before);
    await db.exec("UPDATE agenda_items SET meta = '{\"recording_recap\":{\"entries\":[{\"itemId\":13775,\"seconds\":12099}]}}'");
    await db.exec(fix);
    const after = await read();
    expect(after).toEqual([
      expect.objectContaining({
        status: "Active", last_seen: "2026-12-08",
        meta: expect.objectContaining({ status_line: expect.stringContaining("no contract awarded") }),
        plain_english_summary: expect.stringContaining("closed the procurement"),
      }),
      expect.objectContaining({
        status: "Adopted", last_seen: "2026-10-05",
        meta: expect.objectContaining({
          status_line: expect.stringContaining("did not repeal Bylaw 2299"),
          timeline_headlines: { "6740": "Municipal waste collection bylaw adopted" },
        }),
        plain_english_summary: expect.stringContaining("asked staff to bring back a separate repeal bylaw"),
      }),
    ]);
    expect((await db.query("SELECT id,matter_id FROM agenda_items")).rows).toEqual([{ id: 13775, matter_id: 195 }]);
    await db.exec(fix);
    expect(await read()).toEqual(after);
  } finally {
    await db.close();
  }
});
