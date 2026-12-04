import type { SpindleFrontendContext } from "lumiverse-spindle-types"
import { DEF_PROFILES } from "./profiles"
import type { RewriteConfig, BackendMsg, DebugEntry } from "./types"
import { sanitizeImport } from "./settings-io"
import { wc } from "./wc"
import { orderByIds, moveBefore } from "./style-order"
import { computeDiff } from "./diff"
import { pctToPos, posToPct } from "./length-scale"

interface Capture {
  chatId: string
  messageId: string
  R: string
  rs: number
  re: number
}

// Map a live selection to a message + rendered geometry, or null if the
// selection isn't fully inside a single rendered message bubble.
function captureSelection(): { cap: Capture; text: string } | null {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  const anchor = range.commonAncestorContainer
  const el = anchor.nodeType === Node.ELEMENT_NODE ? (anchor as Element) : anchor.parentElement
  // Scope to the rendered message CONTENT subtree, NOT the whole bubble. The bubble
  // ([data-message-id]) also wraps avatar/name/timestamp/token-count/buttons chrome that
  // is absent from the raw content — including it in R would misalign the splice. The
  // host marks the prose container with data-component="MessageContent". Only capture
  // selections that land inside the prose.
  const contentEl = el?.closest('[data-component="MessageContent"]') as HTMLElement | null
  if (!contentEl) return null
  const msgEl = contentEl.closest("[data-message-id]") as HTMLElement | null
  const messageId = msgEl?.getAttribute("data-message-id")
  if (!messageId) return null

  // R and [rs,re) share one coordinate space: Range.toString() over contentEl.
  const fullRange = document.createRange()
  fullRange.selectNodeContents(contentEl)
  const R = fullRange.toString()

  const startProbe = document.createRange()
  startProbe.selectNodeContents(contentEl)
  startProbe.setEnd(range.startContainer, range.startOffset)
  const rs = startProbe.toString().length

  // re MUST live in the same Range.toString() coordinate space as rs and R. Deriving it from
  // sel.toString() is the bug behind "couldn't locate" on large selections: Selection.toString()
  // inserts newlines at paragraph/block boundaries that Range.toString() omits, so on a
  // multi-paragraph message re overshoots R.length and spliceRewrite rejects the span. Probe the
  // end with a Range (like the multi-message path does) and clamp for safety.
  const endProbe = document.createRange()
  endProbe.selectNodeContents(contentEl)
  endProbe.setEnd(range.endContainer, range.endOffset)
  const re = Math.min(endProbe.toString().length, R.length)

  const text = sel.toString()
  if (!text.trim()) return null

  return { cap: { chatId: "", messageId, R, rs, re }, text }
}

// One per-message segment of a multi-bubble selection. R/rs/re share the SAME
// coordinate space (Range.toString() over the message's MessageContent subtree) as a
// single Capture, so each segment splices through the identical guarded path.
interface MultiSeg {
  messageId: string
  R: string
  rs: number
  re: number
  text: string
  output?: string
}

// Pure span-math for a multi-message segment. Given a message's full rendered content
// length `rLen`, its position in the selection (`role`), and the precomputed selection
// offsets within THIS content, return the [rs,re) sub-span:
//  - "first": selection starts inside this message and runs to its end.
//  - "last":  selection covers from this message's start up to the selection end.
//  - "middle": the message is fully enclosed → the whole content.
// `startLen` = length of a range from content-start to the selection's start container/offset
// (only meaningful for "first"); `endLen` = same to the selection's end (only for "last").
export function multiSegSpan(
  role: "first" | "middle" | "last",
  rLen: number,
  startLen: number,
  endLen: number,
): { rs: number; re: number } {
  if (role === "first") return { rs: Math.max(0, Math.min(startLen, rLen)), re: rLen }
  if (role === "last") return { rs: 0, re: Math.max(0, Math.min(endLen, rLen)) }
  return { rs: 0, re: rLen }
}

// Map a live selection that spans MULTIPLE message bubbles into one segment per touched
// message. Returns null (deferring to the single-message path) when fewer than 2 distinct
// non-empty messages are involved. Each segment carries its own R/rs/re so apply splices
// each independently through spliceRewrite's guard.
function captureMultiSelection(): { segments: MultiSeg[] } | null {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)

  // Cheap exit: if the selection begins and ends inside the same message bubble it's a
  // single-message selection — skip the full-document scan below and defer to captureSelection().
  const bubbleOf = (n: Node) => (n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement)?.closest("[data-message-id]") ?? null
  const startBubble = bubbleOf(range.startContainer)
  if (startBubble && startBubble === bubbleOf(range.endContainer)) return null

  // Collect every MessageContent subtree the selection intersects, in document order,
  // that sits inside a [data-message-id] bubble.
  const all = Array.from(document.querySelectorAll('[data-component="MessageContent"]')) as HTMLElement[]
  const touched: { el: HTMLElement; messageId: string }[] = []
  for (const el of all) {
    let intersects = false
    try { intersects = range.intersectsNode(el) } catch { intersects = false }
    if (!intersects) continue
    const msgEl = el.closest("[data-message-id]") as HTMLElement | null
    const messageId = msgEl?.getAttribute("data-message-id")
    if (!messageId) continue
    touched.push({ el, messageId })
  }
  // Distinct messages only; need ≥2 to be a multi-message selection.
  const distinctIds = new Set(touched.map((t) => t.messageId))
  if (distinctIds.size < 2) return null

  const segments: MultiSeg[] = []
  for (let i = 0; i < touched.length; i++) {
    const { el, messageId } = touched[i]
    const fullRange = document.createRange()
    fullRange.selectNodeContents(el)
    const R = fullRange.toString()

    // Determine this content's role by whether it owns the selection's start/end container.
    const hasStart = el.contains(range.startContainer)
    const hasEnd = el.contains(range.endContainer)

    let rs: number, re: number
    if (hasStart && !hasEnd) {
      // First message: selection starts here, runs to this message's end.
      const startProbe = document.createRange()
      startProbe.selectNodeContents(el)
      startProbe.setEnd(range.startContainer, range.startOffset)
      ;({ rs, re } = multiSegSpan("first", R.length, startProbe.toString().length, 0))
    } else if (hasEnd && !hasStart) {
      // Last message: from this message's start up to the selection end.
      const endProbe = document.createRange()
      endProbe.selectNodeContents(el)
      endProbe.setEnd(range.endContainer, range.endOffset)
      ;({ rs, re } = multiSegSpan("last", R.length, 0, endProbe.toString().length))
    } else if (hasStart && hasEnd) {
      // Defensive: start and end land in the same content — that's a single-message
      // selection, which the single-message path handles. Bail to it.
      return null
    } else {
      // Fully-enclosed middle message.
      ;({ rs, re } = multiSegSpan("middle", R.length, 0, 0))
    }

    const text = R.slice(rs, re)
    if (!text.trim()) continue
    segments.push({ messageId, R, rs, re, text })
  }

  if (segments.length < 2) return null
  return { segments }
}

// Re-derive the current rendered text of a message's content subtree, in the SAME
// coordinate space as a Capture's R. Used to detect that the captured message changed
// (edit/swipe/regenerate) before applying — splicing into changed content can corrupt it.
// Returns null if the message is no longer on screen.
function liveRenderedFor(messageId: string): string | null {
  const msgEl = document.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)
  const contentEl = msgEl?.querySelector('[data-component="MessageContent"]') as HTMLElement | null
  if (!contentEl) return null
  const r = document.createRange()
  r.selectNodeContents(contentEl)
  return r.toString()
}

// Frontend watchdog: re-enable Run if the backend never replies (worker torn down /
// channel dropped). Kept slightly above the backend's configurable timeout; updated
// whenever a config arrives so the two never fight.
let RUN_WATCHDOG_MS = 125_000

function renderDiff(el: HTMLElement, oldStr: string, newStr: string) {
  const ops = computeDiff(oldStr, newStr)
  el.replaceChildren()
  for (const op of ops) {
    if (op.t === "eq") el.appendChild(document.createTextNode(op.v))
    else {
      const s = document.createElement(op.t === "ins" ? "ins" : "del")
      s.textContent = op.v
      el.appendChild(s)
    }
  }
}

