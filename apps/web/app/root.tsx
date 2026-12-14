import { lazy, Suspense } from "react";
import { THEME_SCRIPT } from "./lib/theme";
import { ThemeSync } from "./components/theme-sync";
import { bannerNotice } from "./lib/notices";
import { civicToday } from "./lib/council-terms";
import { getSearchBudgetForDisplay } from "./services/search-budget.server";
import { SITE_NAME } from "./lib/site-name";
import { SITE_ORIGIN } from "./lib/og";
import { canonicalUrl } from "./lib/canonical";
import { NO_STORE } from "./lib/cache-policy";
import { DEFAULT_MUNICIPALITY } from "./lib/site-config";
import {
  isRouteErrorResponse,
  Links,
  Link,
  Meta,
  Outlet,
  redirect,
  Scripts,
  ScrollRestoration,
  useLoaderData,
  useNavigation,
  useLocation,
  useRouteError,
  useRouteLoaderData,
} from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import { createSupabaseServerClient } from "./lib/supabase.server";
import { timed } from "./lib/server-timing.server";
import { getMunicipality } from "./services/municipality";
import { emailAlertsAvailable, publicSignupsEnabled } from "./lib/features.server";
import { getUserProfile } from "./services/subscriptions";
import { getMunicipalityFromMatches } from "./lib/municipality-helpers";
import { ogImageUrl } from "./lib/og";

import { FlaskConical } from "lucide-react";

import type { Route } from "./+types/root";
import "./app.css";
import { Navbar } from "./components/navbar";
import { Footer } from "./components/footer";
import { PostHogProvider } from "./components/posthog-provider";
import { GA_INIT_SCRIPT, GA_MEASUREMENT_ID, GoogleAnalyticsPageViews, gaEnabledFor } from "./components/site-analytics";
import { getStaffRole } from "./lib/auth.server";
import { ReportIssue, ReportsEnabled } from "./components/report-issue";
import { isReviewable } from "./lib/page-review-types";

// Staff-only tools: loaded on demand so the editing dialogs don't ship to every visitor.
const PageReviewBar = lazy(() => import("./components/admin/page-review-bar").then((m) => ({ default: m.PageReviewBar })));
const InternalNoteBanner = lazy(() => import("./components/admin/internal-note-banner").then((m) => ({ default: m.InternalNoteBanner })));

export const meta: Route.MetaFunction = ({ matches, error }) => {
  // Error pages (404s, 503s) are never indexed.
  if (error) {
    const notFound = isRouteErrorResponse(error) && error.status === 404;
    return [
      { title: `${notFound ? "Page not found" : "Something went wrong"} | ${SITE_NAME}` },
      { name: "robots", content: "noindex" },
    ];
  }
  const municipality = getMunicipalityFromMatches(matches);
  const shortName = municipality?.short_name || DEFAULT_MUNICIPALITY.short_name;
  return [
    { title: `${SITE_NAME} | Council Meeting Intelligence` },
    {
      name: "description",
      content: `Searchable database of ${shortName} council meetings, voting records, and AI-powered insights.`,
    },
    { property: "og:title", content: `${SITE_NAME} | Council Meeting Intelligence` },
    {
      property: "og:description",
      content: `AI-powered civic transparency platform for the ${municipality?.name || DEFAULT_MUNICIPALITY.name}.`,
    },
    { property: "og:type", content: "website" },
    { property: "og:url", content: "https://openlangford.ca" },
    { property: "og:site_name", content: `${SITE_NAME}` },
    { property: "og:image", content: ogImageUrl("Langford council meetings, decisions and bylaws in plain language") },
    { property: "og:image:width", content: "1200" },
    { property: "og:image:height", content: "630" },
    { name: "twitter:card", content: "summary_large_image" },
    { name: "twitter:image", content: ogImageUrl("Langford council meetings, decisions and bylaws in plain language") },
  ];
};

/** A 503 from a detail loader (database hiccup) tells crawlers when to come back. */
export const headers: Route.HeadersFunction = ({ parentHeaders, errorHeaders }) => {
  const headers = new Headers(parentHeaders);
  const retryAfter = errorHeaders?.get("Retry-After");
  if (retryAfter) {
    headers.set("Retry-After", retryAfter);
    headers.set("Cache-Control", NO_STORE);
  }
  return headers;
};

