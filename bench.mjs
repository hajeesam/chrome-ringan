#!/usr/bin/env node
// chrome-ringan — how light can a Chrome-based browser actually get?
//
// Measures, on THIS machine, with the same deterministic local page:
//   - cold fetch: process start -> page loaded + DOM dumped -> exit
//     (wall time + peak process-tree PSS), median of N runs
//   - idle: process start -> CDP ready (startup ms), then settled
//     process-tree PSS after 3 s
// PSS (proportional set size) is the honest footprint: shared pages are
// counted proportionally, unlike summed RSS which double-counts them.
//
// Variants: Lightpanda (baseline, not Chrome), Chrome headless default,
// Chrome "light" flags (extensions still ON), light + extensions off,
// light + aggressive renderer limit, and chrome-headless-shell.
//
// Safety: every variant runs in a throwaway user-data-dir on its own
// CDP port; nothing touches your real profiles. A memory guard waits
// before each run and aborts a run if system memory gets critical, so
// benchmarking on a busy machine cannot OOM your real browser.
//
// Usage: node bench.mjs [--runs 3] [--json] [--only name1,name2]
// Env:   CHROME_RINGAN_CHROME, CHROME_RINGAN_LIGHTPANDA,
//        CHROME_RINGAN_HEADLESS_SHELL (binary paths; sensible defaults)

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// The page is served over local HTTP (set in main): Lightpanda does not
// support file://, and HTTP is what real automation loads anyway.
let PAGE_URL = 'about:blank';
// Chrome refuses to run as root without --no-sandbox. Only added then.
const SANDBOX_FLAGS = (typeof process.getuid === 'function' && process.getuid() === 0) ? ['--no-sandbox'] : [];
// Local page must never go through an egress proxy from the environment.
const CHILD_ENV = { ...process.env, http_proxy: '', https_proxy: '', HTTP_PROXY: '', HTTPS_PROXY: '', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
const MARKER = 'BENCH-DONE';
const SAMPLE_MS = 50;
const RUN_TIMEOUT_MS = 30_000;
const MEM_GUARD_KB = 150_000;   // wait before a run below this
const MEM_ABORT_KB = 60_000;    // kill a run below this

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
};
const RUNS = Math.max(1, parseInt(opt('--runs', '3'), 10) || 3);
const JSON_OUT = args.includes('--json');
const ONLY = opt('--only', '').split(',').map(s => s.trim()).filter(Boolean);