export function setup(ctx: SpindleFrontendContext): () => void {
  const removeStyle = ctx.dom.addStyle(`
    .rw-panel { --rw-accent: var(--lumiverse-accent, var(--lumiverse-primary)); --rw-accent-text: var(--lumiverse-primary-text, #b8a0ff); container: rw / inline-size; padding: 4px 14px 18px; display: flex; flex-direction: column; color: var(--lumiverse-text); font-size: calc(13px * var(--lumiverse-font-scale, 1)); line-height: 1.45; -webkit-font-smoothing: antialiased; }

    /* ── Sections: hairline-separated groups with uppercase headers ── */
    .rw-sec { display: flex; flex-direction: column; gap: 9px; padding: 15px 0; border-top: 1px solid var(--lumiverse-border); }
    .rw-pane > .rw-sec:first-child { border-top: 0; padding-top: 12px; }
    .rw-sec-hd { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: calc(10px * var(--lumiverse-font-scale, 1)); font-weight: 700; letter-spacing: .09em; text-transform: uppercase; color: var(--lumiverse-text-muted); margin: 0; }
    details.rw-sec { gap: 0; }
    details.rw-sec > summary { list-style: none; cursor: pointer; user-select: none; display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: calc(10px * var(--lumiverse-font-scale, 1)); font-weight: 700; letter-spacing: .09em; text-transform: uppercase; color: var(--lumiverse-text-muted); padding: 0; }
    details.rw-sec > summary::-webkit-details-marker { display: none; }
    details.rw-sec > summary::after { content: ""; flex: 0 0 auto; width: 6px; height: 6px; margin-right: 2px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor; transform: rotate(-45deg); transition: transform var(--lumiverse-transition); opacity: .85; }
    details.rw-sec[open] > summary::after { transform: rotate(45deg); }
    details.rw-sec[open] > summary { margin-bottom: 13px; }
    .rw-sec-body { display: flex; flex-direction: column; gap: 10px; }

    .rw-field { display: flex; flex-direction: column; gap: 5px; }
    .rw-fieldlbl { font-size: calc(11px * var(--lumiverse-font-scale, 1)); color: var(--lumiverse-text-muted); }
    .rw-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .rw-label { font-size: calc(11px * var(--lumiverse-font-scale, 1)); color: var(--lumiverse-text-muted); }

    /* ── Text controls ── */
    .rw-area { width: 100%; min-height: 96px; resize: vertical; padding: 9px 11px; background: var(--lumiverse-fill); color: var(--lumiverse-text); border: 1px solid var(--lumiverse-border); border-radius: var(--lumiverse-radius); font: inherit; line-height: 1.5; outline: none; box-sizing: border-box; transition: border-color var(--lumiverse-transition-fast), box-shadow var(--lumiverse-transition-fast); }
    .rw-select, .rw-input { width: 100%; padding: 8px 11px; background: var(--lumiverse-fill); color: var(--lumiverse-text); border: 1px solid var(--lumiverse-border); border-radius: var(--lumiverse-radius); font: inherit; font-size: calc(12.5px * var(--lumiverse-font-scale, 1)); outline: none; box-sizing: border-box; transition: border-color var(--lumiverse-transition-fast), box-shadow var(--lumiverse-transition-fast); }
    .rw-area:focus, .rw-select:focus, .rw-input:focus { border-color: var(--rw-accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--rw-accent) 22%, transparent); }
    .rw-area::placeholder, .rw-input::placeholder, .rw-area:-ms-input-placeholder { color: var(--lumiverse-text-muted); }
    .rw-select { appearance: none; -webkit-appearance: none; padding-right: 30px; cursor: pointer; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23ffffff' stroke-opacity='0.65' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E"); background-repeat: no-repeat; background-position: right 10px center; }
    .rw-num { width: 58px; text-align: right; padding: 6px 8px; font-size: calc(12px * var(--lumiverse-font-scale, 1)); font-variant-numeric: tabular-nums; -moz-appearance: textfield; }
    .rw-num::-webkit-inner-spin-button, .rw-num::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }

    /* ── Buttons ── */
    .rw-btns { display: flex; gap: 7px; flex-wrap: wrap; }
    .rw-btn { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; gap: 5px; padding: 5px 10px; border-radius: var(--lumiverse-radius); border: 1px solid var(--lumiverse-border); background: var(--lumiverse-fill); color: var(--lumiverse-text); cursor: pointer; font: inherit; font-size: calc(11.5px * var(--lumiverse-font-scale, 1)); line-height: 1.2; transition: background var(--lumiverse-transition-fast), border-color var(--lumiverse-transition-fast), color var(--lumiverse-transition-fast), filter var(--lumiverse-transition-fast); }
    .rw-btn:hover:not(:disabled) { background: var(--lumiverse-fill-hover); border-color: var(--lumiverse-border-hover); }
    .rw-btn:active:not(:disabled) { transform: translateY(1px); }
    .rw-btn:disabled { opacity: .4; cursor: default; }
    .rw-btn.full { width: 100%; }
    .rw-btn.primary { background: color-mix(in srgb, var(--rw-accent) 86%, #000); color: #fff; border-color: transparent; font-weight: 600; }
    .rw-btn.primary:hover:not(:disabled) { filter: brightness(1.14); }
    .rw-btn.run { width: 100%; padding: 7px; font-size: calc(12.5px * var(--lumiverse-font-scale, 1)); }
    .rw-btn.accent { background: color-mix(in srgb, var(--rw-accent) 13%, transparent); border-color: color-mix(in srgb, var(--rw-accent) 32%, transparent); color: var(--rw-accent-text); font-weight: 600; }
    .rw-btn.accent:hover:not(:disabled) { background: color-mix(in srgb, var(--rw-accent) 20%, transparent); border-color: color-mix(in srgb, var(--rw-accent) 45%, transparent); }

    /* ── Pill toggle (replaces raw checkboxes) ── */
    .rw-tog { display: flex; align-items: center; gap: 9px; cursor: pointer; font-size: calc(12.5px * var(--lumiverse-font-scale, 1)); color: var(--lumiverse-text); user-select: none; white-space: nowrap; }
    .rw-tog input { position: absolute; opacity: 0; width: 0; height: 0; }
    .rw-tog-sl { position: relative; flex: 0 0 auto; width: 34px; height: 19px; border-radius: 19px; background: var(--lumiverse-fill-strong); transition: background var(--lumiverse-transition); }
    .rw-tog-sl::before { content: ""; position: absolute; top: 3px; left: 3px; width: 13px; height: 13px; border-radius: 50%; background: var(--lumiverse-text-dim); transition: transform var(--lumiverse-transition), background var(--lumiverse-transition); }
    .rw-tog input:checked + .rw-tog-sl { background: color-mix(in srgb, var(--rw-accent) 42%, transparent); }
    .rw-tog input:checked + .rw-tog-sl::before { transform: translateX(15px); background: var(--rw-accent); }
    .rw-tog input:focus-visible + .rw-tog-sl { box-shadow: 0 0 0 2px color-mix(in srgb, var(--rw-accent) 35%, transparent); }
    .rw-tog-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 11px 14px; }

    /* ── Length row ── */
    .rw-len-row { display: flex; align-items: center; gap: 8px; }
    .rw-len-row .rw-num { width: 54px; }
    .rw-len-row input[type=range] { flex: 1; min-width: 70px; accent-color: var(--rw-accent); height: 4px; cursor: pointer; }

    /* ── Status lines ── */
    .rw-status { font-size: calc(11px * var(--lumiverse-font-scale, 1)); color: var(--lumiverse-text-muted); min-height: 15px; }
    .rw-status.err { color: var(--lumiverse-danger); }
    #rw-cap { color: var(--lumiverse-text-muted); }
    #rw-cap.err { color: var(--lumiverse-danger); }
    .rw-delta { font-size: calc(11px * var(--lumiverse-font-scale, 1)); color: var(--lumiverse-text-muted); font-variant-numeric: tabular-nums; }

    /* ── Diff ── */
    .rw-diff { padding: 9px 11px; background: var(--lumiverse-fill); border: 1px solid var(--lumiverse-border); border-radius: var(--lumiverse-radius); font-size: calc(13px * var(--lumiverse-font-scale, 1)); line-height: 1.55; white-space: pre-wrap; max-height: 220px; overflow-y: auto; color: var(--lumiverse-text); }
    .rw-diff ins { background: color-mix(in srgb, var(--lumiverse-success) 24%, transparent); text-decoration: none; border-radius: 2px; }
    .rw-diff del { color: var(--lumiverse-danger); text-decoration: line-through; opacity: .8; margin-right: 3px; }

    /* ── Managed-style list items ── */
    .rw-item { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border: 1px solid var(--lumiverse-border); border-radius: var(--lumiverse-radius); background: var(--lumiverse-fill); transition: border-color var(--lumiverse-transition-fast); }
    .rw-item:hover { border-color: var(--lumiverse-border-hover); }
    .rw-item-name { flex: 1; min-width: 0; font-size: calc(12.5px * var(--lumiverse-font-scale, 1)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .rw-iconbtn { flex: 0 0 auto; width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center; padding: 0; border: 1px solid transparent; border-radius: var(--lumiverse-radius-sm); background: transparent; color: var(--lumiverse-text-muted); cursor: pointer; font-size: calc(13px * var(--lumiverse-font-scale, 1)); transition: background var(--lumiverse-transition-fast), color var(--lumiverse-transition-fast); }
    .rw-iconbtn:hover { background: var(--lumiverse-fill-hover); color: var(--lumiverse-text); }
    .rw-subhd { font-size: calc(10px * var(--lumiverse-font-scale, 1)); font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--lumiverse-text-muted); margin-top: 2px; }
    .rw-empty { font-size: calc(12px * var(--lumiverse-font-scale, 1)); line-height: 1.5; color: var(--lumiverse-text-muted); padding: 4px 2px; }

    .rw-cost-total { margin-left: auto; font-variant-numeric: tabular-nums; color: var(--lumiverse-text); font-weight: 600; }

    /* ── Tabs ── */
    .rw-tabs { display: flex; gap: 3px; background: var(--lumiverse-fill-medium); border-radius: var(--lumiverse-radius-md); padding: 3px; margin: 4px 0 2px; }
    .rw-tab { flex: 1; text-align: center; font: inherit; font-size: calc(11.5px * var(--lumiverse-font-scale, 1)); font-weight: 600; padding: 6px 4px; border: 0; border-radius: var(--lumiverse-radius-sm); background: transparent; color: var(--lumiverse-text-muted); cursor: pointer; transition: background var(--lumiverse-transition-fast), color var(--lumiverse-transition-fast); }
    .rw-tab:hover { color: var(--lumiverse-text); }
    .rw-tab.on { background: color-mix(in srgb, var(--rw-accent) 24%, transparent); color: #fff; }
    .rw-pane { display: none; flex-direction: column; }
    .rw-pane.on { display: flex; }

    /* ── Style chip grid ── */
    .rw-cgrid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .rw-chip { display: flex; align-items: center; gap: 6px; text-align: left; padding: 0 9px; height: 25px; font: inherit; font-size: calc(11.5px * var(--lumiverse-font-scale, 1)); font-weight: 600; border: 1px solid var(--lumiverse-border); border-radius: var(--lumiverse-radius); background: var(--lumiverse-fill); color: var(--lumiverse-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; transition: background var(--lumiverse-transition-fast), border-color var(--lumiverse-transition-fast), color var(--lumiverse-transition-fast); }
    .rw-chip:hover { border-color: var(--lumiverse-border-hover); background: var(--lumiverse-fill-hover); }
    .rw-chip:active { transform: translateY(1px); }
    .rw-chip.on { border-color: var(--rw-accent); background: color-mix(in srgb, var(--rw-accent) 24%, transparent); color: #fff; }
    .rw-chip.wide { grid-column: 1 / -1; }
    .rw-chip.auto { border-color: color-mix(in srgb, var(--rw-accent) 40%, transparent); background: color-mix(in srgb, var(--rw-accent) 13%, transparent); color: var(--rw-accent-text); }
    .rw-chip.auto.on { background: color-mix(in srgb, var(--rw-accent) 26%, transparent); color: #fff; }

    /* ── Taller output + compact action row ── */
    .rw-output { min-height: 150px; }
    .rw-actions { flex-wrap: nowrap; }
    .rw-actbtn { flex: 0 0 auto; width: 30px; height: 28px; padding: 0; display: inline-flex; align-items: center; justify-content: center; color: var(--lumiverse-text-muted); }
    .rw-actbtn:hover:not(:disabled) { color: var(--lumiverse-text); }
    .rw-actbtn svg { width: 15px; height: 15px; }
    .rw-mi { width: 13px; height: 13px; flex: 0 0 auto; }

    /* ── Focus rings on non-form controls (form controls/toggles already ring) ── */
    .rw-tab:focus-visible, .rw-chip:focus-visible, .rw-btn:focus-visible, .rw-iconbtn:focus-visible {
      outline: none; box-shadow: 0 0 0 2px color-mix(in srgb, var(--rw-accent) 45%, transparent);
    }

    /* ── Narrow PANEL (container-keyed, not viewport — the drawer width is independent
       of the viewport): single-column grids + larger touch targets for the most-tapped controls. ── */
    @container rw (max-width: 360px) {
      .rw-tog-grid { grid-template-columns: 1fr; }
      .rw-iconbtn { width: 34px; height: 34px; }
      .rw-actbtn { width: 38px; height: 36px; }
      .rw-tab { padding: 9px 4px; }
      .rw-actions { flex-wrap: wrap; }
    }

    /* ── B layout: the Rewrite pane is a fixed-height column; the text card takes the slack ── */
    .rw-panel { box-sizing: border-box; }
    .rw-panel [hidden] { display: none !important; }
    .rw-main.on { flex: 1 1 auto; min-height: 0; gap: 10px; padding-top: 12px; }
    .rw-top { display: flex; align-items: center; gap: 8px; }
    .rw-grow { flex: 1 1 auto; min-width: 0; }
    .rw-badge { display: inline-flex; align-items: center; gap: 6px; max-width: 70%; min-width: 0; height: 24px; padding: 0 9px; border: 0; border-radius: 99px; background: var(--lumiverse-fill-strong); color: var(--lumiverse-text-muted); font: inherit; font-size: calc(11px * var(--lumiverse-font-scale, 1)); font-weight: 600; cursor: pointer; }
    .rw-badge span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .rw-badge:hover { color: var(--lumiverse-text); }
    .rw-dot { flex: 0 0 auto; width: 6px; height: 6px; border-radius: 50%; background: var(--lumiverse-text-dim); }
    .rw-badge.ok .rw-dot { background: var(--lumiverse-success); }
    .rw-stylebox { display: flex; flex-direction: column; gap: 7px; }
    .rw-hd-acts { display: inline-flex; gap: 14px; }
    .rw-lnk { border: 0; background: none; padding: 0; font: inherit; font-size: calc(11.5px * var(--lumiverse-font-scale, 1)); font-weight: 600; letter-spacing: 0; text-transform: none; color: var(--rw-accent-text); cursor: pointer; }
    .rw-lnk:hover { text-decoration: underline; text-underline-offset: 2px; }
    .rw-lnk[aria-pressed="true"] { color: #fff; background: color-mix(in srgb, var(--rw-accent) 26%, transparent); border-radius: 5px; padding: 1px 6px; margin: -1px -6px; }
    .rw-lnk:disabled { opacity: .45; cursor: default; text-decoration: none; }
    .rw-fab { width: 48px; height: 48px; border-radius: 50%; border: 2px solid var(--lumiverse-accent, var(--lumiverse-primary)); display: grid; place-items: center; background: rgba(16, 14, 22, .92); color: #fff; box-shadow: 0 4px 14px rgba(0,0,0,.45); cursor: pointer; touch-action: none; position: relative; }
    .rw-fab.on::after { content: ""; position: absolute; top: 1px; right: 1px; width: 11px; height: 11px; border-radius: 50%; background: var(--lumiverse-success, #4ade80); border: 2px solid rgb(16, 14, 22); }
    .rw-hint { font-size: calc(11px * var(--lumiverse-font-scale, 1)); color: var(--lumiverse-text-dim); }
    .rw-mrow { display: flex; align-items: center; gap: 10px; }
    .rw-seg { display: inline-flex; flex: 0 0 auto; background: var(--lumiverse-fill-strong); border-radius: 8px; padding: 2px; }
    .rw-seg button { height: 24px; padding: 0 10px; border: 0; border-radius: 6px; background: none; color: var(--lumiverse-text-muted); font: inherit; font-size: calc(11.5px * var(--lumiverse-font-scale, 1)); font-weight: 600; white-space: nowrap; cursor: pointer; }
    .rw-seg button.on { background: var(--lumiverse-fill-hover); color: var(--lumiverse-text); }
    .rw-seg button:disabled { opacity: .4; cursor: default; }
    .rw-chip .rw-ord { display: inline-grid; place-items: center; flex: 0 0 auto; width: 15px; height: 15px; border-radius: 50%; background: var(--rw-accent); color: #fff; font-size: 9.5px; font-weight: 700; }
    .rw-chip.edit { cursor: grab; padding: 0 3px 0 6px; }
    .rw-chip.edit .rw-nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .rw-chip.edit.off .rw-nm { color: var(--lumiverse-text-dim); text-decoration: line-through; }
    .rw-chip.dragging { opacity: .45; }
    .rw-grip { display: inline-flex; color: var(--lumiverse-text-dim); }
    .rw-eye { display: grid; place-items: center; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 5px; background: none; color: var(--lumiverse-text-muted); cursor: pointer; }
    .rw-eye:hover { background: var(--lumiverse-fill-hover); color: var(--lumiverse-text); }
    .rw-card { flex: 1 1 0; min-height: 170px; display: flex; flex-direction: column; border: 1px solid var(--lumiverse-border); border-radius: var(--lumiverse-radius); background: var(--lumiverse-fill); overflow: hidden; }
    .rw-card:focus-within { border-color: var(--rw-accent); }
    .rw-card-hd { display: flex; align-items: center; gap: 8px; padding: 6px 7px; border-bottom: 1px solid var(--lumiverse-border); }
    .rw-cardtext { flex: 1 1 auto; min-height: 0; width: 100%; box-sizing: border-box; resize: none; overflow-y: auto; padding: 10px 11px; border: 0; background: transparent; color: var(--lumiverse-text); font: inherit; line-height: 1.55; outline: none; }
    .rw-card .rw-diff { max-height: none; border: 0; border-radius: 0; background: transparent; padding: 10px 11px; font-size: inherit; line-height: 1.55; }
    .rw-meta { display: flex; align-items: center; gap: 8px; min-height: 22px; }
    .rw-meta .rw-cost-total { margin-left: 0; font-weight: 500; color: var(--lumiverse-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .rw-details { display: flex; flex-direction: column; gap: 8px; padding: 10px 11px; border: 1px solid var(--lumiverse-border); border-radius: var(--lumiverse-radius); background: var(--lumiverse-fill); }
    .rw-crow { display: flex; align-items: center; gap: 9px; min-height: 20px; font-size: calc(12.5px * var(--lumiverse-font-scale, 1)); white-space: normal; }
    .rw-crow .rw-n { margin-left: auto; font-variant-numeric: tabular-nums; color: var(--lumiverse-text); }
    .rw-crow .rw-n.off { color: var(--lumiverse-text-dim); }
    .rw-fixed { color: var(--lumiverse-text-muted); padding-left: 43px; }
    .rw-tot { font-weight: 700; padding-top: 7px; border-top: 1px solid var(--lumiverse-border); }
    .rw-actions .run { flex: 1 1 auto; width: auto; }
    .rw-btn.run { position: relative; isolation: isolate; overflow: hidden; }
    .rw-btn.run::before { content: ""; position: absolute; inset: 0 auto 0 0; width: calc(var(--rw-prog, 0) * 100%); background: color-mix(in srgb, #fff 22%, transparent); z-index: -1; transition: width .4s ease-out; }
    .rw-btn.run:not(.rw-busy)::before { width: 0; transition: none; }
    .rw-sum { margin-left: auto; text-transform: none; letter-spacing: 0; font-weight: 500; font-size: calc(11px * var(--lumiverse-font-scale, 1)); max-width: 60%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .rw-pane > details.rw-sec:first-child { border-top: 0; }
    .rw-danger { color: var(--lumiverse-danger); }

    @media (prefers-reduced-motion: reduce) {
      .rw-area, .rw-select, .rw-input, .rw-btn, .rw-tab, .rw-chip, .rw-item, .rw-iconbtn, .rw-tog-sl, .rw-tog-sl::before,
      details.rw-sec > summary::after, .rw-cost > summary::before { transition: none !important; }
    }
  `)

  const TAB_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`
  const tab = ctx.ui.registerDrawerTab({
    id: "rewrite_assistant",
    title: "Rewrite",
    shortName: "Rewrite",
    description: "Rewrite selected message text with an LLM style profile",
    keywords: ["rewrite", "edit", "prose", "style"],
    iconSvg: TAB_ICON,
  })

  const root = ctx.dom.createElement("div")
  root.className = "rw-panel"

  // Inline SVG icons (stroke=currentColor so they inherit the button's text/accent color),
  // replacing the ✨/✎/✕ glyphs so the AI-action and list-row buttons match the panel's icon set.
  const SPARKLE = `<svg class="rw-mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.8 5.2 5.2 1.8-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></svg>`
  const EDIT_SVG = `<svg class="rw-mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>`
  const X_SVG = `<svg class="rw-mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>`
  const aiBtn = (label: string) => `${SPARKLE}<span>${label}</span>`

  root.innerHTML = `
    <div class="rw-tabs" id="rw-tabs" role="tablist" aria-label="Rewrite panel sections">
      <button class="rw-tab on" type="button" role="tab" id="rw-tab-rw" data-pane="rw" aria-controls="rw-pane-rw" aria-selected="true" tabindex="0">Rewrite</button>
      <button class="rw-tab" type="button" role="tab" id="rw-tab-ar" data-pane="ar" aria-controls="rw-pane-ar" aria-selected="false" tabindex="-1">Styles</button>
      <button class="rw-tab" type="button" role="tab" id="rw-tab-op" data-pane="op" aria-controls="rw-pane-op" aria-selected="false" tabindex="-1">Options</button>
    </div>

    <div class="rw-pane rw-main on" data-pane="rw" role="tabpanel" id="rw-pane-rw" aria-labelledby="rw-tab-rw" tabindex="0">
      <div class="rw-top">
        <button class="rw-badge" type="button" id="rw-conn-badge" title="Change the connection in Options"><span class="rw-dot"></span><span id="rw-conn-name">No connection</span></button>
        <span class="rw-grow"></span>
        <button class="rw-lnk" type="button" id="rw-capture" title="Capture the highlighted text (Alt+R)">Capture</button>
        <label class="rw-tog" title="Auto-capture highlighted text"><input type="checkbox" id="rw-watch" /><span class="rw-tog-sl"></span>Watch</label>
      </div>

      <div class="rw-stylebox">
        <div class="rw-sec-hd"><span>Style</span><span class="rw-hd-acts"><button class="rw-lnk" type="button" id="rw-multi" aria-pressed="false" title="Pick several styles for one run">Multi</button><button class="rw-lnk" type="button" id="rw-style-edit" aria-pressed="false" title="Reorder, show or hide styles">Edit</button></span></div>
        <select class="rw-select" id="rw-style" style="display:none;"></select>
        <div class="rw-cgrid" id="rw-style-grid"></div>
        <div class="rw-row"><button class="rw-lnk" type="button" id="rw-style-more"></button><span class="rw-hint" id="rw-edit-hint" hidden>Drag to reorder · eye to show or hide</span><button class="rw-lnk" type="button" id="rw-autostyle" title="Generate a voice style from this chat's character">Style this chat</button></div>
        <div class="rw-mrow" id="rw-multi-row" hidden><div class="rw-seg"><button type="button" class="on" id="rw-mm-order">In order</button><button type="button" id="rw-mm-merged">Merged</button></div><span class="rw-hint" id="rw-multi-hint"></span></div>
        <div id="rw-custom-wrap" style="display:none; flex-direction:column; gap:8px;">
          <select class="rw-select" id="rw-custom-saved" aria-label="Recent custom prompts"><option value="">— recent custom prompts —</option></select>
          <textarea class="rw-area" id="rw-custom" style="min-height:62px" placeholder="Type a one-off rewrite instruction…"></textarea>
          <div class="rw-btns"><button class="rw-btn accent" id="rw-refine">${aiBtn("Refine")}</button><button class="rw-btn" id="rw-save-as-style">Save as style…</button></div>
        </div>
      </div>

      <div class="rw-card">
        <div class="rw-card-hd"><div class="rw-seg" role="tablist" aria-label="Text view"><button type="button" class="on" id="rw-v-in">Original</button><button type="button" id="rw-v-out" disabled>Rewrite</button><button type="button" id="rw-v-diff" disabled>Changes</button></div><span class="rw-grow"></span><span id="rw-delta" class="rw-delta"></span></div>
        <textarea class="rw-cardtext" id="rw-input" aria-label="Text to rewrite" placeholder="Highlight text in a message (Watch on), or type here. Capture or Alt+R grabs the selection."></textarea>
        <textarea class="rw-cardtext" id="rw-output" aria-label="Rewrite" placeholder="The rewrite appears here. You can edit it before applying." style="display:none;"></textarea>
        <div id="rw-diff" class="rw-cardtext rw-diff" style="display:none;"></div>
      </div>
      <div class="rw-status" id="rw-cap" role="status" aria-live="polite" aria-atomic="true"></div>
      <div class="rw-len-row">
        <span class="rw-label">Compress</span>
        <input type="range" id="rw-len" min="0" max="100" step="1" value="50" list="rw-len-ticks" aria-label="Target length: compress or expand" />
        <span class="rw-label">Expand</span>
        <input type="number" id="rw-lenval" min="1" max="1000" value="100" class="rw-input rw-num" title="Target length % (1–1000; 100 keeps the length)" aria-label="Target length percent" />
        <datalist id="rw-len-ticks"><option value="50"></option></datalist>
      </div>

      <div class="rw-meta"><span class="rw-cost-total" id="rw-cost-total">Context · ≈ 0 tok</span><span class="rw-grow"></span><button class="rw-lnk" type="button" id="rw-details-btn" aria-expanded="false" aria-controls="rw-details">Details</button></div>
      <div class="rw-details" id="rw-details" hidden>
        <div class="rw-crow rw-fixed"><span>System prompt</span><span class="rw-n" id="rw-tok-system">—</span></div>
        <div class="rw-crow rw-fixed"><span>Selection</span><span class="rw-n" id="rw-tok-selection">—</span></div>
        <label class="rw-crow rw-tog"><input type="checkbox" id="rw-ctx-prev" /><span class="rw-tog-sl"></span><span class="rw-grow">Previous messages</span><span class="rw-n" id="rw-tok-context">—</span></label>
        <label class="rw-crow rw-tog"><input type="checkbox" id="rw-ctx-char" /><span class="rw-tog-sl"></span><span class="rw-grow">Character card</span><span class="rw-n" id="rw-tok-character">—</span></label>
        <label class="rw-crow rw-tog"><input type="checkbox" id="rw-ctx-persona" /><span class="rw-tog-sl"></span><span class="rw-grow">Persona</span><span class="rw-n" id="rw-tok-persona">—</span></label>
        <label class="rw-crow rw-tog"><input type="checkbox" id="rw-ctx-speaker" /><span class="rw-tog-sl"></span><span class="rw-grow">Speaker hint</span><span class="rw-n" id="rw-tok-speaker">—</span></label>
        <label class="rw-crow rw-tog"><input type="checkbox" id="rw-ctx-memory" /><span class="rw-tog-sl"></span><span class="rw-grow">Memory</span><span class="rw-n" id="rw-tok-memory">—</span></label>
        <label class="rw-crow rw-tog"><input type="checkbox" id="rw-ctx-lore" /><span class="rw-tog-sl"></span><span class="rw-grow">Lorebook</span><span class="rw-n" id="rw-tok-lore">—</span></label>
        <div class="rw-crow rw-tot"><span>Total prompt</span><span class="rw-n" id="rw-tok-total">—</span></div>
      </div>

      <div class="rw-btns rw-actions">
        <button class="rw-btn primary run" id="rw-run">Run</button>
        <button class="rw-btn primary run" id="rw-apply" style="display:none;">Apply to message</button>
        <button class="rw-btn rw-actbtn" id="rw-undo" type="button" aria-label="Undo" title="Undo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg></button>
        <button class="rw-btn rw-actbtn" id="rw-redo" type="button" aria-label="Redo" title="Redo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/></svg></button>
        <button class="rw-btn rw-actbtn" id="rw-copy" type="button" aria-label="Copy" title="Copy"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>
      </div>
      <div class="rw-status" id="rw-msg" role="status" aria-live="polite" aria-atomic="true"></div>
    </div>

    <div class="rw-pane" data-pane="ar" role="tabpanel" id="rw-pane-ar" aria-labelledby="rw-tab-ar" tabindex="0">
      <div class="rw-sec">
        <div class="rw-sec-hd"><span>Your styles</span></div>
        <div id="rw-custom-profiles" style="display:flex;flex-direction:column;gap:6px;"></div>
      </div>
      <div class="rw-sec">
        <div class="rw-sec-hd"><span>Create a style</span></div>
        <input class="rw-input" id="rw-newprof-name" placeholder="New style name" />
        <textarea class="rw-area" id="rw-newprof-prompt" style="min-height:52px" placeholder="Instruction for this style…"></textarea>
        <div class="rw-btns"><button class="rw-btn accent" id="rw-newprof-add">Add style</button></div>
      </div>
      <div class="rw-sec">
        <div class="rw-sec-hd"><span>Write one with AI</span></div>
        <input class="rw-input" id="rw-architect-desc" placeholder="Describe a style for AI to write…" />
        <div class="rw-btns"><button class="rw-btn accent" id="rw-architect">${aiBtn("AI generate style")}</button></div>
      </div>
      <details class="rw-sec">
        <summary><span>Hide built-in styles</span></summary>
        <div id="rw-hide-builtins" class="rw-tog-grid"></div>
      </details>
    </div>

    <div class="rw-pane" data-pane="op" role="tabpanel" id="rw-pane-op" aria-labelledby="rw-tab-op" tabindex="0">
      <details class="rw-sec" open>
        <summary><span>Connection</span><span class="rw-sum" id="rw-sum-conn"></span></summary>
        <select class="rw-select" id="rw-conn" aria-label="Connection"></select>
      </details>
      <details class="rw-sec">
        <summary><span>Behaviour</span><span class="rw-sum" id="rw-sum-beh"></span></summary>
        <div class="rw-sec-body">
          <div class="rw-tog-grid">
            <label class="rw-tog"><input type="checkbox" id="rw-concise" /><span class="rw-tog-sl"></span>Concise prompt</label>
            <label class="rw-tog"><input type="checkbox" id="rw-autoapply" /><span class="rw-tog-sl"></span>Auto-apply</label>
            <label class="rw-tog"><input type="checkbox" id="rw-diff-toggle" /><span class="rw-tog-sl"></span>Open on Changes</label>
            <label class="rw-tog"><input type="checkbox" id="rw-debug" /><span class="rw-tog-sl"></span>Debug log</label>
            <label class="rw-tog" title="A movable pen button that captures the selection and opens Rewrite. Saved per device"><input type="checkbox" id="rw-fab" /><span class="rw-tog-sl"></span>Floating button</label>
          </div>
          <div class="rw-row"><span class="rw-label">Undo depth</span><input type="number" id="rw-histdepth" min="1" max="100" value="30" class="rw-input rw-num" title="Undo/redo history depth (1–100)" aria-label="Undo history depth" /></div>
          <div class="rw-row"><span class="rw-label">Timeout (s)</span><input type="number" id="rw-timeout" min="10" max="600" step="5" value="120" class="rw-input rw-num" title="Give up on a model call after this many seconds (10–600)" aria-label="Request timeout in seconds" /></div>
        </div>
      </details>
      <details class="rw-sec">
        <summary><span>Sampling</span><span class="rw-sum" id="rw-sum-samp"></span></summary>
        <div class="rw-sec-body">
          <div class="rw-row"><span class="rw-label">Temperature</span><input type="number" id="rw-temp" min="0" max="2" step="0.05" placeholder="inherit" class="rw-input rw-num" title="Sampling temperature (0–2)" aria-label="Temperature" /></div>
          <div class="rw-row"><span class="rw-label">Top P</span><input type="number" id="rw-topp" min="0" max="1" step="0.05" placeholder="inherit" class="rw-input rw-num" title="Top P (0–1)" aria-label="Top P" /></div>
          <div class="rw-row"><span class="rw-label">Top K</span><input type="number" id="rw-topk" min="0" step="1" placeholder="inherit" class="rw-input rw-num" title="Top K" aria-label="Top K" /></div>
          <div class="rw-row"><span class="rw-label">Max tokens</span><input type="number" id="rw-maxtok" min="1" step="1" placeholder="inherit" class="rw-input rw-num" title="Max output tokens" aria-label="Max tokens" /></div>
          <div class="rw-row"><span class="rw-label">Frequency penalty</span><input type="number" id="rw-freqpen" min="-2" max="2" step="0.1" placeholder="inherit" class="rw-input rw-num" title="Frequency penalty (-2–2)" aria-label="Frequency penalty" /></div>
          <div class="rw-row"><span class="rw-label">Presence penalty</span><input type="number" id="rw-prespen" min="-2" max="2" step="0.1" placeholder="inherit" class="rw-input rw-num" title="Presence penalty (-2–2)" aria-label="Presence penalty" /></div>
          <label class="rw-tog"><input type="checkbox" id="rw-apply-helpers" /><span class="rw-tog-sl"></span>Use these for AI helper calls too</label>
        </div>
      </details>
      <details class="rw-sec">
        <summary><span>Data</span><span class="rw-sum">Export, import, reset</span></summary>
        <div class="rw-btns"><button class="rw-btn" id="rw-export">Export settings</button><button class="rw-btn" id="rw-import">Import settings</button><button class="rw-btn" id="rw-export-debug">Export debug</button><button class="rw-btn rw-danger" id="rw-reset">Reset to defaults…</button></div>
      </details>
    </div>
  `
  tab.root.appendChild(root)

  // The drawer gives tab roots no fixed height, and host elements above the tab root are
  // out of reach, so size the panel from its own top edge to the bottom of the window.
  // Content taller than that still grows the panel and scrolls the drawer.
  let lastFit = ""
  const fitPanel = () => {
    if (!root.isConnected) return
    const r = root.getBoundingClientRect()
    if (!r.width) return
    const zoom = r.width / (root.offsetWidth || r.width) // rendered vs layout px under UI scale
    const h = `${Math.max(420, Math.floor((window.innerHeight - r.top) / zoom))}px`
    if (h !== lastFit) { lastFit = h; root.style.minHeight = h }
  }
  // Refit when the panel's own size changes (first attach, content changes), when the
  // window resizes, and when this drawer tab is activated.
  const fitObserver = new ResizeObserver(() => fitPanel())
  fitObserver.observe(root)
  window.addEventListener("resize", fitPanel)
  const offActivate = tab.onActivate(() => requestAnimationFrame(fitPanel))

  const $ = <T extends HTMLElement>(id: string) => root.querySelector(`#${id}`) as T
  const connEl = $("rw-conn") as HTMLSelectElement
  const watchEl = $("rw-watch") as HTMLInputElement
  const conciseEl = $("rw-concise") as HTMLInputElement
  const autoApplyEl = $("rw-autoapply") as HTMLInputElement
  const debugEl = $("rw-debug") as HTMLInputElement
  const exportDebugBtn = $("rw-export-debug") as HTMLButtonElement
  const inputEl = $("rw-input") as HTMLTextAreaElement
  const capEl = $("rw-cap")
  const styleEl = $("rw-style") as HTMLSelectElement
  const styleGridEl = $("rw-style-grid")
  const tabsEl = $("rw-tabs")
  const lenEl = $("rw-len") as HTMLInputElement
  const lenValEl = $("rw-lenval") as HTMLInputElement
  const runBtn = $("rw-run") as HTMLButtonElement
  const outputEl = $("rw-output") as HTMLTextAreaElement
  const applyBtn = $("rw-apply") as HTMLButtonElement
  const undoBtn = $("rw-undo") as HTMLButtonElement
  const redoBtn = $("rw-redo") as HTMLButtonElement
  const copyBtn = $("rw-copy") as HTMLButtonElement
  const msgEl = $("rw-msg")
  const diffToggle = $("rw-diff-toggle") as HTMLInputElement
  const deltaEl = $("rw-delta")
  const diffEl = $("rw-diff")
  const ctxPrev = $("rw-ctx-prev") as HTMLInputElement
  const ctxChar = $("rw-ctx-char") as HTMLInputElement
  const ctxPersona = $("rw-ctx-persona") as HTMLInputElement
  const ctxSpeaker = $("rw-ctx-speaker") as HTMLInputElement
  const ctxMemory = $("rw-ctx-memory") as HTMLInputElement
  const ctxLore = $("rw-ctx-lore") as HTMLInputElement
  const costTotalEl = $("rw-cost-total")
  const customWrap = $("rw-custom-wrap") as HTMLDivElement
  const customEl = $("rw-custom") as HTMLTextAreaElement
  const customSavedEl = $("rw-custom-saved") as HTMLSelectElement
  const connBadge = $("rw-conn-badge") as HTMLButtonElement
  const connNameEl = $("rw-conn-name")
  const multiBtn = $("rw-multi") as HTMLButtonElement
  const styleEditBtn = $("rw-style-edit") as HTMLButtonElement
  const styleMoreBtn = $("rw-style-more") as HTMLButtonElement
  const editHintEl = $("rw-edit-hint")
  const multiRowEl = $("rw-multi-row")
  const mmOrderBtn = $("rw-mm-order") as HTMLButtonElement
  const mmMergedBtn = $("rw-mm-merged") as HTMLButtonElement
  const multiHintEl = $("rw-multi-hint")
  const viewInBtn = $("rw-v-in") as HTMLButtonElement
  const viewOutBtn = $("rw-v-out") as HTMLButtonElement
  const viewDiffBtn = $("rw-v-diff") as HTMLButtonElement
  const detailsBtn = $("rw-details-btn") as HTMLButtonElement
  const detailsEl = $("rw-details")
  const sumConnEl = $("rw-sum-conn")
  const sumBehEl = $("rw-sum-beh")
  const sumSampEl = $("rw-sum-samp")
  const tokEl = (k: string) => $(`rw-tok-${k}`)

  const customProfListEl = $("rw-custom-profiles")
  const newProfName = $("rw-newprof-name") as HTMLInputElement
  const newProfPrompt = $("rw-newprof-prompt") as HTMLTextAreaElement
  const newProfAdd = $("rw-newprof-add") as HTMLButtonElement
  const hideBuiltinsEl = $("rw-hide-builtins")
  const histDepthEl = $("rw-histdepth") as HTMLInputElement
  const timeoutEl = $("rw-timeout") as HTMLInputElement
  const tempEl = $("rw-temp") as HTMLInputElement
  const topPEl = $("rw-topp") as HTMLInputElement
  const topKEl = $("rw-topk") as HTMLInputElement
  const maxTokEl = $("rw-maxtok") as HTMLInputElement
  const freqPenEl = $("rw-freqpen") as HTMLInputElement
  const presPenEl = $("rw-prespen") as HTMLInputElement
  const applyHelpersEl = $("rw-apply-helpers") as HTMLInputElement
  const exportBtn = $("rw-export") as HTMLButtonElement
  const importBtn = $("rw-import") as HTMLButtonElement
  const refineBtn = $("rw-refine") as HTMLButtonElement
  const saveAsStyleBtn = $("rw-save-as-style") as HTMLButtonElement
  const archDescEl = $("rw-architect-desc") as HTMLInputElement
  const architectBtn = $("rw-architect") as HTMLButtonElement
  const autoStyleBtn = $("rw-autostyle") as HTMLButtonElement
  const resetBtn = $("rw-reset") as HTMLButtonElement
  const TAB_ORDER = ["rw", "ar", "op"]
  function switchTab(name: string) {
    tabsEl.querySelectorAll(".rw-tab").forEach((t) => {
      const el = t as HTMLElement
      const on = el.dataset.pane === name
      el.classList.toggle("on", on)
      el.setAttribute("aria-selected", on ? "true" : "false")
      el.tabIndex = on ? 0 : -1
    })
    root.querySelectorAll(".rw-pane").forEach((p) => (p as HTMLElement).classList.toggle("on", (p as HTMLElement).dataset.pane === name))
  }
  tabsEl.querySelectorAll(".rw-tab").forEach((t) => {
    t.addEventListener("click", () => switchTab((t as HTMLElement).dataset.pane as string))
    t.addEventListener("keydown", (e) => {
      const ke = e as KeyboardEvent
      const i = TAB_ORDER.indexOf((t as HTMLElement).dataset.pane as string)
      let j = -1
      if (ke.key === "ArrowRight" || ke.key === "ArrowDown") j = (i + 1) % TAB_ORDER.length
      else if (ke.key === "ArrowLeft" || ke.key === "ArrowUp") j = (i - 1 + TAB_ORDER.length) % TAB_ORDER.length
      else if (ke.key === "Home") j = 0
      else if (ke.key === "End") j = TAB_ORDER.length - 1
      if (j < 0) return
      ke.preventDefault()
      switchTab(TAB_ORDER[j])
      ;(tabsEl.querySelector(`.rw-tab[data-pane="${TAB_ORDER[j]}"]`) as HTMLElement | null)?.focus()
    })
  })
  // Mark static section titles as headings for screen-reader navigation (the <details>
  // sections already expose structure via their <summary>).
  root.querySelectorAll(".rw-sec-hd > span:first-child").forEach((s) => { s.setAttribute("role", "heading"); s.setAttribute("aria-level", "3") })
  root.querySelectorAll(".rw-subhd").forEach((s) => { s.setAttribute("role", "heading"); s.setAttribute("aria-level", "4") })

  // The Style <select> stays the single source of truth for a single-style run (all the
  // value/change logic hangs off it); the chip grid mirrors it in the user's saved order.
  const GRIP_SVG = `<svg viewBox="0 0 10 16" width="7" height="12" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.4"/><circle cx="7" cy="3" r="1.4"/><circle cx="3" cy="8" r="1.4"/><circle cx="7" cy="8" r="1.4"/><circle cx="3" cy="13" r="1.4"/><circle cx="7" cy="13" r="1.4"/></svg>`
  const EYE_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>`
  const EYE_OFF_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 4.4-1"/></svg>`
  const STYLE_ROWS_SHOWN = 6
  // A chat's auto style id is "auto:<chatId>"; order and hide it as one "auto" slot.
  const styleKey = (id: string) => (id.startsWith("auto:") ? "auto" : id)
  function allStyles(): { id: string; name: string; auto?: boolean }[] {
    const list: { id: string; name: string; auto?: boolean }[] = []
    const a = ctx.getActiveChat()
    const auto = a.chatId ? autoProfilesMap[a.chatId] : undefined
    if (auto) list.push({ id: "auto:" + a.chatId, name: auto.name, auto: true })
    for (const p of [...DEF_PROFILES].sort((x, y) => x.order - y.order)) list.push({ id: p.id, name: p.name })
    for (const p of customProfilesList) list.push({ id: p.id, name: p.name })
    return orderByIds(list, styleOrderList, (x) => styleKey(x.id))
  }
  const isHidden = (id: string) => hiddenProfilesList.includes(styleKey(id))

  function renderStyleChips() {
    styleGridEl.replaceChildren()
    const all = allStyles()
    const visible = all.filter((x) => !isHidden(x.id))
    let shown = styleEditing ? all : styleExpanded ? visible : visible.slice(0, STYLE_ROWS_SHOWN)
    if (!styleEditing && !styleExpanded) {
      // Never hide the active choice behind "Show all".
      const keep = multiOn ? multiPicks : [styleEl.value]
      for (const id of keep) { const x = visible.find((v) => v.id === id); if (x && !shown.includes(x)) shown = [...shown, x] }
    }
    for (const x of shown) {
      if (styleEditing) {
        const chip = ctx.dom.createElement("div")
        chip.className = "rw-chip edit" + (isHidden(x.id) ? " off" : "")
        chip.draggable = true
        chip.dataset.key = styleKey(x.id)
        chip.innerHTML = `<span class="rw-grip">${GRIP_SVG}</span><span class="rw-nm"></span><button type="button" class="rw-eye">${isHidden(x.id) ? EYE_OFF_SVG : EYE_SVG}</button>`
        ;(chip.querySelector(".rw-nm") as HTMLElement).textContent = x.name
        const eye = chip.querySelector(".rw-eye") as HTMLButtonElement
        eye.setAttribute("aria-label", `${isHidden(x.id) ? "Show" : "Hide"} ${x.name}`)
        eye.addEventListener("click", () => {
          const k = styleKey(x.id)
          hiddenProfilesList = hiddenProfilesList.includes(k) ? hiddenProfilesList.filter((h) => h !== k) : [...hiddenProfilesList, k]
          ctx.sendToBackend({ type: "update_config", config: { hiddenProfiles: hiddenProfilesList } })
          syncProfileSigs()
          rebuildStyleOptions(); renderStyleMgmt()
        })
        styleGridEl.appendChild(chip)
        continue
      }
      const chip = ctx.dom.createElement("button") as HTMLButtonElement
      chip.type = "button"
      chip.className = "rw-chip" + (x.auto ? " auto" : "")
      chip.title = x.name
      const pick = multiPicks.indexOf(x.id)
      const on = multiOn ? pick >= 0 : x.id === styleEl.value
      chip.classList.toggle("on", on)
      chip.setAttribute("aria-pressed", on ? "true" : "false")
      if (multiOn && pick >= 0) {
        const ord = ctx.dom.createElement("span"); ord.className = "rw-ord"; ord.textContent = String(pick + 1)
        chip.appendChild(ord)
      }
      chip.appendChild(document.createTextNode(x.name))
      chip.addEventListener("click", () => {
        if (multiOn) {
          multiPicks = multiPicks.includes(x.id) ? multiPicks.filter((p) => p !== x.id) : [...multiPicks, x.id]
          renderStyleChips()
        } else { styleEl.value = x.id; styleEl.dispatchEvent(new Event("change")) }
      })
      styleGridEl.appendChild(chip)
    }
    if (!styleEditing && !multiOn) {
      const c = ctx.dom.createElement("button") as HTMLButtonElement
      c.type = "button"; c.className = "rw-chip wide"; c.textContent = "Custom…"
      const on = styleEl.value === "__custom__"
      c.classList.toggle("on", on); c.setAttribute("aria-pressed", on ? "true" : "false")
      c.addEventListener("click", () => { styleEl.value = "__custom__"; styleEl.dispatchEvent(new Event("change")) })
      styleGridEl.appendChild(c)
    }
    styleMoreBtn.hidden = styleEditing || visible.length <= STYLE_ROWS_SHOWN
    styleMoreBtn.textContent = styleExpanded ? "Show fewer" : `Show all ${visible.length}`
    styleEditBtn.textContent = styleEditing ? "Done" : "Edit"
    styleEditBtn.setAttribute("aria-pressed", styleEditing ? "true" : "false")
    editHintEl.hidden = !styleEditing
    autoStyleBtn.hidden = styleEditing
    multiBtn.setAttribute("aria-pressed", multiOn ? "true" : "false")
    multiRowEl.hidden = !multiOn || styleEditing
    mmOrderBtn.classList.toggle("on", multiMode === "order")
    mmMergedBtn.classList.toggle("on", multiMode === "merged")
    const n = multiPicks.length
    multiHintEl.textContent = n < 2 ? "Pick two or more styles" : multiMode === "order" ? `${n} passes, each on the last one's output` : `${n} styles merged into one prompt`
    customWrap.style.display = !multiOn && styleEl.value === "__custom__" ? "flex" : "none"
    syncActions()
  }

  let customProfilesList: { id: string; name: string; prompt: string }[] = []
  let styleOrderList: string[] = []
  let lastOrderSig = ""
  let styleExpanded = false
  let styleEditing = false
  let multiOn = false
  let multiPicks: string[] = []
  let multiMode: "order" | "merged" = "order"
  let view: "in" | "out" | "diff" = "in"
  let lastEstimate: Extract<BackendMsg, { type: "token_estimate" }> | null = null
  // What the last run used; compared with the current choices to label the Run button.
  let lastRunSig = ""
  // Output before the current run started, restored if the run streams partial text and
  // then fails or is cancelled.
  let prevOutput = ""
  let streamed = false
  let previewSeq = 0
  // Run progress: total model calls this run, whether a merge call comes first, and the
  // expected words per pass (for filling within a streamed pass).
  let runSteps = 1
  let runMerged = false
  let runPassWords = 1
  let runProg = 0
  function setProgress(p: number) {
    runProg = Math.max(runProg, Math.min(1, p)) // never moves backwards
    runBtn.style.setProperty("--rw-prog", String(runProg))
  }
  let hiddenProfilesList: string[] = []
  let autoProfilesMap: Record<string, { name: string; prompt: string }> = {}
  let pendingConnId = ""
  let lastConfig: RewriteConfig | null = null
  let running = false
  // Id of the run whose result we still accept; cleared by the watchdog so a late reply is dropped.
  let runRequestId = ""
  // True while a rewrite result is shown but not yet applied — freezes Watch auto-capture so a
  // stray selection can't swap the apply target out from under a pending (especially multi) result.
  let resultPending = false
  let editingProfileId: string | null = null
  // Cached signatures of the last-rendered custom/hidden/auto profile sets — used to skip
  // a wasteful full re-render on config echoes that didn't change any profile.
  let lastProfilesSig = ""
  let lastHiddenSig = ""
  let lastAutoSig = ""
  // Pre-seed the profile sigs when the frontend locally mutates a profile set before
  // update_config's echo arrives. Without this, the echo carries a "new" set the sig cache
  // hasn't seen yet, profilesChanged fires, and renderStyleMgmt destroys the checkbox the
  // user is still interacting with — the exact focus-theft the sig cache is meant to prevent.
  function syncProfileSigs() {
    lastProfilesSig = JSON.stringify(customProfilesList)
    lastHiddenSig = JSON.stringify(hiddenProfilesList)
    lastAutoSig = JSON.stringify(autoProfilesMap)
  }
  // Watchdog timers for the three AI-action buttons — a dropped/orphaned backend reply used
  // to leave them disabled forever. Each fires an inline reset() at RUN_WATCHDOG_MS.
  const aiWatchdogs = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>()
  function armAiWatchdog(btn: HTMLButtonElement, reset: () => void) {
    clearAiWatchdog(btn)
    aiWatchdogs.set(btn, setTimeout(() => { aiWatchdogs.delete(btn); reset(); setStatus(msgEl, "Timed out waiting for a response. Try again.", true) }, RUN_WATCHDOG_MS))
  }
  function clearAiWatchdog(btn: HTMLButtonElement) {
    const t = aiWatchdogs.get(btn)
    if (t) { clearTimeout(t); aiWatchdogs.delete(btn) }
  }

  function rebuildStyleOptions() {
    const cur = styleEl.value
    styleEl.replaceChildren()
    for (const x of allStyles()) {
      if (isHidden(x.id)) continue
      const o = ctx.dom.createElement("option") as HTMLOptionElement
      o.value = x.id; o.textContent = x.name
      styleEl.appendChild(o)
    }
    const co = ctx.dom.createElement("option") as HTMLOptionElement
    co.value = "__custom__"; co.textContent = "Custom…"
    styleEl.appendChild(co)
    const has = (id: string) => [...styleEl.options].some((o) => o.value === id)
    if (cur && has(cur)) styleEl.value = cur
    else {
      // Default to the first real style (not Custom… or the chat's auto style) so the panel
      // opens ready to rewrite rather than on an empty Custom prompt.
      const first = [...styleEl.options].find((o) => o.value !== "__custom__" && !o.value.startsWith("auto:"))
      if (first) styleEl.value = first.value
    }
    multiPicks = multiPicks.filter(has)
    renderStyleChips()
  }

  function renderStyleMgmt() {
    customProfListEl.replaceChildren()
    if (customProfilesList.length === 0) {
      const empty = ctx.dom.createElement("div"); empty.className = "rw-empty"
      empty.textContent = "No saved styles yet — create one above, or save a custom prompt as a style."
      customProfListEl.appendChild(empty)
    }
    for (const p of customProfilesList) {
      const row = ctx.dom.createElement("div"); row.className = "rw-item"
      const lab = ctx.dom.createElement("span"); lab.className = "rw-item-name"; lab.textContent = p.name
      const editBtnRow = ctx.dom.createElement("button"); editBtnRow.className = "rw-iconbtn"; editBtnRow.innerHTML = EDIT_SVG
      editBtnRow.title = "Edit this style"; editBtnRow.setAttribute("aria-label", "Edit style")
      editBtnRow.addEventListener("click", () => {
        newProfName.value = p.name; newProfPrompt.value = p.prompt
        editingProfileId = p.id
        newProfAdd.textContent = "Update"
        switchTab("ar")
        newProfName.focus()
      })
      const del = ctx.dom.createElement("button"); del.className = "rw-iconbtn"; del.innerHTML = X_SVG
      del.title = "Delete this style"; del.setAttribute("aria-label", "Delete style")
      del.addEventListener("click", () => {
        customProfilesList = customProfilesList.filter((x) => x.id !== p.id)
        if (editingProfileId === p.id) { editingProfileId = null; newProfAdd.textContent = "Add style"; newProfName.value = ""; newProfPrompt.value = "" }
        ctx.sendToBackend({ type: "update_config", config: { customProfiles: customProfilesList } })
        syncProfileSigs()
        rebuildStyleOptions(); renderStyleMgmt()
      })
      row.appendChild(lab); row.appendChild(editBtnRow); row.appendChild(del); customProfListEl.appendChild(row)
    }
    hideBuiltinsEl.replaceChildren()
    for (const b of [...DEF_PROFILES].sort((a, c) => a.order - c.order)) {
      const lab = ctx.dom.createElement("label"); lab.className = "rw-tog"
      const cb = ctx.dom.createElement("input") as HTMLInputElement
      cb.type = "checkbox"; cb.checked = hiddenProfilesList.includes(b.id)
      cb.addEventListener("change", () => {
        hiddenProfilesList = cb.checked
          ? [...new Set([...hiddenProfilesList, b.id])]
          : hiddenProfilesList.filter((x) => x !== b.id)
        ctx.sendToBackend({ type: "update_config", config: { hiddenProfiles: hiddenProfilesList } })
        syncProfileSigs()
        rebuildStyleOptions()
      })
      const sl = ctx.dom.createElement("span"); sl.className = "rw-tog-sl"
      lab.appendChild(cb); lab.appendChild(sl); lab.appendChild(document.createTextNode(b.name))
      hideBuiltinsEl.appendChild(lab)
    }
  }

  newProfAdd.addEventListener("click", () => {
    const nm = newProfName.value.trim(); const pr = newProfPrompt.value.trim()
    if (!nm || !pr) { setStatus(msgEl, "Enter a name and an instruction for the style.", true); return }
    if (editingProfileId) {
      const eid = editingProfileId
      customProfilesList = customProfilesList.map((x) => x.id === eid ? { id: eid, name: nm, prompt: pr } : x)
      editingProfileId = null
      newProfAdd.textContent = "Add style"
      ctx.sendToBackend({ type: "update_config", config: { customProfiles: customProfilesList } })
      syncProfileSigs()
      newProfName.value = ""; newProfPrompt.value = ""
      rebuildStyleOptions(); renderStyleMgmt()
      setStatus(msgEl, `Updated style "${nm}".`)
    } else {
      const id = "cp_" + Date.now().toString(36)
      customProfilesList = [...customProfilesList, { id, name: nm, prompt: pr }]
      ctx.sendToBackend({ type: "update_config", config: { customProfiles: customProfilesList } })
      syncProfileSigs()
      newProfName.value = ""; newProfPrompt.value = ""
      rebuildStyleOptions(); renderStyleMgmt(); styleEl.value = id; styleEl.dispatchEvent(new Event("change"))
      setStatus(msgEl, `Added style "${nm}".`)
    }
  })

  exportBtn.addEventListener("click", () => {
    if (!lastConfig) { setStatus(msgEl, "Settings not loaded yet.", true); return }
    const { customProfiles, customPrompts, hiddenProfiles, usePrevMessages, prevMessageCount,
      speakerAware, useCharCard, useUserPersona, useMemory, useLorebook,
      lengthPct, concise, autoApply, historyDepth, timeoutSec, showDiff,
      temperature, topP, topK, maxTokens, frequencyPenalty, presencePenalty, applyParamsToHelpers, styleOrder, multiMode } = lastConfig
    // historyDepth + showDiff are both accepted by sanitizeImport — include them so an
    // export→import round-trip preserves a customized value instead of silently reverting.
    const obj = { version: 1, customProfiles, customPrompts, hiddenProfiles, usePrevMessages,
      prevMessageCount, speakerAware, useCharCard, useUserPersona, useMemory, useLorebook,
      lengthPct, concise, autoApply, historyDepth, timeoutSec, showDiff,
      temperature, topP, topK, maxTokens, frequencyPenalty, presencePenalty, applyParamsToHelpers, styleOrder, multiMode }
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" })
    const a = document.createElement("a")
    a.href = URL.createObjectURL(blob)
    a.download = "rewrite-settings.json"
    a.click()
    URL.revokeObjectURL(a.href)
    setStatus(msgEl, "Settings exported.")
  })

  importBtn.addEventListener("click", async () => {
    const files = await ctx.uploads.pickFile({ accept: [".json", "application/json"] })
    if (!files.length) return
    const text = new TextDecoder().decode(files[0].bytes)
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { setStatus(msgEl, "Import failed: not valid JSON.", true); return }
    const clean = sanitizeImport(parsed)
    ctx.sendToBackend({ type: "update_config", config: clean })
    setStatus(msgEl, "Settings imported.")
  })

  refineBtn.addEventListener("click", () => {
    if (!customEl.value.trim()) { setStatus(msgEl, "Enter a custom instruction to refine.", true); return }
    refineBtn.disabled = true; refineBtn.innerHTML = aiBtn("Refining…")
    armAiWatchdog(refineBtn, () => { refineBtn.disabled = false; refineBtn.innerHTML = aiBtn("Refine") })
    ctx.sendToBackend({ type: "refine_prompt", text: customEl.value, connectionId: connEl.value })
  })

  saveAsStyleBtn.addEventListener("click", () => {
    if (!customEl.value.trim()) { setStatus(msgEl, "Nothing to save — type a custom instruction first.", true); return }
    newProfPrompt.value = customEl.value
    switchTab("ar")
    newProfName.focus()
    setStatus(msgEl, "Name it and click Add to save as a style.")
  })

  resetBtn.addEventListener("click", async () => {
    const { confirmed } = await ctx.ui.showConfirm({
      title: "Reset to defaults",
      message: "This will restore all settings to their defaults and clear the undo/redo history. Your connection will be preserved.",
      variant: "danger",
      confirmLabel: "Reset",
    })
    if (!confirmed) return
    ctx.sendToBackend({ type: "reset_config" })
    // Clear local session state that survives a config re-sync — the backend's config echo
    // only refreshes form values, so without this the panel keeps a stale capture/output/
    // "Update" profile-edit state after reset.
    capture = null; multiCapture = null; resultPending = false; syncFab()
    multiOn = false; multiPicks = []; styleEditing = false; styleExpanded = false
    inputEl.value = ""; outputEl.value = ""; outputEl.readOnly = false
    editingProfileId = null; newProfAdd.textContent = "Add style"
    newProfName.value = ""; newProfPrompt.value = ""
    setStatus(capEl, ""); updateDiffView()
  })

  architectBtn.addEventListener("click", () => {
    if (!archDescEl.value.trim()) { setStatus(msgEl, "Enter a description for the AI to generate a style.", true); return }
    architectBtn.disabled = true; architectBtn.innerHTML = aiBtn("Generating…")
    armAiWatchdog(architectBtn, () => { architectBtn.disabled = false; architectBtn.innerHTML = aiBtn("AI generate style") })
    ctx.sendToBackend({ type: "architect_style", description: archDescEl.value, connectionId: connEl.value })
  })

  autoStyleBtn.addEventListener("click", () => {
    const a = ctx.getActiveChat()
    if (!a.chatId || !a.characterId) { setStatus(msgEl, "Open a chat with a character first.", true); return }
    if (!connEl.value) { setStatus(msgEl, "Select a connection first.", true); return }
    autoStyleBtn.disabled = true; setStatus(msgEl, "Generating a chat style…")
    armAiWatchdog(autoStyleBtn, () => { autoStyleBtn.disabled = false })
    ctx.sendToBackend({ type: "gen_autoprofile", chatId: a.chatId, characterId: a.characterId, connectionId: connEl.value })
  })

  function populateConnections(list: { id: string; name: string; model: string }[]) {
    connEl.replaceChildren()
    const none = ctx.dom.createElement("option") as HTMLOptionElement
    none.value = ""; none.textContent = "— select a connection —"
    connEl.appendChild(none)
    for (const c of list) {
      const o = ctx.dom.createElement("option") as HTMLOptionElement
      o.value = c.id; o.textContent = c.model ? `${c.name} — ${c.model}` : c.name
      connEl.appendChild(o)
    }
    if (pendingConnId && [...connEl.options].some(o => o.value === pendingConnId)) connEl.value = pendingConnId
  }

  // Initial style paint runs from the `config` handler once real data lands — no need to
  // render empty defaults into a drawer the user hasn't opened yet.

  let customPromptsList: string[] = []
  function repopulateSaved() {
    customSavedEl.replaceChildren()
    const head = ctx.dom.createElement("option") as HTMLOptionElement
    head.value = ""; head.textContent = "— recent custom prompts —"
    customSavedEl.appendChild(head)
    for (const c of customPromptsList) {
      const o = ctx.dom.createElement("option") as HTMLOptionElement
      o.value = c; o.textContent = c.length > 50 ? c.slice(0, 50) + "…" : c
      customSavedEl.appendChild(o)
    }
  }
  function saveCustom(text: string) {
    customPromptsList = [text, ...customPromptsList.filter((c) => c !== text)].slice(0, 8)
    repopulateSaved()
    ctx.sendToBackend({ type: "update_config", config: { customPrompts: customPromptsList } })
  }

  let capture: Capture | null = null
  let multiCapture: { chatId: string; segments: MultiSeg[]; sig: string } | null = null
  const SEG_SEP = "\n— — —\n"

  function setStatus(el: HTMLElement, text: string, isErr = false) {
    el.textContent = text
    el.className = "rw-status" + (isErr ? " err" : "")
    // Escalate errors to an assertive live region so a screen reader interrupts; routine
    // confirmations stay polite.
    el.setAttribute("aria-live", isErr ? "assertive" : "polite")
  }

  // The card shows one of Original / Rewrite / Changes.
  function setView(v: "in" | "out" | "diff") {
    if (v !== "in" && !outputEl.value && !running) v = "in"
    view = v
    inputEl.style.display = v === "in" ? "" : "none"
    outputEl.style.display = v === "out" ? "" : "none"
    diffEl.style.display = v === "diff" ? "block" : "none"
    viewInBtn.classList.toggle("on", v === "in")
    viewOutBtn.classList.toggle("on", v === "out")
    viewDiffBtn.classList.toggle("on", v === "diff")
    if (v === "diff") renderDiff(diffEl, inputEl.value, outputEl.value)
  }
  function updateDiffView() {
    inputEl.readOnly = !!multiCapture
    const has = !!outputEl.value
    viewOutBtn.disabled = !has && !running
    viewDiffBtn.disabled = !has
    if (!has && view !== "in" && !running) setView("in")
    else if (view === "diff") renderDiff(diffEl, inputEl.value, outputEl.value)
    const d = wc(outputEl.value) - wc(inputEl.value)
    deltaEl.textContent = has ? `${d >= 0 ? "+" : ""}${d} words` : ""
    syncActions()
  }
  // One main button: Run, Cancel while running, then Apply once a result for a captured
  // selection is waiting (Run stays beside it as "Run again").
  function syncActions() {
    const showApply = !running && resultPending && !!outputEl.value.trim() && !!(capture || multiCapture)
    applyBtn.style.display = showApply ? "" : "none"
    runBtn.classList.toggle("primary", !showApply)
    runBtn.classList.toggle("run", !showApply)
    const hasResult = !!lastRunSig && !!outputEl.value.trim()
    runBtn.textContent = running ? "Cancel" : !hasResult ? "Run" : runSig() === lastRunSig ? "Run again" : "Run updated"
  }
  function runSig(): string {
    return JSON.stringify([
      multiOn ? multiPicks : styleEl.value, multiOn ? multiMode : "",
      styleEl.value === "__custom__" ? customEl.value : "",
      lenValEl.value, conciseEl.checked, Object.values(CTX_BOXES).map((b) => b.checked),
      connEl.value, inputEl.value,
    ])
  }
  const CTX_BOXES: Record<string, HTMLInputElement> = { context: ctxPrev, character: ctxChar, persona: ctxPersona, speaker: ctxSpeaker, memory: ctxMemory, lore: ctxLore }
  // Details rows: each source's switch with what it costs; a switched-off source shows what it would add.
  function renderEstimate() {
    const m = lastEstimate
    let on = 0
    for (const [k, box] of Object.entries(CTX_BOXES)) {
      if (box.checked) on++
      const el = tokEl(k)
      const src = m?.sources.find((x) => x.label === k)
      el.textContent = src ? (box.checked ? String(src.tokens) : `+${src.tokens}`) : "—"
      el.classList.toggle("off", !box.checked)
    }
    tokEl("system").textContent = m ? String(m.system) : "—"
    tokEl("selection").textContent = m ? String(m.selection) : "—"
    tokEl("total").textContent = m ? String(m.total) : "—"
    costTotalEl.textContent = `Context ${on} of ${Object.keys(CTX_BOXES).length} · ≈ ${m?.total ?? 0} tok`
  }
  function setDetails(open: boolean, persist: boolean) {
    detailsEl.hidden = !open
    detailsBtn.setAttribute("aria-expanded", open ? "true" : "false")
    detailsBtn.textContent = open ? "Hide" : "Details"
    if (persist) ctx.sendToBackend({ type: "update_config", config: { costCollapsed: !open } })
    if (open) schedulePreview()
  }
  function syncConnBadge() {
    const o = connEl.options[connEl.selectedIndex]
    const name = connEl.value ? (o?.textContent ?? "") : ""
    connNameEl.textContent = name || "No connection"
    connBadge.classList.toggle("ok", !!name)
    sumConnEl.textContent = name || "None selected"
  }
  function syncSummaries() {
    sumBehEl.textContent = `Auto-apply ${autoApplyEl.checked ? "on" : "off"} · ${timeoutEl.value}s`
    const set = [tempEl, topPEl, topKEl, maxTokEl, freqPenEl, presPenEl].filter((e) => e.value.trim() !== "").length
    sumSampEl.textContent = set ? `${set} set · rest inherit` : "Inherits preset"
  }

  // ── Live token-cost estimation (debounced; separate timer so it never fights
  // the watch-capture debounce). Reads the current selection/style/context state
  // and asks the backend for a per-source breakdown of the prompt token cost.
  let previewTimer: ReturnType<typeof setTimeout> | null = null
  function schedulePreview() {
    if (previewTimer) clearTimeout(previewTimer)
    previewTimer = setTimeout(() => {
      previewTimer = null
      const text = inputEl.value
      if (!text.trim()) {
        // Clear the panel without a round-trip.
        lastEstimate = null
        renderEstimate()
        return
      }
      const isCustom = styleEl.value === "__custom__"
      const active = ctx.getActiveChat()
      ctx.sendToBackend({
        type: "preview_tokens",
        seq: ++previewSeq,
        full: !detailsEl.hidden,
        text,
        profileId: styleEl.value,
        customPrompt: isCustom ? customEl.value : undefined,
        concise: conciseEl.checked,
        lengthPct: parseInt(lenValEl.value, 10) || 100,
        // multiCapture omits messageId (prev/speaker need one) — character/lore/memory still assemble.
        chatId: capture?.chatId ?? active.chatId ?? undefined,
        messageId: capture?.messageId,
        characterId: active.characterId ?? undefined,
      })
    }, 400)
  }

  // ── Watch-mode selection capture (debounced) ──
  let debounce: ReturnType<typeof setTimeout> | null = null
  let runTimer: ReturnType<typeof setTimeout> | null = null
  function doCapture(): boolean {
    if (running) return false
    const chatId = ctx.getActiveChat().chatId
    if (!chatId) return false
    // Multi-message selection takes priority — but only when it spans ≥2 messages.
    const multi = captureMultiSelection()
    if (multi && multi.segments.length >= 2) {
      const sig = multi.segments.map((s) => `${s.messageId}:${s.rs}:${s.re}`).join("|")
      // Idempotent: a stray selectionchange on the SAME selection must not rebuild the
      // capture — that would wipe the outputs rewrite_multi_result attached to the segments.
      if (multiCapture && multiCapture.sig === sig) return true
      multiCapture = { chatId, segments: multi.segments, sig }
      capture = null
      inputEl.value = multi.segments.map((s) => s.text).join(SEG_SEP)
      // A new capture invalidates any prior result; clear it so it can't be applied to the wrong target.
      outputEl.value = ""; outputEl.readOnly = true
      resultPending = false
      updateDiffView()
      setStatus(capEl, `captured ✓ ${multi.segments.length} messages`); syncFab()
      schedulePreview()
      return true
    }
    // Fall back to the single-message path.
    const result = captureSelection()
    if (!result) return false
    result.cap.chatId = chatId
    // Idempotent short-circuit — mirrors the multi path. A stray selectionchange whose
    // Capture identity (messageId + span + R content) matches the current one must NOT
    // wipe outputEl/inputEl/resultPending; that's the "text appears then disappears"
    // symptom where a rendered result was clobbered by a redundant capture.
    if (capture
        && capture.messageId === result.cap.messageId
        && capture.rs === result.cap.rs
        && capture.re === result.cap.re
        && capture.R === result.cap.R
    ) {
      return true
    }
    capture = result.cap
    multiCapture = null
    outputEl.value = ""; outputEl.readOnly = false
    resultPending = false
    inputEl.value = result.text
    updateDiffView()
    setStatus(capEl, `captured ✓ from message ${result.cap.messageId.slice(0, 8)} (${result.text.length} chars)`); syncFab()
    schedulePreview()
    return true
  }
  // Last non-empty selection inside a message. A tap on the Capture button clears the
  // selection on touch devices before the click lands, so the button restores this one.
  let lastMsgRange: Range | null = null
  const onSelectionChange = () => {
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && sel.rangeCount) {
      const r = sel.getRangeAt(0), n = r.startContainer
      lastMsgRange = (n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement)?.closest('[data-component="MessageContent"]') ? r.cloneRange() : null
    } else {
      // A selection inside a text field reads as collapsed here; it still replaces the remembered one.
      const a = document.activeElement
      if ((a instanceof HTMLTextAreaElement || a instanceof HTMLInputElement) && a.selectionStart !== a.selectionEnd) lastMsgRange = null
    }
    if (!watchEl.checked) return
    // Freeze auto-recapture ONLY while a rewrite is in flight — a stray selection between
    // Run and result-arrival would swap `capture`/`multiCapture` and (with autoApply) land
    // on the wrong target. Post-result, re-selection is treated as the user moving on: the
    // sig-check in doCapture makes it idempotent for the same selection, doCapture clears
    // `outputEl.value` so manual Apply refuses with "Output is empty", and autoApply on the
    // last result already fired synchronously in the result handler — so post-result
    // reselection can't retarget an apply that's already in flight.
    if (running) return
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(doCapture, 200)
  }
  document.addEventListener("selectionchange", onSelectionChange)
  // Alt+R: capture the current selection on demand (works even with Watch off).
  // Blocked during an in-flight run for the same wrong-target reason.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "r" || e.key === "R")) {
      if (running) return
      if (doCapture()) e.preventDefault()
    }
  }
  document.addEventListener("keydown", onKeyDown)
  // Capture button: the on-demand path for keyboards without Alt (mobile).
  const captureBtn = $("rw-capture") as HTMLButtonElement
  captureBtn.addEventListener("pointerdown", (e) => e.preventDefault()) // keep the selection on desktop
  const captureNow = () => {
    if (running) return
    const sel = window.getSelection()
    if (sel && sel.isCollapsed && lastMsgRange) { sel.removeAllRanges(); sel.addRange(lastMsgRange) }
    if (!doCapture()) setStatus(capEl, "Highlight text in a message first.", true)
  }
  captureBtn.addEventListener("click", captureNow)

  // Floating pen button: capture + open this drawer. Per-device on/off and position
  // (localStorage), on by default for touch screens.
  const FAB = 48, fabEl = $("rw-fab") as HTMLInputElement
  let fab: ReturnType<typeof ctx.ui.createFloatWidget> | null = null, fabBtn: HTMLButtonElement | null = null
  // Dot on the pen while a capture is held.
  function syncFab() { fabBtn?.classList.toggle("on", !!(capture || multiCapture)) }
  const setFab = (on: boolean) => {
    if (!on) { fab?.destroy(); fab = fabBtn = null; return }
    if (fab) return
    let pos: { x: number; y: number } | null = null
    try { pos = JSON.parse(localStorage.getItem("rw-fab-pos") || "null") } catch {}
    // Saved on a wider/taller screen (rotation): the host would clamp it onto the Send button.
    if (pos && (pos.x > window.innerWidth - FAB || pos.y > window.innerHeight - FAB)) pos = null
    fab = ctx.ui.createFloatWidget({ width: FAB, height: FAB, chromeless: true, tooltip: "Capture selection",
      initialPosition: pos ?? { x: window.innerWidth - FAB - 16, y: window.innerHeight - FAB - 160 } })
    fab.onDragEnd((p) => localStorage.setItem("rw-fab-pos", JSON.stringify(p)))
    const b = ctx.dom.createElement("button") as HTMLButtonElement
    b.type = "button"; b.className = "rw-fab"; b.title = "Capture selection"
    b.innerHTML = TAB_ICON
    b.addEventListener("click", () => { captureNow(); tab.activate() })
    fab.root.appendChild(b); fabBtn = b; syncFab()
  }
  fabEl.checked = (localStorage.getItem("rw-fab") ?? (matchMedia("(pointer: coarse)").matches ? "1" : "0")) === "1"
  setFab(fabEl.checked)
  fabEl.addEventListener("change", () => { localStorage.setItem("rw-fab", fabEl.checked ? "1" : "0"); setFab(fabEl.checked) })

  // ── Controls ──
  lenEl.addEventListener("input", () => { lenValEl.value = String(posToPct(Number(lenEl.value))) })
  lenEl.addEventListener("change", () => {
    const pct = posToPct(Number(lenEl.value))
    lenValEl.value = String(pct); lenEl.value = String(pctToPos(pct))
    ctx.sendToBackend({ type: "update_config", config: { lengthPct: pct } }); schedulePreview()
  })
  lenValEl.addEventListener("change", () => {
    let v = parseInt(lenValEl.value, 10)
    if (!Number.isFinite(v)) v = 100
    v = Math.max(1, Math.min(1000, v))
    lenValEl.value = String(v)
    lenEl.value = String(pctToPos(v))
    ctx.sendToBackend({ type: "update_config", config: { lengthPct: v } })
    schedulePreview()
  })
  autoApplyEl.addEventListener("change", () => ctx.sendToBackend({ type: "update_config", config: { autoApply: autoApplyEl.checked } }))
  debugEl.addEventListener("change", () => ctx.sendToBackend({ type: "update_config", config: { debug: debugEl.checked } }))
  histDepthEl.addEventListener("change", () => {
    let v = parseInt(histDepthEl.value, 10)
    if (!Number.isFinite(v)) v = 30
    v = Math.max(1, Math.min(100, v))
    histDepthEl.value = String(v)
    ctx.sendToBackend({ type: "update_config", config: { historyDepth: v } })
  })
  timeoutEl.addEventListener("change", () => {
    let v = parseInt(timeoutEl.value, 10)
    if (!Number.isFinite(v)) v = 120
    v = Math.max(10, Math.min(600, v))
    timeoutEl.value = String(v)
    ctx.sendToBackend({ type: "update_config", config: { timeoutSec: v } })
  })

  // Sampling numeric inputs: empty = inherit from the connection preset (null), else clamp
  // to range (rounding integer params) and echo the sanitized value back into the field.
  const readNum = (el: HTMLInputElement, lo: number, hi: number, int: boolean): number | null => {
    const raw = el.value.trim()
    if (raw === "") return null
    let v = parseFloat(raw)
    if (!Number.isFinite(v)) { el.value = ""; return null }
    v = Math.max(lo, Math.min(hi, v)); if (int) v = Math.round(v)
    el.value = String(v)
    return v
  }
  tempEl.addEventListener("change", () => ctx.sendToBackend({ type: "update_config", config: { temperature: readNum(tempEl, 0, 2, false) } }))
  topPEl.addEventListener("change", () => ctx.sendToBackend({ type: "update_config", config: { topP: readNum(topPEl, 0, 1, false) } }))
  topKEl.addEventListener("change", () => ctx.sendToBackend({ type: "update_config", config: { topK: readNum(topKEl, 0, 1000, true) } }))
  maxTokEl.addEventListener("change", () => ctx.sendToBackend({ type: "update_config", config: { maxTokens: readNum(maxTokEl, 1, 1000000, true) } }))
  freqPenEl.addEventListener("change", () => ctx.sendToBackend({ type: "update_config", config: { frequencyPenalty: readNum(freqPenEl, -2, 2, false) } }))
  presPenEl.addEventListener("change", () => ctx.sendToBackend({ type: "update_config", config: { presencePenalty: readNum(presPenEl, -2, 2, false) } }))
  applyHelpersEl.addEventListener("change", () => ctx.sendToBackend({ type: "update_config", config: { applyParamsToHelpers: applyHelpersEl.checked } }))

  exportDebugBtn.addEventListener("click", () => {
    ctx.sendToBackend({ type: "get_debug" })
  })
  connEl.addEventListener("change", () => { syncConnBadge(); ctx.sendToBackend({ type: "update_config", config: { connectionId: connEl.value } }) })
  watchEl.addEventListener("change", () => ctx.sendToBackend({ type: "update_config", config: { watch: watchEl.checked } }))
  conciseEl.addEventListener("change", () => { ctx.sendToBackend({ type: "update_config", config: { concise: conciseEl.checked } }); schedulePreview() })
  ctxPrev.addEventListener("change", () => { ctx.sendToBackend({ type: "update_config", config: { usePrevMessages: ctxPrev.checked } }); schedulePreview() })
  ctxChar.addEventListener("change", () => { ctx.sendToBackend({ type: "update_config", config: { useCharCard: ctxChar.checked } }); schedulePreview() })
  ctxPersona.addEventListener("change", () => { ctx.sendToBackend({ type: "update_config", config: { useUserPersona: ctxPersona.checked } }); schedulePreview() })
  ctxSpeaker.addEventListener("change", () => { ctx.sendToBackend({ type: "update_config", config: { speakerAware: ctxSpeaker.checked } }); schedulePreview() })
  ctxMemory.addEventListener("change", () => { ctx.sendToBackend({ type: "update_config", config: { useMemory: ctxMemory.checked } }); schedulePreview() })
  ctxLore.addEventListener("change", () => { ctx.sendToBackend({ type: "update_config", config: { useLorebook: ctxLore.checked } }); schedulePreview() })
  styleEl.addEventListener("change", () => { customWrap.style.display = styleEl.value === "__custom__" ? "flex" : "none"; renderStyleChips(); schedulePreview() })
  customSavedEl.addEventListener("change", () => { if (customSavedEl.value) { customEl.value = customSavedEl.value; schedulePreview() } })
  // Typing into the input or a custom instruction changes the estimate too.
  inputEl.addEventListener("input", () => { schedulePreview(); updateDiffView() })
  customEl.addEventListener("input", schedulePreview)
  detailsBtn.addEventListener("click", () => setDetails(!!detailsEl.hidden, true))
  // Switch counts update at once; token figures follow the debounced estimate.
  for (const box of Object.values(CTX_BOXES)) box.addEventListener("change", renderEstimate)
  diffToggle.addEventListener("change", () => {
    ctx.sendToBackend({ type: "update_config", config: { showDiff: diffToggle.checked } })
  })
  root.addEventListener("change", () => syncActions())
  root.addEventListener("input", () => syncActions())
  viewInBtn.addEventListener("click", () => setView("in"))
  viewOutBtn.addEventListener("click", () => setView("out"))
  viewDiffBtn.addEventListener("click", () => setView("diff"))
  connBadge.addEventListener("click", () => { switchTab("op"); connEl.focus() })
  ;($("rw-pane-op") as HTMLElement).addEventListener("change", syncSummaries)
  multiBtn.addEventListener("click", () => {
    multiOn = !multiOn
    multiPicks = multiOn && styleEl.value !== "__custom__" ? [styleEl.value] : []
    renderStyleChips()
  })
  const setMultiMode = (mode: "order" | "merged") => {
    multiMode = mode
    ctx.sendToBackend({ type: "update_config", config: { multiMode: mode } })
    renderStyleChips()
  }
  mmOrderBtn.addEventListener("click", () => setMultiMode("order"))
  mmMergedBtn.addEventListener("click", () => setMultiMode("merged"))
  styleEditBtn.addEventListener("click", () => { styleEditing = !styleEditing; renderStyleChips() })
  styleMoreBtn.addEventListener("click", () => { styleExpanded = !styleExpanded; renderStyleChips() })
  // Edit mode drag-to-reorder (chips carry their order key in data-key).
  let dragKey: string | null = null
  styleGridEl.addEventListener("dragstart", (e) => {
    const c = (e.target as HTMLElement).closest(".rw-chip.edit") as HTMLElement | null
    if (c) { dragKey = c.dataset.key ?? null; c.classList.add("dragging") }
  })
  styleGridEl.addEventListener("dragover", (e) => { if (dragKey) e.preventDefault() })
  styleGridEl.addEventListener("drop", (e) => {
    e.preventDefault()
    const t = (e.target as HTMLElement).closest(".rw-chip.edit") as HTMLElement | null
    const to = t?.dataset.key
    if (!dragKey || !to || to === dragKey) return
    styleOrderList = moveBefore(allStyles().map((x) => styleKey(x.id)), dragKey, to)
    lastOrderSig = JSON.stringify(styleOrderList)
    dragKey = null
    ctx.sendToBackend({ type: "update_config", config: { styleOrder: styleOrderList } })
    rebuildStyleOptions()
  })
  styleGridEl.addEventListener("dragend", () => { dragKey = null; renderStyleChips() })
  outputEl.addEventListener("input", updateDiffView)

  function endRun() {
    running = false
    runBtn.disabled = false
    runBtn.textContent = "Run"
    runBtn.removeAttribute("aria-busy")
    // Clear the Watch freeze on every run end; success branches re-set it right after
    // when a valid result lands. Prevents a prior success + subsequent cancel/error from
    // leaving Watch stuck (mobile has no Alt+R escape).
    resultPending = false
    if (runTimer) { clearTimeout(runTimer); runTimer = null }
    runBtn.classList.remove("rw-busy"); runProg = 0; runBtn.style.removeProperty("--rw-prog")
    syncActions()
  }

  runBtn.addEventListener("click", () => {
    if (running) { ctx.sendToBackend({ type: "cancel" }); return }
    if (multiOn && multiPicks.length === 0) { setStatus(msgEl, "Pick at least one style.", true); return }
    const multiActive = multiOn && multiPicks.length > 1
    const profileId = multiOn ? multiPicks[0] : styleEl.value
    if (!profileId) { setStatus(msgEl, "Pick a style first.", true); return }
    if (debounce) { clearTimeout(debounce); debounce = null }
    prevOutput = outputEl.value; streamed = false
    const multiFields = multiActive ? { profileIds: multiPicks, multiMode } : {}
    const passes = multiActive ? (multiMode === "order" ? multiPicks.length : 2) : 1
    const isCustom = !multiOn && styleEl.value === "__custom__"
    const customText = isCustom ? customEl.value.trim() : ""
    if (isCustom && !customText) { setStatus(msgEl, "Enter a custom instruction.", true); return }
    if (!inputEl.value.trim()) { setStatus(msgEl, "Nothing to rewrite — input is empty.", true); return }
    lastRunSig = runSig()
    runMerged = multiActive && multiMode === "merged"
    const passCount = multiActive && multiMode === "order" ? multiPicks.length : 1
    runSteps = (multiCapture ? multiCapture.segments.length : 1) * passCount + (runMerged ? 1 : 0)
    runPassWords = Math.max(1, Math.round(wc(inputEl.value) * (parseInt(lenValEl.value, 10) || 100) / 100))
    runProg = 0; runBtn.style.setProperty("--rw-prog", "0"); runBtn.classList.add("rw-busy")
    running = true; runBtn.setAttribute("aria-busy", "true"); syncActions(); updateDiffView(); setStatus(msgEl, "Rewriting…")
    if (runTimer) clearTimeout(runTimer)
    // rewrite_multi runs its segments SEQUENTIALLY, each with its own full backend timeout,
    // so budget the watchdog per segment — otherwise a multi-segment run trips it while the
    // backend is still legitimately working, and the real result lands on a reset UI.
    const segCount = multiCapture ? Math.max(1, multiCapture.segments.length) : 1
    runTimer = setTimeout(() => {
      runTimer = null
      runRequestId = ""
      running = false; runBtn.disabled = false; runBtn.removeAttribute("aria-busy"); runBtn.classList.remove("rw-busy"); runProg = 0; syncActions()
      setStatus(msgEl, "Timed out waiting for a response. Try again.", true)
    }, RUN_WATCHDOG_MS * segCount * passes)
    const active = ctx.getActiveChat()
    runRequestId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
    if (multiCapture) {
      ctx.sendToBackend({
        type: "rewrite_multi",
        requestId: runRequestId,
        segments: multiCapture.segments.map((s) => ({ messageId: s.messageId, text: s.text, R: s.R, rs: s.rs, re: s.re })),
        profileId,
        ...multiFields,
        customPrompt: isCustom ? customText : undefined,
        concise: conciseEl.checked,
        connectionId: connEl.value,
        lengthPct: parseInt(lenValEl.value, 10) || 100,
        chatId: multiCapture.chatId,
        characterId: active.characterId ?? undefined,
      })
    } else {
      ctx.sendToBackend({
        type: "rewrite",
        requestId: runRequestId,
        profileId,
        ...multiFields,
        customPrompt: isCustom ? customText : undefined,
        text: inputEl.value,
        concise: conciseEl.checked,
        connectionId: connEl.value,
        lengthPct: parseInt(lenValEl.value, 10) || 100,
        chatId: capture?.chatId ?? active.chatId ?? undefined,
        messageId: capture?.messageId,
        characterId: active.characterId ?? undefined,
        R: capture?.R, rs: capture?.rs, re: capture?.re,
      })
    }
    if (isCustom) saveCustom(customText)
  })

  applyBtn.addEventListener("click", () => {
    if (multiCapture) {
      const items = multiCapture.segments
        .filter((s) => s.output != null)
        .map((s) => ({ messageId: s.messageId, R: s.R, rs: s.rs, re: s.re, output: s.output as string }))
      if (!items.length) { setStatus(msgEl, "Output is empty — run a rewrite first.", true); return }
      if (multiCapture.chatId !== ctx.getActiveChat().chatId) {
        setStatus(msgEl, "That selection is from a different chat — switch back or re-select here.", true); return
      }
      // Per-segment stale-capture guard — mirrors the single-apply liveR check. If ANY of the
      // touched messages changed since capture (edit/swipe/regenerate), refuse the whole batch
      // rather than trusting the backend normForCompare guard alone.
      for (const s of multiCapture.segments) {
        const liveR = liveRenderedFor(s.messageId)
        if (liveR === null || liveR !== s.R) {
          setStatus(msgEl, "One or more messages changed since you selected them. Re-select and run again.", true)
          return
        }
      }
      applyBtn.disabled = true; setStatus(msgEl, "Applying…")
      ctx.sendToBackend({ type: "apply_multi", chatId: multiCapture.chatId, items })
      return
    }
    if (!capture) { setStatus(msgEl, "No captured selection. Turn on Watch mode and highlight text in a message.", true); return }
    if (!outputEl.value.trim()) { setStatus(msgEl, "Output is empty — run a rewrite first.", true); return }
    // Stale-capture guards. Refuse if the user switched chats, or if the captured message
    // changed since selection (edit/swipe/regenerate) — splicing into changed content can
    // silently land the rewrite in the wrong place.
    if (capture.chatId !== ctx.getActiveChat().chatId) {
      setStatus(msgEl, "That selection is from a different chat — switch back or re-select here.", true); return
    }
    const liveR = liveRenderedFor(capture.messageId)
    if (liveR === null || liveR !== capture.R) {
      capture = null; syncFab()
      setStatus(capEl, "")
      setStatus(msgEl, "The message changed since you selected it. Re-select the text and run again.", true)
      return
    }
    applyBtn.disabled = true; setStatus(msgEl, "Applying…")
    ctx.sendToBackend({
      type: "apply",
      chatId: capture.chatId,
      messageId: capture.messageId,
      R: capture.R,
      rs: capture.rs,
      re: capture.re,
      output: outputEl.value,
    })
  })

  undoBtn.addEventListener("click", () => ctx.sendToBackend({ type: "undo" }))
  redoBtn.addEventListener("click", () => ctx.sendToBackend({ type: "redo" }))

  copyBtn.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(outputEl.value); setStatus(msgEl, "Copied output.") }
    catch { setStatus(msgEl, "Copy failed.", true) }
  })

  // ── Backend responses ──
  const unsub = ctx.onBackendMessage((raw: unknown) => {
    const m = raw as BackendMsg
    // A reply for another tab's run, or for a run the watchdog already gave up on.
    if ("requestId" in m && m.requestId && m.requestId !== runRequestId) return
    switch (m.type) {
      case "config": {
        lastConfig = m.config as RewriteConfig
        const cfg = m.config as RewriteConfig
        pendingConnId = cfg.connectionId
        if ([...connEl.options].some(o => o.value === pendingConnId)) connEl.value = pendingConnId
        syncConnBadge()
        watchEl.checked = cfg.watch
        multiMode = cfg.multiMode === "merged" ? "merged" : "order"
        conciseEl.checked = cfg.concise
        lenEl.value = String(pctToPos(cfg.lengthPct))
        lenValEl.value = String(cfg.lengthPct)
        autoApplyEl.checked = cfg.autoApply
        debugEl.checked = cfg.debug
        ctxPrev.checked = cfg.usePrevMessages
        ctxChar.checked = cfg.useCharCard
        ctxPersona.checked = cfg.useUserPersona
        ctxSpeaker.checked = cfg.speakerAware
        ctxMemory.checked = cfg.useMemory
        ctxLore.checked = cfg.useLorebook
        customPromptsList = cfg.customPrompts || []
        repopulateSaved()
        // Skip rebuilding the style-management list if custom/hidden profiles didn't change —
        // otherwise every toggle of a Hide-built-in checkbox rebuilds the checkboxes and
        // steals focus from the one the user just clicked.
        const nextCustoms = JSON.stringify(cfg.customProfiles || [])
        const nextHidden = JSON.stringify(cfg.hiddenProfiles || [])
        const nextAutos = JSON.stringify(cfg.autoProfiles || {})
        const nextOrder = JSON.stringify(cfg.styleOrder || [])
        const profilesChanged = nextCustoms !== lastProfilesSig || nextHidden !== lastHiddenSig || nextAutos !== lastAutoSig || nextOrder !== lastOrderSig
        lastProfilesSig = nextCustoms; lastHiddenSig = nextHidden; lastAutoSig = nextAutos; lastOrderSig = nextOrder
        styleOrderList = cfg.styleOrder || []
        customProfilesList = cfg.customProfiles || []
        hiddenProfilesList = cfg.hiddenProfiles || []
        autoProfilesMap = cfg.autoProfiles || {}
        if (profilesChanged) { rebuildStyleOptions(); renderStyleMgmt() } else renderStyleChips()
        // Reflect the persisted cost-panel collapse state. Set the property directly to
        // avoid round-tripping the toggle handler back into update_config.
        setDetails(!cfg.costCollapsed, false)
        // Restore diff toggle and apply its show/hide effect. Fields are non-optional in the
        // RewriteConfig type and always defaulted via DEFAULT_CONFIG merge in loadConfig.
        diffToggle.checked = cfg.showDiff
        updateDiffView()
        histDepthEl.value = String(cfg.historyDepth)
        timeoutEl.value = String(cfg.timeoutSec)
        RUN_WATCHDOG_MS = cfg.timeoutSec * 1000 + 5_000
        tempEl.value = cfg.temperature == null ? "" : String(cfg.temperature)
        topPEl.value = cfg.topP == null ? "" : String(cfg.topP)
        topKEl.value = cfg.topK == null ? "" : String(cfg.topK)
        maxTokEl.value = cfg.maxTokens == null ? "" : String(cfg.maxTokens)
        freqPenEl.value = cfg.frequencyPenalty == null ? "" : String(cfg.frequencyPenalty)
        presPenEl.value = cfg.presencePenalty == null ? "" : String(cfg.presencePenalty)
        applyHelpersEl.checked = cfg.applyParamsToHelpers
        syncSummaries()
        renderEstimate()
        // Surface a persistence-failure signal from update_config / reset_config.
        if (m.persisted === false) setStatus(msgEl, "Settings could not be saved to disk — changes may not survive a restart.", true)
        // Refresh the estimate once after the initial sync if there's already input.
        if (inputEl.value.trim()) schedulePreview()
        break
      }
      case "rewrite_result": endRun(); outputEl.value = m.text; resultPending = true; setView(diffToggle.checked ? "diff" : "out"); setStatus(msgEl, `Done.${m.tokens ? ` · prompt ~${m.tokens} tok` : ""}`); updateDiffView(); if (autoApplyEl.checked && capture) applyBtn.click(); break
      case "rewrite_chunk": {
        if (!running) break
        outputEl.value = m.text
        if (!streamed) { streamed = true; setView("out") }
        outputEl.scrollTop = outputEl.scrollHeight
        setProgress(((runMerged ? 1 : 0) + (m.pass - 1) + Math.min(0.95, wc(m.text) / runPassWords)) / runSteps)
        setStatus(msgEl, `${m.passes > 1 ? `Pass ${m.pass} of ${m.passes} · ${m.label} · ` : ""}Writing… ${wc(m.text)} word${wc(m.text) === 1 ? "" : "s"}`)
        break
      }
      case "rewrite_stage": {
        if (!running) break
        if (m.stage === "pass") setProgress(((runMerged ? 1 : 0) + ((m.segment ?? 1) - 1) * (m.passes ?? 1) + ((m.pass ?? 1) - 1)) / runSteps)
        if (m.stage === "merging") setStatus(msgEl, `Merging ${m.passes} styles into one prompt…`)
        else setStatus(msgEl, `${m.segments ? `Message ${m.segment} of ${m.segments} · ` : ""}Pass ${m.pass} of ${m.passes} · ${m.label}…`)
        break
      }
      case "rewrite_multi_result": {
        endRun()
        if (multiCapture) {
          // Store each output onto its matching segment (by messageId).
          for (const r of m.segments) {
            const seg = multiCapture.segments.find((s) => s.messageId === r.messageId)
            if (seg) seg.output = r.output
          }
          outputEl.value = multiCapture.segments.map((s) => s.output ?? "").join(SEG_SEP)
          // outputEl.readOnly was already set true by doCapture when the multi-capture was
          // taken; nothing clears it between capture and result, so no need to reassert.
          resultPending = true
          setView(diffToggle.checked ? "diff" : "out")
          const n = multiCapture.segments.filter((s) => s.output != null).length
          setStatus(msgEl, `Rewrote ${n} messages — Apply applies all.${m.tokens ? ` · prompt ~${m.tokens} tok` : ""}`)
          updateDiffView()
          if (autoApplyEl.checked && !m.partial) applyBtn.click()
        }
        break
      }
      // Terminal error/cancel states must fully release UI locks — mirrors endRun's role of
      // clearing the Watch freeze. Without this, multi-rewrite errors leave outputEl frozen
      // read-only with stale segment content and no way to edit or re-run without a reload.
      case "rewrite_error":
      case "rewrite_cancelled": {
        const partial = !!multiCapture?.segments.some((s) => s.output != null)
        endRun()
        if (partial) resultPending = true // keep the finished segments applyable
        else { outputEl.readOnly = false; multiCapture = null; syncFab() }
        // A streamed run that didn't finish leaves the previous result in place.
        if (streamed && !multiCapture) outputEl.value = prevOutput
        streamed = false
        updateDiffView()
        if (m.type === "rewrite_error") setStatus(msgEl, m.error, true)
        else setStatus(msgEl, partial ? `${m.reason ?? "Cancelled."} Finished messages can still be applied.` : (m.reason ?? "Cancelled."))
        break
      }
      case "apply_done": applyBtn.disabled = false; resultPending = false; syncActions(); undoBtn.disabled = !m.canUndo; redoBtn.disabled = !m.canRedo; setStatus(msgEl, "Applied to message ✓"); break
      case "apply_multi_done": {
        applyBtn.disabled = false
        undoBtn.disabled = !m.canUndo
        redoBtn.disabled = !m.canRedo
        setStatus(msgEl, `Applied ${m.applied} message(s).${m.skipped.length ? " Skipped " + m.skipped.length + " (couldn't locate)." : ""}`)
        multiCapture = null; syncFab()
        resultPending = false
        outputEl.readOnly = false
        syncActions()
        break
      }
      // apply_error covers both single and multi failures (backend uses one variant). Fully
      // reset UI locks the same way apply_multi_done does, so Watch + output stay usable.
      case "apply_error": applyBtn.disabled = false; syncActions(); setStatus(msgEl, m.error, true); break
      case "undo_done": undoBtn.disabled = !m.canUndo; redoBtn.disabled = !m.canRedo; setStatus(msgEl, "Reverted ✓"); break
      case "undo_error": setStatus(msgEl, m.error, true); break
      case "redo_done": undoBtn.disabled = !m.canUndo; redoBtn.disabled = !m.canRedo; setStatus(msgEl, "Reapplied ✓"); break
      case "redo_error": setStatus(msgEl, m.error, true); break
      case "history": undoBtn.disabled = !m.canUndo; redoBtn.disabled = !m.canRedo; break
      case "connections": populateConnections(m.connections); syncConnBadge(); break
      case "refine_result": clearAiWatchdog(refineBtn); refineBtn.disabled = false; refineBtn.innerHTML = aiBtn("Refine"); customEl.value = m.text; setStatus(msgEl, "Refined."); break
      case "refine_error": clearAiWatchdog(refineBtn); refineBtn.disabled = false; refineBtn.innerHTML = aiBtn("Refine"); setStatus(msgEl, m.error, true); break
      case "architect_result": clearAiWatchdog(architectBtn); architectBtn.disabled = false; architectBtn.innerHTML = aiBtn("AI generate style"); newProfName.value = m.name; newProfPrompt.value = m.prompt; setStatus(msgEl, "Style drafted — review and Add."); break
      case "architect_error": clearAiWatchdog(architectBtn); architectBtn.disabled = false; architectBtn.innerHTML = aiBtn("AI generate style"); setStatus(msgEl, m.error, true); break
      case "autoprofile_result": {
        clearAiWatchdog(autoStyleBtn); autoStyleBtn.disabled = false
        autoProfilesMap[m.chatId] = { name: m.name, prompt: m.prompt }
        // Keep sig in sync with the local mutation so the config echo that follows the
        // backend's autoprofile persistence doesn't trigger a redundant re-render.
        syncProfileSigs()
        rebuildStyleOptions()
        // Only auto-select the new style if the user is still in the chat that was generating.
        // rebuildStyleOptions only adds the `auto:<chatId>` option for the ACTIVE chat, so a
        // switched-chat set would silently no-op and confusingly say "Style ready".
        if (ctx.getActiveChat().chatId === m.chatId) {
          styleEl.value = "auto:" + m.chatId
          styleEl.dispatchEvent(new Event("change"))
          setStatus(msgEl, `Style ready: ${m.name}`)
        } else {
          setStatus(msgEl, `Style saved for that chat: ${m.name}`)
        }
        break
      }
      case "autoprofile_error": clearAiWatchdog(autoStyleBtn); autoStyleBtn.disabled = false; setStatus(msgEl, m.error, true); break
      case "debug": {
        const entries = (m as { type: "debug"; entries: DebugEntry[] }).entries
        if (!entries.length) { setStatus(msgEl, "Debug log is empty (enable Debug log, then run a rewrite)."); break }
        const blob = new Blob([JSON.stringify(entries, null, 2)], { type: "application/json" })
        const a = document.createElement("a")
        a.href = URL.createObjectURL(blob)
        a.download = "rewrite-debug.json"
        a.click()
        URL.revokeObjectURL(a.href)
        setStatus(msgEl, `Debug log exported (${entries.length} entr${entries.length === 1 ? "y" : "ies"}).`)
        break
      }
      case "token_estimate": {
        if (m.seq != null && m.seq < previewSeq) break
        lastEstimate = m
        renderEstimate()
        break
      }
    }
  })

  // Initial button states are set by the `history` handler once it returns.
  ctx.sendToBackend({ type: "get_config" })
  ctx.sendToBackend({ type: "get_connections" })
  ctx.sendToBackend({ type: "get_history" })

  return () => {
    document.removeEventListener("selectionchange", onSelectionChange)
    document.removeEventListener("keydown", onKeyDown)
    if (debounce) clearTimeout(debounce)
    if (runTimer) clearTimeout(runTimer)
    if (previewTimer) clearTimeout(previewTimer)
    for (const t of aiWatchdogs.values()) clearTimeout(t)
    aiWatchdogs.clear()
    unsub()
    fitObserver.disconnect()
    window.removeEventListener("resize", fitPanel)
    offActivate()
    fab?.destroy()
    removeStyle()
    ctx.dom.cleanup()
    tab.destroy()
  }
}
