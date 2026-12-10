/**
 * Renders one of the site's own pages in-process, as an anonymous visitor gets it, for checks that read a page
 * the way a resident does (services/page-check.server.ts). workers/app.ts registers the React Router handler.
 */
type Renderer = (request: Request) => Promise<Response>;
let renderer: Renderer | null = null;

export function setPageRenderer(render: Renderer) {
  renderer = render;
}

/** The in-process renderer doesn't follow redirects (unlike fetch): distinguish a moved page from a failure. */
export class PageMovedError extends Error {
  constructor(readonly path: string) {
    super("The page moved.");
    this.name = "PageMovedError";
  }
}

export async function renderPage(origin: string, path: string): Promise<string> {
  if (!renderer) throw new Error("Page rendering is not available here.");
  const url = new URL(path, origin);
  const response = await renderer(new Request(url, { headers: { Accept: "text/html" } }));
  const location = response.headers.get("Location");
  if ([301, 302, 307, 308].includes(response.status) && location) {
    const target = new URL(location, url);
    if (target.origin === url.origin && target.pathname !== url.pathname && /^\/matters\/[a-z0-9-]+$/i.test(target.pathname)) {
      throw new PageMovedError(target.pathname);
    }
  }
  if (!response.ok) throw new Error(`The page returned ${response.status}.`);
  return response.text();
}
