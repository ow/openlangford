/// <reference types="@cloudflare/workers-types" />
import { createRequestHandler } from "react-router";
import apiApp from "../app/api";
import { CALENDAR_CRON, syncCalendar } from "../app/services/calendar-sync";
import { getSupabaseAdminClient } from "../app/lib/supabase.server";
import { runWithAiRequestContext } from "../app/services/ai/usage-sink.server";
import { withPublicDataCache } from "../app/services/public-data-cache.server";
import { timed, withServerTiming } from "../app/lib/server-timing.server";
import { setPageRenderer } from "../app/lib/page-render.server";
import { withAuthCookies } from "../app/lib/auth-cookies.server";
import publicContent from "../public-content-version.json";

import { EMAIL_DISPATCH_CRON, dispatchEmailAlerts } from "./email-dispatch";
import { enqueueAgendaAlerts, enqueueEnabled, enqueueMeetingEmails } from "./email-enqueue";
import { discordPostsEnabled, runDiscordPosts } from "./discord-posts";
import { negotiateMarkdown } from "./markdown-negotiation";
import { publicMeetingCache } from "./public-meeting-cache";
import { contentVersion } from "./content-version";
import { canonicalRedirect } from "./canonical-redirect";
import { posthogProxy } from "./posthog-proxy";
import { applyLogRetention, applyPrivacyRetention, purgeExpiredQuestions } from "./retention";
import { recordServerMetrics } from "./server-metrics";
import { assessNewReports } from "../app/services/data-reports.server";
import { runPrecheckQueue } from "../app/services/page-precheck.server";
import { NO_STORE } from "../app/lib/cache-policy";

declare module "react-router" {
  export interface AppLoadContext {
    cloudflare: {
      env: Env;
      ctx: ExecutionContext;
    };
  }
}

const requestHandler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE
);

type CacheVersion = { deploy?: string; stamp?: string };