export const links: Route.LinksFunction = () => [
  { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
  { rel: "icon", href: "/favicon.ico", sizes: "48x48" },
  { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
  { rel: "preconnect", href: "https://fonts.googleapis.com" },
  {
    rel: "preconnect",
    href: "https://fonts.gstatic.com",
    crossOrigin: "anonymous",
  },
  {
    rel: "stylesheet",
    href: "https://fonts.googleapis.com/css2?family=Inter:ital,opsz,wght@0,14..32,100..900;1,14..32,100..900&display=swap",
  },
];

export async function loader({ request, context }: Route.LoaderArgs) {
  const { supabase, headers } = createSupabaseServerClient(request);
  // No Supabase auth cookie means no session: skip the auth round trip for anonymous visitors.
  const hasSession = /(?:^|;\s*)sb-[^=;]*-auth-token/.test(request.headers.get("cookie") || "");
  const [user, municipality, searchBudget] = await Promise.all([
    hasSession ? timed("root-user", supabase.auth.getUser().then(({ data }) => data.user)) : Promise.resolve(null),
    timed("root-municipality", getMunicipality(supabase)),
    timed("root-search-budget", getSearchBudgetForDisplay(context.cloudflare?.env?.AI_SEARCH_DAILY_LIMIT)),
  ]);

  // Redirect new users to onboarding if they haven't completed it
  if (user) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Don't redirect if already on onboarding, login, logout, signup, admin,
    // speaker review, or API routes.
    const skipRedirectPaths = [
      "/onboarding", "/login", "/logout", "/signup",
      // Password recovery signs the person in first; it must work before onboarding is done.
      "/forgot-password", "/reset-password", "/auth/recovery",
    ];
    const isApiRoute = pathname.startsWith("/api/") || pathname.startsWith("/email/unsubscribe/");
    const isAdminRoute = pathname.startsWith("/admin") || pathname === "/speaker-alias";
    const shouldSkipRedirect =
      skipRedirectPaths.includes(pathname) || isApiRoute || isAdminRoute;

    if (!shouldSkipRedirect) {
      const profile = await timed("root-profile", getUserProfile(supabase, user.id));
      // No profile or onboarding not completed -> redirect to onboarding
      if (!profile || !profile.onboarding_completed) {
        // Back to where they were afterwards (e.g. a report they started before signing in).
        const back = pathname === "/" ? "" : `?redirectTo=${encodeURIComponent(pathname + url.search)}`;
        throw redirect(`/onboarding${back}`, { headers });
      }
    }
  }

  const staffRole = user ? await timed("root-role", getStaffRole(user)) : null;
  return {
    user,
    municipality,
    // Any staff role: every admin control on public pages is open to moderators (servers check the role).
    isAdmin: !!staffRole,
    staffRole,
    signupsEnabled: publicSignupsEnabled(),
    emailAlertsAvailable: emailAlertsAvailable(),
    aiSearchAvailable: searchBudget.available,
  };
}

// Paths whose visit can change who is signed in or their profile/onboarding state.
const AUTH_PATHS = [
  "/login", "/logout", "/signup", "/onboarding", "/settings",
  "/forgot-password", "/reset-password", "/auth",
];
const authPath = (pathname: string) => AUTH_PATHS.some((path) => pathname === path || pathname.startsWith(path + "/"));

/**
 * The root loader (user, municipality, site flags, search budget) only changes when the session
 * does. Plain GET navigations reuse it, so client navigation fetches just the page's own loader
 * (which the edge can then serve from cache, even when signed in). It still re-runs after any
 * form submission/action, on an explicit revalidate (same URL), and around the auth pages, so
 * login, logout and onboarding update the nav.
 */
export function shouldRevalidate({ currentUrl, nextUrl, formMethod, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  if (formMethod && formMethod.toUpperCase() !== "GET") return defaultShouldRevalidate;
  if (authPath(currentUrl.pathname) || authPath(nextUrl.pathname)) return defaultShouldRevalidate;
  if (currentUrl.pathname === nextUrl.pathname && currentUrl.search === nextUrl.search) return defaultShouldRevalidate;
  return false;
}

export function Layout({ children }: { children: React.ReactNode }) {
  // One canonical URL per page (lib/canonical.ts), so the workers.dev address and filtered
  // list views aren't indexed as duplicates. Error responses get none (and are noindexed).
  const { pathname, search } = useLocation();
  const error = useRouteError();
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {!error && !pathname.startsWith("/email/unsubscribe/") && <link rel="canonical" href={canonicalUrl(pathname, search)} />}
        <Meta />
        <Links />
        <link rel="help" type="text/markdown" href={`${SITE_ORIGIN}/agents.md`} title="Public Markdown records" />
        {gaEnabledFor(pathname) && (
          <>
            <script async src={`https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`} />
            <script dangerouslySetInnerHTML={{ __html: GA_INIT_SCRIPT }} />
          </>
        )}
      </head>
      <body className="bg-surface text-zinc-900 antialiased">
        <ThemeSync />
        {children}
        <ScrollRestoration />
        <Scripts />
        {!pathname.startsWith("/email/unsubscribe/") && <PostHogProvider />}
        <GoogleAnalyticsPageViews />
      </body>
    </html>
  );
}

function NavigationProgress() {
  const navigation = useNavigation();
  const isLoading = navigation.state === "loading";

  if (!isLoading) return null;

  return (
    <div className="fixed top-0 left-0 right-0 z-[100]">
      <div className="h-1 bg-brand-600/20">
        <div className="h-full bg-brand-600 animate-[progress_2s_ease-in-out_infinite] rounded-r-full" />
      </div>
    </div>
  );
}

export default function App() {
  const root = useRouteLoaderData<typeof loader>("root");
  const { pathname } = useLocation();
  const reports = isReviewable(pathname);
  const notice = bannerNotice(civicToday());
  return (
    <ReportsEnabled.Provider value={reports}>
    <div className="min-h-screen flex flex-col">
      <NavigationProgress />
      <Navbar />
      {/* A current notice (a change to when Council meets, a chance to have a say), on every page but the notice itself. */}
      {notice && pathname !== `/notices/${notice.slug}` && (
        <Link to={`/notices/${notice.slug}`} className="block border-b border-brand-100 bg-brand-50 px-4 py-2 text-center text-sm text-brand-800 hover:bg-brand-100">
          <span className="font-semibold">Notice:</span> {notice.title}<span aria-hidden="true"> →</span>
        </Link>
      )}
      <main className="flex-1 flex flex-col">
        {root?.isAdmin && isReviewable(pathname) && <Suspense fallback={null}><InternalNoteBanner /></Suspense>}
        <Outlet />
      </main>
      <Footer />
      {root?.isAdmin && isReviewable(pathname) && <Suspense fallback={null}><PageReviewBar /></Suspense>}
      {reports && <ReportIssue />}
    </div>
    </ReportsEnabled.Provider>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
    let details = "An unexpected error occurred.";
  let stack: string | undefined;

  if (isRouteErrorResponse(error)) {
    details =
      error.status === 404
        ? "The requested page could not be found."
        : error.statusText || details;
  } else if (import.meta.env.DEV && error && error instanceof Error) {
    details = error.message;
    stack = error.stack;
  }

  const is404 = isRouteErrorResponse(error) && error.status === 404;
  const is403 = isRouteErrorResponse(error) && error.status === 403;
  const is503 = isRouteErrorResponse(error) && error.status === 503;
  return (
    <div className="min-h-screen flex flex-col">
    <Navbar />
    <main className="flex-1 bg-zinc-50">
      <div className="container mx-auto max-w-xl px-4 py-24 text-center">
        {!is503 && <p className="text-sm font-semibold text-brand-700">{is404 ? "404" : is403 ? "403" : "Something went wrong"}</p>}
        <h1 className="mt-2 text-3xl font-extrabold tracking-tight text-zinc-900 md:text-4xl">
          {is404 ? "We couldn't find that page" : is403 ? "Access restricted" : is503 ? "Open Langford is temporarily down" : "This page didn't load"}
        </h1>
        <p className="mt-3 text-base text-zinc-600">
          {is404
            ? "It may have moved, or the link might be wrong."
            : is403 ? "Your account does not have permission to open this page. Admin access requires an explicitly authorized account."
            : is503 ? "You can still find agendas, minutes and recordings in the City’s official meeting portal." : details}
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          {is503 ? (
            <a href={DEFAULT_MUNICIPALITY.meetingPortalUrl} className="rounded-full bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700">
              Open official meeting records
            </a>
          ) : (
            <>
              <a href="/" className="rounded-full bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700">
                Go home
              </a>
              <a href="/meetings" className="rounded-full border border-zinc-200 bg-surface px-4 py-2 text-sm font-semibold text-zinc-700 hover:border-brand-300 hover:text-brand-700">
                Browse meetings
              </a>
              <a href="/search" className="rounded-full border border-zinc-200 bg-surface px-4 py-2 text-sm font-semibold text-zinc-700 hover:border-brand-300 hover:text-brand-700">
                Search
              </a>
            </>
          )}
        </div>
        {stack && (
          <pre className="mt-10 w-full overflow-x-auto rounded-xl border border-zinc-200 bg-surface p-4 text-left text-xs text-zinc-600">
            <code>{stack}</code>
          </pre>
        )}
      </div>
    </main>
    <Footer />
    </div>
  );
}
