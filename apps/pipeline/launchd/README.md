# Pipeline workers (launchd)

The pipeline's background workers on the Mac. Each loads secrets from the repo root `.env` at start (nothing secret
lives here). The workers read jobs from `pipeline_jobs`; the agenda watch runs on a timer.

| Worker | Jobs | Starts | Install |
|---|---|---|---|
| `com.viewroyal.langford-quick-worker` | `fix_page`, `find_matter_links` (the site's review bar) | at login, restarts itself | `./launchd/install_quick_worker.sh` |
| `com.viewroyal.langford-archive-worker-2`, `-3` | `ingest_meeting`, `diarize_meeting` | on demand (`launchctl kickstart gui/$(id -u)/<label>`) | `./launchd/install_archive_workers.sh` |
| `com.viewroyal.langford-agenda-watch` | `main.py --upcoming-agendas` | every 2 hours, 07:05 to 21:05 | `./launchd/install_agenda_watch.sh` |

On a new machine: clone, create `apps/pipeline/.venv` (`uv sync`), put `.env` at the repo root, run the installers.
Logs go to `data/langford/logs/`.

## Agenda watch

Puts a meeting's agenda in the database as soon as the City posts it, so the meeting page (and alerts) can show
what's coming. Each run reads the eSCRIBE calendar (14 days back, 60 ahead) and, for each meeting from today on
with a posted agenda, downloads only the agenda and ingests it the normal way (agenda items, topics, map
locations, embeddings). The watcher never downloads audio or video and does not send or queue email directly.
The site's existing digest rules and delivery receipts still apply to published meetings.

- **Cheap when nothing changed.** A meeting whose stored agenda link and items are current is skipped before any
  download or model call. A new agenda link (eSCRIBE posts a revised agenda under a new document ID) re-ingests
  that meeting and updates the same agenda items.
- **No duplicate meetings.** The calendar sync's "Planned" meeting gets the agenda; the watch never adds a second
  meeting for the same eSCRIBE meeting.
- **Past meeting handoff.** For already linked Langford meetings in the last 14 days, verify posted official minutes
  before queuing a targeted intake. A calendar listing, an empty HTML viewer, and a PDF verification page do not
  count. Probe at most four documents and run at most one job per tick on the existing schedule, using a dedicated
  job type so older archive jobs cannot be drained by accident. Failures use normal queue diagnostics, with up to
  three tries and at least six hours between attempts. Transcript ingestion remains separate.
- **Official recordings.** The same 14-day sweep independently attaches a verified City recording to its
  existing meeting as soon as it is posted. It doesn't wait on minutes, download the full recording, replace a
  video that is already attached, or create a transcript or vote record.
- **Late roll calls.** For recent Langford Council meetings, the watch checks for missing minutes and
  attendance. It saves the City’s official HTML minutes when the exact source and date are confirmed.
  It preserves existing minutes files and does not regenerate summaries, motions, or transcripts.
- **Lock.** It runs through `main.py`, which holds `logs/pipeline.lock`: while a manual run is going the watch exits
  at once (logged as "Another pipeline run is in progress"), and a manual run started during a watch run exits the
  same way, so start it again a minute later. The archive workers don't take this lock.
- **Check by hand:** `uv run python main.py --upcoming-agendas --dry-run` prints what it would do, writing nothing.
- **Remove:** `launchctl bootout gui/$(id -u)/com.viewroyal.langford-agenda-watch`.

The code is `pipeline/upcoming_agendas.py`, `pipeline/past_meetings.py` and `Archiver.run_upcoming_agendas`; see also `docs/calendar-sync.md`.

## Local text generation

Set `EXTRACTION_AI_PROVIDER=ollama`, `WRITING_AI_PROVIDER=ollama`, and/or
`REVIEW_AI_PROVIDER=ollama` in the pipeline root environment. Use
`muse-glimmer-1.5:latest` for each matching `*_AI_MODEL` or leave that
stage's model blank. The request goes only to the loopback Ollama service.
No paid retry. Keep the OpenAI key for embeddings (same vector space),
PDF/image processing, audio and Decisions. The existing signed-minutes
validation and report writer are independent of these choices.

To move only meeting and agenda refinement (including its summary check and
repair), set `MEETING_EXTRACTION_AI_PROVIDER=ollama` and
`MEETING_EXTRACTION_AI_MODEL=muse-glimmer-1.5:latest`. Leave these unset to
inherit the extraction stage. The override does not change bylaw, letter,
matter name or other extraction jobs.

### Staff reviews from the website

The moderator action can offload generation to the quick worker. No inbound
network path to the Studio is required. Use the migration first; the Worker and
pipeline need their existing trusted database role, not the public client.
Set `STAFF_GLIMMER_MODEL=muse-glimmer-1.5:latest` on the Studio and
`STAFF_GLIMMER_SESSION_PORT=5432` for Supavisor session pooling (LISTEN).
Restart an idle quick worker. Then set the same `STAFF_GLIMMER_MODEL`
in the web Worker's runtime variables. Public search stays independent.

The request-scoped bridge uses an unlogged private table. No prompt or ID in
the wake-up notification. Claiming clears the input; the first read consumes
the answer. A disconnect or timeout cancels the row; the Studio sweeps expired
work on its next check. A stopped worker fails the review rather than billing
a second provider. Check the quick worker log and the Ollama model before
retrying. To revert, remove the web switch first, then the local switches and
restart the idle quick worker. No data migration or backfill is needed.

**Check is asynchronous.** Install the web dependencies and run
`./launchd/install_check_worker.sh` on the Studio. This dedicated worker
takes durable `check_page` jobs, including bulk Pre-check jobs. A tap only queues
the public path. The worker fetches the page without cookies from the fixed site
origin and runs the shared TypeScript check and source verification locally.
It calls the loopback model through the Python adapter, without a paid API key.
It saves only a completed review, guarded by the original row version and job
lease. Reloading the page reads its latest job state. A failed check is retryable;
prior flags, notes and staff decisions are preserved. Restart the check worker
after updating its checkout to rebuild its local bundle. The transient relay
above remains for interactive edit tools, not these background checks.

**Every check of a topic is followed by an investigation.** The same launcher
runs a second consumer for `investigate_matter` jobs, which the check queues
when it saves. It needs `VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY` in the Studio's
`.env`: the investigator runs with the public read key and refuses the service
key. It waits in the queue while a check, fix or missing-entry search is
pending, pauses between turns for interactive work, and stops itself inside
the 30-minute subprocess limit. Its result is merged into the page's review
only if the page has not changed since the check. There is no switch to set:
`MATTER_INVESTIGATOR_SHADOW` is no longer read. Deployment order, rollback and
what the editor sees are in `docs/matter-investigation.md`.