// ------------------------------------------------------------ binaries ---
function findHeadlessShell() {
  if (process.env.CHROME_RINGAN_HEADLESS_SHELL) return process.env.CHROME_RINGAN_HEADLESS_SHELL;
  const base = join(homedir(), '.cache', 'ms-playwright');
  try {
    for (const d of readdirSync(base).filter(d => d.startsWith('chromium_headless_shell-')).sort().reverse()) {
      const p = join(base, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      if (existsSync(p)) return p;
    }
  } catch { /* not installed */ }
  return null;
}
const CHROME = process.env.CHROME_RINGAN_CHROME || 'google-chrome';
const LIGHTPANDA = process.env.CHROME_RINGAN_LIGHTPANDA || 'lightpanda';
const SHELL = findHeadlessShell();

// ------------------------------------------------------------- variants --
// Light flags: cut GPU, sync, background networking and other services a
// single-purpose automation browser does not need. Extensions stay ON.
const LIGHT_FLAGS = [
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-default-apps',
  '--disable-component-update',
  '--mute-audio',
  '--disable-breakpad',
  '--disable-crash-reporter',
  '--no-pings',
  '--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication',
  '--js-flags=--max-old-space-size=128',
];
const chromeCold = flags => (tmp) => ['--headless=new', '--no-first-run', ...SANDBOX_FLAGS, `--user-data-dir=${tmp}`, ...flags, '--dump-dom', PAGE_URL];
const chromeIdle = flags => (tmp, port) => ['--headless=new', '--no-first-run', ...SANDBOX_FLAGS, `--user-data-dir=${tmp}`, `--remote-debugging-port=${port}`, ...flags, 'about:blank'];

const VARIANTS = [
  {
    name: 'lightpanda', label: 'Lightpanda (baseline, not Chrome)', bin: LIGHTPANDA,
    cold: () => ['fetch', '--dump', 'html', PAGE_URL],
    idle: (tmp, port) => ['serve', '--host', '127.0.0.1', '--port', String(port)],
  },
  ...(SHELL ? [{
    name: 'headless-shell', label: 'chrome-headless-shell (no extensions)', bin: SHELL,
    cold: (tmp) => ['--no-first-run', ...SANDBOX_FLAGS, `--user-data-dir=${tmp}`, '--dump-dom', PAGE_URL],
    idle: (tmp, port) => ['--no-first-run', ...SANDBOX_FLAGS, `--user-data-dir=${tmp}`, `--remote-debugging-port=${port}`, 'about:blank'],
  }] : []),
  {
    name: 'chrome-light', label: 'Chrome light flags (extensions ON)', bin: CHROME,
    cold: chromeCold(LIGHT_FLAGS), idle: chromeIdle(LIGHT_FLAGS),
  },
  {
    name: 'chrome-aggressive', label: 'Chrome light + renderer-process-limit=1', bin: CHROME,
    cold: chromeCold([...LIGHT_FLAGS, '--renderer-process-limit=1']),
    idle: chromeIdle([...LIGHT_FLAGS, '--renderer-process-limit=1']),
  },
  {
    name: 'chrome-light-noext', label: 'Chrome light + extensions OFF', bin: CHROME,
    cold: chromeCold([...LIGHT_FLAGS, '--disable-extensions']),
    idle: chromeIdle([...LIGHT_FLAGS, '--disable-extensions']),
  },
  {
    name: 'chrome-default', label: 'Chrome headless default', bin: CHROME,
    cold: chromeCold([]), idle: chromeIdle([]),
  },
].filter(v => ONLY.length === 0 || ONLY.includes(v.name));

// -------------------------------------------------------------- helpers --
const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = xs => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

function memAvailableKB() {
  try {
    const m = readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)\s+kB/);
    return m ? parseInt(m[1], 10) : Infinity;
  } catch { return Infinity; }
}

// Sum PSS (KB) of rootPid and all its descendants. PSS counts shared
// pages proportionally across the processes sharing them; summing RSS
// instead double-counts Chrome's shared libraries once per subprocess
// and inflates the footprint several-fold.
function treeRssKB(rootPid) {
  let out;
  try { out = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' }); }
  catch { return 0; }
  const children = new Map();
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!m) continue;
    const [, pid, ppid] = m.map(Number);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  let sum = 0; const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    try {
      const smaps = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
      const m = smaps.match(/^Pss:\s+(\d+)\s+kB/m);
      if (m) sum += parseInt(m[1], 10);
    } catch { /* process exited mid-sample */ }
    for (const c of children.get(pid) || []) stack.push(c);
  }
  return sum;
}

async function waitForMemory() {
  const t0 = Date.now();
  while (memAvailableKB() < MEM_GUARD_KB && Date.now() - t0 < 20_000) await sleep(500);
  return memAvailableKB() >= MEM_GUARD_KB;
}

function killGroup(pid) {
  try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
}

// ------------------------------------------------------------ cold fetch -
async function coldFetch(variant) {
  const tmp = mkdtempSync(join(tmpdir(), 'chrome-ringan-'));
  const t0 = Date.now();
  let peakKB = 0, stdout = '', stderr = '', aborted = false;
  const child = spawn(variant.bin, variant.cold(tmp), { detached: true, env: CHILD_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr = (stderr + d).slice(-400); });
  const sampler = setInterval(() => {
    peakKB = Math.max(peakKB, treeRssKB(child.pid));
    if (memAvailableKB() < MEM_ABORT_KB) { aborted = true; killGroup(child.pid); }
  }, SAMPLE_MS);
  const killer = setTimeout(() => killGroup(child.pid), RUN_TIMEOUT_MS);
  const code = await new Promise(res => {
    child.on('error', () => res(-1));
    child.on('close', c => res(c));
  });
  clearInterval(sampler); clearTimeout(killer);
  peakKB = Math.max(peakKB, treeRssKB(child.pid));
  rmSync(tmp, { recursive: true, force: true });
  const ms = Date.now() - t0;
  if (aborted) return { error: 'aborted: system memory critical' };
  if (code !== 0) return { error: `exit ${code}: ${stderr.trim().split('\n').pop() || ''}` };
  if (!stdout.includes(MARKER)) return { error: `page marker missing (load failed?): ${stderr.trim().split('\n').pop() || ''}` };
  return { ms, peakMB: peakKB / 1024 };
}