async function handle(request: Request, env: Env, ctx: ExecutionContext, url: URL, { deploy, stamp }: CacheVersion) {
  // Cover paid generation and embedding-backed keyword search. The database
  // quota separately enforces the global day cap.
  if (url.pathname === "/api/search") {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    if (env.API_RATE_LIMITER && !(await env.API_RATE_LIMITER.limit({ key: `search:${ip}` })).success) {
      return new Response("Too many searches. Please try again in a minute.", {
        status: 429,
        headers: { "Retry-After": "60", "Cache-Control": NO_STORE },
      });
    }
  }
  // Delegate /api/v1/* and /api/ocd/* requests to the Hono API app
  if (url.pathname.startsWith("/api/v1/") || url.pathname === "/api/v1" || url.pathname.startsWith("/api/ocd/") || url.pathname === "/api/ocd") {
    return apiApp.fetch(request, env, ctx);
  }

  // Everything else goes to React Router. Accept: text/markdown pages are
  // rendered as HTML through the caches, then converted (Markdown for Agents).
  return negotiateMarkdown(request, (pageRequest) => publicMeetingCache(pageRequest, {
    deploy,
    stamp,
    posthogKey: env.VITE_POSTHOG_KEY,
  }, ctx, (publicRequest) =>
    // A session refreshed during the request sends its new cookies back, whatever the route returns.
    withAuthCookies(() => requestHandler(publicRequest, { cloudflare: { env, ctx } })),
  ));
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    // Page checks render a page as a signed-out visitor, without the caches (no cookies are passed on).
    setPageRenderer((pageRequest) => requestHandler(pageRequest, { cloudflare: { env, ctx } }));
    // Analytics relay first: PostHog's endpoints end in a slash, which the canonical redirect would strip.
    const relayed = await posthogProxy(request, url);
    if (relayed) return relayed;
    const redirect = canonicalRedirect(request, url);
    if (redirect) return redirect;
    // AI usage rows are written via ctx.waitUntil, labelled with the route and request id.
    const aiContext = {
      gateway: env.AI_GATEWAY_ID ? env.AI.gateway(env.AI_GATEWAY_ID) : undefined,
      waitUntil: ctx.waitUntil.bind(ctx),
      requestId: request.headers.get("cf-ray") ?? crypto.randomUUID(),
      job: url.pathname,
    };
    // Pages are keyed by deployment (+ manual content bump); public data by the manual bump only, so
    // a deploy keeps warm data. Both carry when the database last changed: newer stamps make entries
    // stale (served while a fresh copy is computed in the background), so changes show within a minute.
    const deploy = env.CF_VERSION_METADATA?.id ? `${env.CF_VERSION_METADATA.id}:${publicContent.version}` : undefined;
    return withServerTiming(async () => {
      const stamp = deploy && request.method === "GET" ? (await timed("stamp", contentVersion())) ?? undefined : undefined;
      return runWithAiRequestContext(aiContext, () => withPublicDataCache({
        request, stamp, namespace: publicContent.version, posthogKey: env.VITE_POSTHOG_KEY, waitUntil: ctx.waitUntil.bind(ctx), kv: env.PUBLIC_CACHE,
      }, () => handle(request, env, ctx, url, { deploy, stamp })));
    });
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (controller.cron === EMAIL_DISPATCH_CRON) {
      // A reading of the database host's memory, swap and disk for the admin home (every 5 minutes).
      ctx.waitUntil(recordServerMetrics(getSupabaseAdminClient()).catch((error) => {
        console.error("[Server metrics]", error instanceof Error ? error.message : "failed");
      }));
      // Readers' new data-issue reports: the agent's recommendation for the moderators' queue.
      setPageRenderer((pageRequest) => requestHandler(pageRequest, { cloudflare: { env, ctx } }));
      ctx.waitUntil(assessNewReports(getSupabaseAdminClient(), "https://openlangford.ca").then((s) => {
        if (s.assessed || s.waiting) console.log("[Reports]", JSON.stringify(s));
      }).catch((error) => { console.error("[Reports]", error instanceof Error ? error.message : "failed"); }));
      // Pages staff queued for a check ahead of review ("Pre-check" on the reviews page), a few at a time.
      ctx.waitUntil(runPrecheckQueue(getSupabaseAdminClient(), "https://openlangford.ca", !!env.STAFF_GLIMMER_MODEL).then((s) => {
        if (s.checked || s.failed) console.log("[Pre-check]", JSON.stringify(s));
      }).catch((error) => { console.error("[Pre-check]", error instanceof Error ? error.message : "failed"); }));
      // Enqueue recently held meetings, then upcoming agendas (no-op unless all gates are set), then dispatch.
      ctx.waitUntil(
        (enqueueEnabled(env)
          ? enqueueMeetingEmails(env, getSupabaseAdminClient())
              .then((s) => { if (s.calls) console.log("[Email alerts] Enqueue", JSON.stringify(s)); })
              .catch(() => { console.error("[Email alerts] Enqueue failed; will retry next run"); })
              .then(() => enqueueAgendaAlerts(env, getSupabaseAdminClient()))
              .then((s) => { if (s?.calls) console.log("[Email alerts] Agenda enqueue", JSON.stringify(s)); })
              .catch(() => { console.error("[Email alerts] Agenda enqueue failed; will retry next run"); })
          : Promise.resolve()
        ).then(() => dispatchEmailAlerts(env).catch(() => { console.error("[Email alerts] Dispatch failed; durable queue retained"); })),
      );
      // Discord meeting digests: no-op unless DISCORD_POSTS_ENABLED and the webhook secret are set.
      if (discordPostsEnabled(env)) {
        ctx.waitUntil(
          runDiscordPosts(env, getSupabaseAdminClient())
            .then((s) => { if (s.results.length) console.log("[Discord]", JSON.stringify(s)); })
            .catch(() => { console.error("[Discord] Run failed; will retry next run"); }),
        );
      }
      return;
    }
    if (controller.cron === CALENDAR_CRON) {
      ctx.waitUntil(purgeExpiredQuestions(getSupabaseAdminClient()).then(summary => {
        console.log("[Retention]", JSON.stringify(summary));
      }).catch(() => { console.error("[Retention] Purge failed; will retry next run"); }));
      ctx.waitUntil(applyPrivacyRetention(getSupabaseAdminClient()).then(summary => {
        console.log("[Retention]", JSON.stringify(summary));
      }).catch(() => { console.error("[Retention] Contact and email retention failed; will retry next run"); }));
      ctx.waitUntil(applyLogRetention(getSupabaseAdminClient()).then(summary => {
        console.log("[Retention]", JSON.stringify(summary));
      }).catch(() => { console.error("[Retention] Log retention failed; will retry next run"); }));
      ctx.waitUntil(syncCalendar(getSupabaseAdminClient(), "cron").then(result => {
        console.log("[Calendar]", JSON.stringify("result" in result ? result.result : result));
      }).catch(error => { console.error("[Calendar] Sync failed; previous schedule retained"); throw error; }));
      return;
    }
    // Keeps a Vimeo fallback proxy warm, only for deployments that configure one (not Langford).
    const baseUrl = (env as unknown as { VIMEO_PROXY_FALLBACK_URL?: string }).VIMEO_PROXY_FALLBACK_URL;
    if (!baseUrl) return;
    const url = `${baseUrl}/health`;
    console.log(`[Cron] Pinging Render fallback: ${url}`);
    ctx.waitUntil(
      fetch(url)
        .then((res) => console.log(`[Cron] Render responded: ${res.status}`))
        .catch((err) => console.warn(`[Cron] Render ping failed: ${err}`))
    );
  },
} satisfies ExportedHandler<Env>;
