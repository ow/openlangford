import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const sql = (name: string) => readFileSync(new URL(`../../../../supabase/migrations/${name}`, import.meta.url), "utf8");

it("backfills and keeps future regular council titles canonical without changing types, URLs or other titles", async () => {
  const db = new PGlite();
  try {
    const baseline = sql("20261107000000_baseline.sql");
    const slugFunctions = ["generate_slug", "trigger_meeting_slug"].map(name => {
      const source = baseline.match(new RegExp(`CREATE FUNCTION public\\.${name}\\([\\s\\S]+?\\n\\$\\$;`));
      if (!source) throw new Error(`Missing baseline slug function: ${name}`);
      return source[0];
    });
    await db.exec(`
      CREATE TYPE meeting_type AS ENUM ('Regular Council', 'Special Council', 'Public Hearing');
      CREATE TABLE meetings (
        id int PRIMARY KEY, municipality_id int NOT NULL DEFAULT 1, title text NOT NULL,
        type meeting_type NOT NULL, meeting_date date NOT NULL DEFAULT '2026-12-08', slug text
      );
      ${slugFunctions.join("\n")}
      CREATE TRIGGER trg_meeting_slug BEFORE INSERT ON meetings
        FOR EACH ROW EXECUTE FUNCTION public.trigger_meeting_slug();
      INSERT INTO meetings(id,title,type,slug) VALUES
        (1,'Regular Council','Regular Council','2026-12-08-regular-council'),
        (2,' SPECIAL TITLE ','Special Council','special'),
        (3,'  regular council meeting ','Regular Council','legacy'),
        (4,'Regular Council: Annual Review','Regular Council','annual-review'),
        (5,'Regular Council','Special Council','legacy-special');
      INSERT INTO meetings(id,title,type,meeting_date,slug) VALUES
        (110,'Regular Council','Special Council','2017-06-08','2017-06-08-special-council'),
        (339,'Regular Council','Special Council','2018-11-05','2018-11-05-special-council');
    `);
    await db.exec(sql("20261209213000_normalize_regular_council_meeting_titles.sql"));
    await db.exec(`
      INSERT INTO meetings(id,title,type,meeting_date) VALUES
        (6,'Regular Council','Regular Council','2026-12-14'),
        (7,'Public Hearing','Public Hearing','2026-12-14');
      UPDATE meetings SET title = 'Regular   Council' WHERE id = 1;
      UPDATE meetings SET title = 'Regular Council' WHERE id = 110;
    `);
    expect((await db.query("SELECT title, type, slug FROM meetings ORDER BY id")).rows).toEqual([
      {title:"Regular Council Meeting",type:"Regular Council",slug:"2026-12-08-regular-council"},
      {title:" SPECIAL TITLE ",type:"Special Council",slug:"special"},
      {title:"Regular Council Meeting",type:"Regular Council",slug:"legacy"},
      {title:"Regular Council: Annual Review",type:"Regular Council",slug:"annual-review"},
      {title:"Regular Council",type:"Special Council",slug:"legacy-special"},
      {title:"Regular Council Meeting",type:"Regular Council",slug:"2026-12-14-regular-council"},
      {title:"Public Hearing",type:"Public Hearing",slug:"2026-12-14-public-hearing"},
      {title:"Special Council Meeting",type:"Special Council",slug:"2017-06-08-special-council"},
      {title:"Inaugural Council Meeting",type:"Special Council",slug:"2018-11-05-special-council"},
    ]);
  } finally {
    await db.close();
  }
});