// ----------------------------------------------------------------- idle --
async function idleMeasure(variant, port) {
  const tmp = mkdtempSync(join(tmpdir(), 'chrome-ringan-'));
  const t0 = Date.now();
  const child = spawn(variant.bin, variant.idle(tmp, port), { detached: true, env: CHILD_ENV, stdio: 'ignore' });
  let spawnError = false;
  child.on('error', () => { spawnError = true; });
  let readyMs = null;
  while (Date.now() - t0 < RUN_TIMEOUT_MS && !spawnError) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) { readyMs = Date.now() - t0; break; }
    } catch { /* not up yet */ }
    if (memAvailableKB() < MEM_ABORT_KB) break;
    await sleep(100);
  }
  let idleMB = null;
  if (readyMs !== null) {
    await sleep(3000);
    const samples = [];
    for (let i = 0; i < 5; i++) { samples.push(treeRssKB(child.pid) / 1024); await sleep(200); }
    idleMB = median(samples);
  }
  killGroup(child.pid);
  await sleep(500);
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
  rmSync(tmp, { recursive: true, force: true });
  if (spawnError) return { error: 'binary not found / spawn failed' };
  if (readyMs === null) return { error: 'CDP never became ready' };
  return { startupMs: readyMs, idleMB };
}

// ------------------------------------------------------------------ main -
const pageHtml = readFileSync(join(HERE, 'bench-page.html'));
const server = createServer((req, res) => {
  if (req.url === '/bench-page.html') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(pageHtml); }
  else { res.writeHead(404); res.end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
PAGE_URL = `http://127.0.0.1:${server.address().port}/bench-page.html`;

const results = [];
let port = 19441;
if (!JSON_OUT) {
  console.log(`chrome-ringan benchmark — page: ${PAGE_URL}`);
  console.log(`MemAvailable at start: ${Math.round(memAvailableKB() / 1024)} MB · runs per variant: ${RUNS}\n`);
}
for (const v of VARIANTS) {
  const row = { name: v.name, label: v.label };
  const colds = [];
  for (let i = 0; i < RUNS; i++) {
    if (!(await waitForMemory())) { row.error = 'skipped: system memory too low'; break; }
    const r = await coldFetch(v);
    if (r.error) { row.error = r.error; break; }
    colds.push(r);
    await sleep(1000);
  }
  if (!row.error && colds.length) {
    row.coldMs = Math.round(median(colds.map(c => c.ms)));
    row.coldPeakMB = Math.round(median(colds.map(c => c.peakMB)));
  }
  if (!row.error) {
    if (await waitForMemory()) {
      const idle = await idleMeasure(v, port++);
      if (idle.error) row.idleError = idle.error;
      else { row.startupMs = idle.startupMs; row.idleMB = Math.round(idle.idleMB); }
    } else row.idleError = 'skipped: system memory too low';
  }
  results.push(row);
  if (!JSON_OUT) {
    if (row.error) console.log(`${v.label.padEnd(44)} ${row.error}`);
    else console.log(
      `${v.label.padEnd(44)} cold ${String(row.coldMs).padStart(6)} ms · peak ${String(row.coldPeakMB).padStart(4)} MB` +
      (row.idleMB !== undefined
        ? ` · CDP ready ${String(row.startupMs).padStart(6)} ms · idle ${String(row.idleMB).padStart(4)} MB`
        : ` · idle: ${row.idleError}`));
  }
  await sleep(1000);
}
server.close();
if (JSON_OUT) console.log(JSON.stringify({ page: PAGE_URL, runs: RUNS, results }, null, 2));
