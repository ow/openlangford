import { createHash } from "node:crypto";
import { readPage } from "../app/services/page-check.server";

/** A job must not publish its results for an old revision of a property. Check
 * the same inputs the verifier read, not cookies or changing hydration scripts. */
export class PageChangedError extends Error {}

export function studioSnapshot(url: URL, load: typeof fetch = fetch) {
  const address = url.pathname.startsWith("/properties/");
  const fresh = new URL(url);
  // A non-data query opts out of workers/public-meeting-cache, whose HTML
  // can predate a lead rewrite or removed row. Keep the review URL canonical.
  // A topic's investigation is tied to the fingerprint of what was read, so it reads the current page too.
  if (address || url.pathname.startsWith("/matters/")) fresh.searchParams.set("review", "1");
  let digest = "";
  async function read() {
    const response = await load(fresh, { redirect: "error", signal: AbortSignal.timeout(30000), headers: { Accept: "text/html" } });
    if (!response.ok) throw new Error("Could not load the public page.");
    const html = await response.text();
    const page = readPage(html);
    if (!page.heading) throw new Error("Missing review heading");
    const hash = createHash("sha256").update(JSON.stringify(page)).digest("hex");
    if (digest && hash !== digest) throw new PageChangedError("Page changed while checking; retry the current page");
    digest = hash;
    return html;
  }
  return {
    async render(request: Request) {
      if (request.url !== url.href) throw new Error("Unexpected page URL");
      return new Response(await read(), { headers: { "content-type": "text/html" } });
    },
    async checkedDigest() {
      if (!digest) throw new Error("Missing rendered page");
      if (address) await read();
      return digest;
    },
  };
}
