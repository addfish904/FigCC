// Keeps the bridge running on Windows. Started windowless by the Scheduled
// Task through a wscript wrapper, which itself restarts this script if it
// exits; see scripts/bridge-service.js.
//
// This used to be a batch-file loop, which froze for good the first time a
// console control event reached it: cmd answers Ctrl+C/Ctrl+Break inside a
// batch file by asking "Terminate batch job (Y/N)?" and waits for a key on a
// window nobody can see. Supervising from node has no such prompt, and
// ignoring those events here keeps the supervisor alive when they arrive.
//
// Everything this process would print goes to a hidden console that nobody
// reads, so it logs its own lifecycle to bridge-supervisor.log. Without that,
// a supervisor that died left no trace of why.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA_DIR = path.join(ROOT, '.figcodex-data');
const SERVER_ENTRY = path.join(ROOT, 'bridge', 'server.js');
// Lets uninstall stop supervision deliberately instead of racing a restart.
const STOP_FLAG = path.join(DATA_DIR, 'bridge-stop');
const SUPERVISOR_LOG = path.join(DATA_DIR, 'bridge-supervisor.log');
const MAX_LOG_BYTES = 512 * 1024;
const RESTART_DELAY_MS = 5_000;

function log(message) {
  try {
    appendFileSync(SUPERVISOR_LOG, `${new Date().toISOString()} [${process.pid}] ${message}\n`);
  } catch {
    // Logging must never be the thing that takes the supervisor down.
  }
}

try {
  mkdirSync(DATA_DIR, { recursive: true });
  if (statSync(SUPERVISOR_LOG, { throwIfNoEntry: false })?.size > MAX_LOG_BYTES) {
    renameSync(SUPERVISOR_LOG, `${SUPERVISOR_LOG}.old`);
  }
} catch {
  // A log we cannot rotate is still better than no supervisor.
}

for (const signal of ['SIGINT', 'SIGBREAK', 'SIGHUP']) {
  process.on(signal, () => log(`ignored ${signal}`));
}

// The supervisor's only job is to outlive the bridge. A transient failure in
// the restart path -- a log file briefly locked, a failed spawn -- must lead
// to another attempt, not to the supervisor itself exiting.
process.on('uncaughtException', (error) => {
  log(`uncaught exception: ${error?.stack || error}`);
  scheduleStart();
});
process.on('unhandledRejection', (reason) => {
  log(`unhandled rejection: ${reason?.stack || reason}`);
});

let startTimer = null;
function scheduleStart() {
  if (startTimer) return;
  startTimer = setTimeout(() => {
    startTimer = null;
    start();
  }, RESTART_DELAY_MS);
}

function start() {
  if (existsSync(STOP_FLAG)) {
    log('stop flag present, exiting');
    process.exit(0);
  }
  let stdout;
  let stderr;
  try {
    stdout = openSync(path.join(DATA_DIR, 'bridge-stdout.log'), 'a');
    stderr = openSync(path.join(DATA_DIR, 'bridge-stderr.log'), 'a');
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      stdio: ['ignore', stdout, stderr],
      windowsHide: true,
    });
    log(`bridge started pid=${child.pid}`);
    // A failed spawn can raise both 'error' and 'exit'; restart only once.
    let handled = false;
    const onEnd = (detail) => {
      if (handled) return;
      handled = true;
      log(`bridge ended ${detail}`);
      if (existsSync(STOP_FLAG)) {
        log('stop flag present, exiting');
        process.exit(0);
      }
      scheduleStart();
    };
    child.on('exit', (code, signal) => onEnd(`code=${code} signal=${signal}`));
    child.on('error', (error) => onEnd(`error=${error?.message || error}`));
  } catch (error) {
    log(`could not start bridge: ${error?.stack || error}`);
    scheduleStart();
  } finally {
    // The child holds its own handles now; keeping these open would leak a
    // pair on every restart.
    if (stdout !== undefined) closeSync(stdout);
    if (stderr !== undefined) closeSync(stderr);
  }
}

log(`supervisor started node=${process.version}`);
start();
