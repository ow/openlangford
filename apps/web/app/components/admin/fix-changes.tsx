import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRevalidator } from "react-router";
import { ChevronLeft, ChevronRight, Eye, EyeOff } from "lucide-react";
import { diffParts, type AgentChange } from "../../lib/fix-changes";
import { recordEvidenceHref } from "../../lib/page-review-types";
import { cn } from "../../lib/utils";

/** Where a change sits on the page, by the hooks the page already renders for the check (services/page-check.server.ts
 * readPage). A removed entry has no element of its own: it is marked before the entry that followed it. */
function findTarget(change: AgentChange): HTMLElement | null {
  if (change.kind === "removed" && change.key) return null;
  if (!change.key) {
    return change.field === "badge" ? document.querySelector<HTMLElement>("[data-review-matter-badge]")
      : change.field === "status" ? [...document.querySelectorAll<HTMLElement>("#topic-status > p")].at(-1) ?? null  // under its "Status" label
      : document.getElementById("topic-summary");
  }
  const entry = document.getElementById(`timeline-${change.key}`)
    ?? [...document.querySelectorAll<HTMLElement>("[data-review-entry]")].find((el) => el.dataset.reviewEntry === change.key);
  if (!entry) return null;
  const inside = change.field === "headline" ? entry.querySelector<HTMLElement>("[data-review-agenda-headline]")
    : change.field === "description" ? entry.querySelector<HTMLElement>("[data-review-agenda-description]")
    : change.field === "decision" ? entry.querySelector<HTMLElement>(`[data-review-agenda-decision-id="${change.id}"]`)
    : null;
  return inside ?? entry.querySelector<HTMLElement>(":scope > div") ?? entry;
}

const flat = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
/** The same words, whatever the spacing: a saved change can hold "Adopted : Council" for the page's "Adopted: Council". */
const words = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, "");

/**
 * A staff-only copy of a changed element, with an empty slot where the new wording sits (a label such as "Decision:"
 * stays). The copy stands in for the element while the changes are shown; the page's own element is only hidden,
 * never rewritten, so React keeps owning it. Null when the wording can't be found in it.
 */
function copyWithSlot(target: HTMLElement, after: string): { copy: HTMLElement; slot: HTMLElement } | null {
  const copy = target.cloneNode(true) as HTMLElement;
  // The copy must not answer to the page's ids or review hooks.
  for (const el of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) {
    for (const attr of [...el.attributes]) if (attr.name === "id" || attr.name.startsWith("data-review")) el.removeAttribute(attr.name);
  }
  const nodes: { node: Text; at: number }[] = [];
  let raw = "";
  const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push({ node: n as Text, at: raw.length }); raw += n.nodeValue ?? ""; }
  if (!nodes.length) return null;
  let start = raw.indexOf(after), end = start + after.length;
  if (start < 0) {
    if (flat(raw) !== flat(after)) return null;
    start = 0; end = raw.length;
  }
  const point = (offset: number, isEnd: boolean) => {
    const hit = [...nodes].reverse().find((n) => (isEnd ? n.at < offset : n.at <= offset)) ?? nodes[0];
    return [hit.node, offset - hit.at] as const;
  };
  const range = document.createRange();
  range.setStart(...point(start, false));
  range.setEnd(...point(end, true));
  range.deleteContents();
  const slot = document.createElement("span");
  range.insertNode(slot);
  return { copy, slot };
}

/** A change as placed on the page: `host` takes its mark, `shown` is what the control scrolls to and rings. */
type Placed = { index: number; host: HTMLElement; shown: HTMLElement; how: "inline" | "line" | "box"; stale: boolean };

/**
 * After a fix, the page itself shows what the agent did, as tracked changes: in each changed text the words that went
 * are struck through and the words that came are marked, in place. Entries the fix removed or left alone get one line
 * where they sit. The controls that step from one change to the next and put the marks away are drawn into the review
 * bar (`slot`), so there is one bar. Staff only: drawn in the browser from the private review, never rendered into
 * the public page.
 */
