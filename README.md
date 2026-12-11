<p align="center">
  <img src="docs/assets/hero.svg" alt="chrome-ringan — how light can a Chrome-based browser actually get? Measured, not guessed." width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A518-339933.svg" alt="Node 18+">
  <img src="https://img.shields.io/badge/platform-Linux-blue.svg" alt="Linux">
  <img src="https://img.shields.io/badge/dependencies-none-brightgreen.svg" alt="No dependencies">
</p>

# chrome-ringan

**Can you make a Chrome-based browser as light as [Lightpanda](https://lightpanda.io)?**
Short answer, measured on a real machine: **no — and flags won't get you there.**
Chrome idles at ~330 MB no matter which "light" flags you pass. The only
meaningfully lighter Chrome is `chrome-headless-shell` (~149 MB idle), and it
cannot run extensions. Lightpanda idles at **11 MB** — thirty times lighter —
because it is not Chrome at all: no GUI, no pixel rendering, no extension
platform.

This repo is the benchmark that proves it, so you can run the same measurement
on your own machine instead of trusting blog posts (including this one).

```
$ node bench.mjs
chrome-ringan benchmark — page: http://127.0.0.1:45315/bench-page.html
MemAvailable at start: 1186 MB · runs per variant: 3

Lightpanda (baseline, not Chrome)            cold   1634 ms · peak   36 MB · CDP ready    127 ms · idle   11 MB
chrome-headless-shell (no extensions)        cold    989 ms · peak  265 MB · CDP ready    124 ms · idle  149 MB
Chrome light flags (extensions ON)           cold   2091 ms · peak  450 MB · CDP ready    363 ms · idle  340 MB
Chrome light + renderer-process-limit=1      cold   2038 ms · peak  430 MB · CDP ready    380 ms · idle  321 MB
Chrome light + extensions OFF                cold   2085 ms · peak  436 MB · CDP ready    384 ms · idle  325 MB
Chrome headless default                      cold   2115 ms · peak  434 MB · CDP ready    353 ms · idle  330 MB
```

## The results, honestly

Measured 11 Dec 2026 on a busy 8 GB Linux VM (Chrome 159, Lightpanda nightly,
headless shell from Playwright's Chromium 159 build). Median of 3 runs.
Memory is **PSS** (proportional set size), the honest footprint — see
[Why PSS](#why-pss-not-rss) below.

| Variant | Cold fetch | Peak memory | CDP ready | Idle memory | Extensions? |
|---|---|---|---|---|---|
| Lightpanda | 1634 ms | 36 MB | 127 ms | **11 MB** | No |
| chrome-headless-shell | **989 ms** | 265 MB | 124 ms | 149 MB | No |
| Chrome light flags | 2091 ms | 450 MB | 363 ms | 340 MB | Yes |
| Chrome light + renderer limit | 2038 ms | 430 MB | 380 ms | 321 MB | Yes |
| Chrome light, extensions off | 2085 ms | 436 MB | 384 ms | 325 MB | Off |
| Chrome headless default | 2115 ms | 434 MB | 353 ms | 330 MB | Yes |

What this actually says:

1. **"Light" flags do not lighten Chrome.** Default vs light vs extensions-off
   are the same number within noise (~325–340 MB idle). The footprint is core
   Blink + V8 + the multi-process architecture, not the services the flags
   disable. Anyone selling you a flag list that halves Chrome's memory is
   measuring wrong (probably summed RSS — see below).
2. **Headless shell is the only real diet** — less than half the idle memory
   and the fastest cold fetch — because Google actually removed code from
   that build. The price: no extension support at all. No wallet extensions,
   no content scripts, nothing.
3. **Lightpanda is a different species.** 11 MB idle, 36 MB peak. It achieves
   this by not being a browser you can look at: DOM + JavaScript + network,
   no layout-to-pixels pipeline, no GUI, no extension platform. On this
   JS-heavy page its cold fetch (1634 ms) beat full Chrome but lost to
   headless shell.
4. **Extensions are not the weight.** Turning them off saved ~15 MB. If you
   need a wallet extension, full Chrome at ~330 MB idle is simply the cost
   of admission.

## So what should you actually run?

| Your situation | Run | Why |
|---|---|---|
| Need wallet / any extension | Full Chrome headless | Only build where extensions work; ~330 MB idle is the floor, flags won't change it |
| Automation, no extensions | chrome-headless-shell | Half the memory, fastest cold start, still real Blink/V8 |
| Scraping / rendering at scale | Lightpanda | 11 MB idle; run dozens where Chrome fits one |
| Both light *and* logged-in sessions | Hybrid | Lightpanda for the light work, Chrome only when an extension or session is required; share the session via cookies/localStorage injection over CDP |

## Quickstart

```bash
git clone https://github.com/hajeesam/chrome-ringan.git
cd chrome-ringan
node bench.mjs
```

Requirements: Node 18+, Linux, and whichever browsers you want measured
(missing ones are skipped with a clear message):

- `google-chrome` in PATH (or set `CHROME_RINGAN_CHROME`)
- `lightpanda` in PATH (or set `CHROME_RINGAN_LIGHTPANDA`)
- chrome-headless-shell: auto-detected from Playwright's cache
  (`~/.cache/ms-playwright/chromium_headless_shell-*`), or set
  `CHROME_RINGAN_HEADLESS_SHELL`

Options:

```bash
node bench.mjs --runs 5              # more runs per variant (median)
node bench.mjs --only lightpanda,chrome-light
node bench.mjs --json                # machine-readable results
```

## How it works

Every variant loads the **same deterministic local page**
(`bench-page.html`: JavaScript builds 3000 DOM rows, then writes a
`BENCH-DONE` marker), served over `http://127.0.0.1` by the benchmark itself —
no network variance, no flaky egress, identical work for every browser.
A run only counts if the dumped DOM contains the marker, so a crashed or
blocked browser can never "win" by doing nothing.

Two measurements per variant:

- **Cold fetch** — process start → page loaded + DOM dumped → exit.
  Wall time and peak process-tree memory, median of N runs.
- **Idle** — process start → CDP `/json/version` answers (startup time),
  then settled memory after 3 s. This is the number that matters for
  always-on automation.

```mermaid
flowchart TD
    A[Serve bench-page.html on 127.0.0.1] --> B{Memory guard:<br/>enough MemAvailable?}
    B -- no --> B2[Wait up to 20 s, else skip variant]
    B -- yes --> C[Cold fetch x N runs<br/>sample tree PSS every 50 ms]
    C --> D{Marker in dumped DOM?}
    D -- no --> E[Report failure, never a fake win]
    D -- yes --> F[Idle run: CDP ready time<br/>+ settled PSS after 3 s]
    F --> G[Median results table]
```

Safety on a busy machine: each variant runs in a throwaway user-data-dir on
its own CDP port (your real profiles are never touched), a memory guard waits
before each run if `MemAvailable` is low, and a run is aborted if system
memory goes critical mid-flight — benchmarking must never OOM the browser
you actually depend on. Proxy environment variables are cleared for child
processes so the local page can never be routed through an egress proxy.
`--no-sandbox` is added only when running as root, where Chrome refuses to
start without it.

### Why PSS, not RSS

Chrome is ~10 processes sharing libraries and memory. Summing their RSS
counts every shared page once per process — on this machine that produced a
scary and meaningless "1385 MB peak / 1158 MB idle" for the same Chrome that
PSS measures at 434 / 330 MB. PSS (from `/proc/<pid>/smaps_rollup`) counts
shared pages proportionally across the processes sharing them. If a
benchmark shows you summed RSS for a multi-process browser, its conclusions
about which flags "work" are noise. This tool measures PSS only.

### The light flags, for the record

The `chrome-light` variant passes the usual suspects. They are harmless and
some are good hygiene for automation (no sync, no background networking, no
crash reporter phoning home) — they just don't move the memory needle:

```
--disable-gpu --disable-software-rasterizer --disable-dev-shm-usage
--disable-background-networking --disable-sync --disable-default-apps
--disable-component-update --mute-audio --disable-breakpad
--disable-crash-reporter --no-pings
--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication
--js-flags=--max-old-space-size=128
```

## Limitations

- One machine, one page, median of 3. Absolute numbers will differ on your
  hardware; the ratios (flags ≈ default, shell ≈ half, Lightpanda ≈ 1/30)
  are the finding.
- The page is JS/DOM-heavy and local. A media-heavy or network-bound page
  changes cold-fetch times; idle memory barely moves.
- PSS sampling every 50 ms can miss the true instantaneous peak between
  samples. Consistent across variants, so comparisons hold.
- Lightpanda and headless shell cannot be compared on extension workloads —
  they don't have any. That absence is exactly their lightness.

## FAQ

**Can I get Chrome to 50 MB with `--single-process`?**
Single-process mode is unsupported, unstable, and breaks extensions and
site isolation. It was deliberately not benchmarked as a serious option:
a browser that crashes under your automation is not light, it's down.

**Why is Lightpanda's cold fetch slower than headless shell here?**
This page builds 12,000 DOM nodes in JavaScript. Lightpanda's DOM/JS path
is younger than Blink's; on fetch-and-extract workloads it is typically
much faster than Chrome. Either way it does the work in 36 MB peak.

**Does headless shell support `--load-extension`?**
No. Extension support was removed from the headless shell build; that is
the main thing you give up for the smaller footprint.

**My numbers differ. Is the tool broken?**
Probably not — check `MemAvailable` at start (printed in the output), close
other heavy browsers, and raise `--runs`. If a variant reports
`page marker missing`, the browser failed to load the page and the stderr
tail in the message says why.

## Contributing

Issues and PRs welcome, especially: more variants (WebKit, Servo, other
Chromium builds), more page shapes (media-heavy, network-bound), and results
from other machines. Keep the rules: same page for every variant, marker
verification, PSS only, memory guard stays.

## License

MIT — see [LICENSE](LICENSE).
