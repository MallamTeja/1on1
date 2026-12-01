/**
 * tests/helpers/clockStub.js — a controllable clock for the spawned server,
 * loaded with `node --import` via startServer({ preload }), exactly like
 * googleStub.js replaces fetch. Production code is untouched: it keeps calling
 * Date.now(), and only this test process's Date.now is shifted.
 *
 * Control: the test writes a millisecond offset into the file named by
 * CLOCK_OFFSET_FILE; every Date.now() call reads it. A file, not IPC, because
 * the test and the server are separate processes and a file is the simplest
 * channel both already share.
 */
// Sync read: Date.now() is synchronous and must stay so.
import { readFileSync } from 'node:fs';

// The real clock, captured before the override.
const realNow = Date.now;
// Where the test writes the offset; absent -> no shift.
const file = process.env.CLOCK_OFFSET_FILE;

/** Current offset in ms; 0 when the file is missing or unreadable. */
function offset() {
  // No file configured: behave exactly like the real clock.
  if (!file) return 0;
  try {
    // Re-read each call so the test can move time without restarting.
    return Number(readFileSync(file, 'utf8')) || 0;
  } catch {
    // Not written yet: no shift.
    return 0;
  }
}

// Shifted clock for everything that asks Date.now() (routes, jose, ids).
Date.now = () => realNow() + offset();