export function FixChanges({ changes, path, slot, hidden = false }: { changes: AgentChange[]; path: string; slot: HTMLElement | null; hidden?: boolean }) {
  const [index, setIndex] = useState(0);
  const [marks, setMarks] = useState(true);
  const [placed, setPlaced] = useState<Placed[]>([]);
  // Nothing is ringed until the control is used: on arrival the page reads as tracked changes, with no boxes.
  const [stepped, setStepped] = useState(false);
  const scroll = useRef(false);
  const at = Math.min(index, changes.length - 1);

  // The review reports a finished fix before the page under it has reloaded. Marks placed against the old text would
  // all read "Edited again since the fix", so they are placed once the page's own content has settled, and again
  // whenever it reloads.
  const settled = useRevalidator().state === "idle";
  useEffect(() => {
    if (!marks || !settled) { setPlaced([]); return; }
    const undo: (() => void)[] = [];
    const next: Placed[] = [];
    changes.forEach((change, i) => {
      const target = findTarget(change);
      let shown: HTMLElement | null = target, host: HTMLElement, how: Placed["how"] = "line", stale = false;
      if (change.kind === "removed" && change.key) {
        // Where the entry was: before the one that followed it, or at the end of the timeline.
        const after = change.nextKey ? document.getElementById(`timeline-${change.nextKey}`) : null;
        const list = after?.parentElement ?? [...document.querySelectorAll<HTMLElement>('li[id^="timeline-"]')].at(-1)?.parentElement;
        if (!list) return;
        const item = document.createElement("li");
        item.className = "relative list-none pl-10";
        host = item.appendChild(document.createElement("div"));
        list.insertBefore(item, after);
        undo.push(() => item.remove());
        shown = host; how = "box";
      } else if (!target) {
        return;  // no longer on this page: the floating control says so
      } else if (change.field !== "entry" && change.kind !== "not_changed" && change.after) {
        stale = !words(target.textContent).includes(words(change.after));
        const made = stale ? null : copyWithSlot(target, change.after);
        if (made) {
          const old = target.style.display;
          target.insertAdjacentElement("afterend", made.copy);
          target.style.display = "none";
          undo.push(() => { target.style.display = old; });
          host = made.slot; shown = made.copy; how = "inline";
          undo.push(() => made.copy.remove());
        } else {
          // A headline shares a row with its outcome badge: the line goes under the row, not into it.
          const row = target.parentElement && getComputedStyle(target.parentElement).display.includes("flex") ? target.parentElement : target;
          host = document.createElement("div");
          row.insertAdjacentElement("afterend", host);
        }
      } else {
        host = document.createElement("div");
        if (change.field === "entry") target.appendChild(host); else target.insertAdjacentElement("afterend", host);
      }
      if (how === "line") undo.push(() => host.remove());
      host.dataset.fixChange = String(i);
      next.push({ index: i, host, shown: shown ?? host, how, stale });
    });
    setPlaced(next);
    return () => undo.forEach((fn) => fn());
  }, [changes, marks, settled]);

  // The change the control is at gets the one ring on the page; an entry left alone keeps a faint amber one so it
  // is not missed. Separate from placing, so stepping moves the ring without redrawing (and shifting) the marks.
  useEffect(() => {
    const undo: (() => void)[] = [];
    for (const p of placed) {
      const amber = changes[p.index]?.kind === "not_changed";
      const current = p.index === at && stepped && changes.length > 1;
      if (!current && !amber) continue;
      const el = p.shown, old = { outline: el.style.outline, outlineOffset: el.style.outlineOffset, borderRadius: el.style.borderRadius };
      // A card's own border takes the colour, so there is still one box, not two.
      Object.assign(el.style, { outline: `2px solid rgb(${amber ? "180 83 9" : "5 150 105"} / ${current ? 0.7 : 0.3})`, outlineOffset: getComputedStyle(el).borderTopWidth === "0px" ? "3px" : "-1px" },
        getComputedStyle(el).borderRadius === "0px" ? { borderRadius: "4px" } : {});
      undo.push(() => Object.assign(el.style, old));
      if (current && scroll.current) el.scrollIntoView?.({ block: "center", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    }
    scroll.current = false;
    return () => undo.forEach((fn) => fn());
  }, [placed, at, stepped, changes]);

  if (!changes.length) return null;
  // The first press goes to the first change, not past it.
  const step = (by: number) => {
    scroll.current = true;
    setMarks(true);
    setStepped(true);
    if (stepped) setIndex((at + by + changes.length) % changes.length);
  };
  // An entry's record is linked once, after its last change, not after each of them.
  const linked = (i: number) => (changes.slice(i + 1).some((c) => c.key === changes[i].key && c.ref === changes[i].ref) ? { ...changes[i], ref: null } : changes[i]);
  const offPage = marks && stepped && !placed.some((p) => p.index === at);
  const many = changes.length > 1;
  const button = "grid h-11 w-8 shrink-0 place-items-center rounded-full transition-colors hover:bg-zinc-100 active:bg-zinc-200";
  return (
    <>
      {placed.map((p) => createPortal(<Mark change={linked(p.index)} path={path} how={p.how} stale={p.stale} />, p.host, String(p.index)))}
      {offPage && !hidden && (
        <div className="fixed bottom-[calc(env(safe-area-inset-bottom)+3.25rem)] left-3 z-40 max-w-xs sm:bottom-[calc(max(1rem,env(safe-area-inset-bottom))+3.25rem)] rounded-xl border border-zinc-200 bg-surface px-3 py-2 text-xs text-zinc-700 shadow-lg print:hidden">
          <Mark change={linked(at)} path={path} how="line" stale={false} />
          <p className="mt-1 text-zinc-500">This is not on the page any more.</p>
        </div>
      )}
      {slot && createPortal(
        <>
          {many && stepped && <button type="button" onClick={() => step(-1)} aria-label="Previous change" title="Previous change" className={button}><ChevronLeft className="size-[18px]" aria-hidden="true" /></button>}
          <span aria-live="polite" aria-label={stepped && many ? `Change ${at + 1} of ${changes.length}` : undefined}
            className={cn("whitespace-nowrap tabular-nums", !(many && stepped) && "pl-2.5", !many && "pr-1")}>
            {!many ? "1 change" : stepped ? `${at + 1} of ${changes.length}` : `${changes.length} changes`}
          </span>
          {many && <button type="button" onClick={() => step(1)} aria-label="Next change" title="Next change" className={button}><ChevronRight className="size-[18px]" aria-hidden="true" /></button>}
          <button type="button" aria-pressed={marks} onClick={() => setMarks(!marks)} aria-label="Show the changes on the page" title={marks ? "Hide the changes" : "Show the changes"}
            className={cn(button, !marks && "text-zinc-400")}>
            {marks ? <Eye className="size-[18px]" aria-hidden="true" /> : <EyeOff className="size-[18px]" aria-hidden="true" />}
          </button>
        </>, slot)}
    </>
  );
}

/** One change, as it is drawn on the page: the tracked wording inline, or a single line for what has no wording. */
function Mark({ change, path, how, stale }: { change: AgentChange; path: string; how: Placed["how"]; stale: boolean }) {
  const href = change.ref ? recordEvidenceHref(path, { ref: change.ref }) : null;
  const record = href && (
    <> <a href={href} target="_blank" rel="noreferrer" title={change.ref ?? undefined}
      className="whitespace-nowrap text-xs font-medium text-brand-700 underline print:hidden">Read record</a></>
  );
  const worded = change.field !== "entry" && change.kind !== "not_changed";
  if (how === "inline") return <><Tracked before={change.before ?? ""} after={change.after ?? ""} />{record}</>;
  const label = "font-medium text-zinc-500";
  return (
    <div role="note" aria-label="Staff: what the fix did here"
      className={cn("text-left text-xs font-normal leading-relaxed text-zinc-700 print:hidden", how === "box" ? "my-3" : "mt-2")}>
      {stale ? (
        <p><span className={label}>Edited again since the fix. </span>The agent wrote: “{change.after}”</p>
      ) : change.kind === "not_changed" ? (
        <p><span className="font-medium text-amber-800">Not changed. </span>{change.note}</p>
      ) : change.kind === "removed" ? (
        <p><span className={label}>Removed by the fix. </span><del className="decoration-1">{change.before}</del>{record}</p>
      ) : worded ? (
        <p><Tracked before={change.before ?? ""} after={change.after ?? ""} />{record}</p>
      ) : (
        <p><span className={label}>Added by the fix.</span>{record}</p>
      )}
      {change.kind !== "not_changed" && !stale && change.note && <p className="text-zinc-500">{change.note}</p>}
    </div>
  );
}

/** Old and new wording as one run of text: struck through where words went, marked where words came. */
function Tracked({ before, after }: { before: string; after: string }) {
  return (
    <>
      {diffParts(before, after).map((part, i) => (
        <span key={i}>
          {i > 0 && " "}
          {part.kind === "gone" ? <del className="font-normal text-red-700/80 decoration-1">{part.text}</del>
            : part.kind === "new" ? <ins className="rounded-sm bg-emerald-600/20 no-underline">{part.text}</ins>
            : part.text}
        </span>
      ))}
    </>
  );
}
