# Your Chrome Has 80 Tabs Open. Your RAM Can Feel It.

## The problem: tab hoarding is a job requirement, not a habit

If you're a developer, your browser is an IDE sidepanel in disguise:

- Three Stack Overflow tabs for three different phrasings of the same error
- Project docs, API references, the merge request, the CI log — each in its own tab
- A graveyard of "I'll read this later" articles

If you're in marketing or ops, it's no better: four admin dashboards, three analytics panels, five competitor pages you're "just benchmarking."

Every one of those tabs is a separate renderer process in Chrome. Hundreds of megabytes, gone. On a 16 GB machine, you restart the browser three times a day — not because you want to, but because it's the only way to get memory back.

## Why the existing solutions annoy me

- **Built-in Memory Saver mode**: fully automatic, and you can't trust it. It doesn't know that the tab you opened 40 minutes ago is mid-research. And when it wakes a tab, your scroll position and half-filled form are simply gone.
- **OneTab-style collapser**: turns tabs into a list, but it's really "close + bookmark." State is still lost, and many of them phone home.
- **Auto-sleep extensions**: timer-based, hands-off — which is exactly the problem. Nothing should put *this* tab to sleep without asking me.

What I actually wanted was: **I decide which tab naps, and you remember how it was lying when it fell asleep.**

So I built it. It's called TabNap.

**GitHub: https://github.com/lingnan-bulu/tabnap**

## What TabNap does

A Manifest V3 Chrome extension. No backend, no account, no analytics, no AI — five plain source files you can read in ten minutes.

### 1. Per-tab sleep/wake, manual, on demand

The popup lists every tab in your current window — favicon, title, URL, status — with a switch per row. Flip it on: the tab is discarded via Chrome's native `chrome.tabs.discard()`, and its renderer memory is released immediately. Flip it off: it reloads.

The active tab, tabs playing audio, and pinned tabs are grayed out with the reason stated. No "video died mid-lecture" incidents.

### 2. Sleep-all, with a whitelist

One click to sleep every idle tab in the window. Domains you add to the whitelist are never batch-slept — your email and your daily dashboards stay awake unless you say otherwise.

### 3. State capture before sleep, best-effort restore on wake

This is the part that makes manual sleep actually usable. Before discarding a tab, TabNap captures:

- **Scroll position** — including sites that put the article inside an inner scrollable container, not the document itself
- **Form drafts** — values of `input`, `textarea`, `select` fields… **excluding password fields, always**
- **Video playback time** — seeks back to where you were; does not autoplay (browser policy respected)

After the tab reloads, a content script applies everything automatically. Click the grayed-out tab directly in the browser instead of using the popup? Still works — snapshots are also matched by URL.

### 4. Everything stays on your machine

Snapshots live in `chrome.storage.session` — memory-backed, per browser session, wiped when you quit Chrome. There is no network code in this extension at all. You can grep to confirm; that's the entire privacy policy.

## What TabNap deliberately does NOT claim

Engineer's honesty corner:

- **No "you saved 1,247 MB!" counters.** Chrome gives extensions no per-tab memory API. Any number like that is fabricated. What *is* real: a discarded tab's renderer process goes away — open Chrome's own Task Manager (⋮ → More tools → Task manager) and watch a tab's memory drop to ~zero when it sleeps.
- **No perfect SPA recovery.** React/Vue apps re-render after wake, so scroll and drafts are restored with retries (1.5 s / 3 s) — best effort. Infinite-scroll feeds and virtual lists can't be fully restored by anything that runs at `document.onload`. The UI says so, instead of hiding it.
- **No custom "unload" hackery.** Sleep is Chrome's native discard. If Chrome does it, it's stable; if Chrome can't, neither can an extension pretending to.

## Try it

No build step, no `npm install`:

```
git clone https://github.com/lingnan-bulu/tabnap
```

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. **Load unpacked** → select the `tabnap` folder
4. Open 80 tabs, sleep 79 of them, feel the fans stop

## Feedback welcome

Especially issues that say *"state didn't restore on this specific site"* — the more weird pages I see, the better the restore heuristics get.

**GitHub: https://github.com/lingnan-bulu/tabnap** ⭐ if it saved your afternoon restart cycle.
