#!/usr/bin/env node
// Deterministically clean a name-resolved draft (retrace-transcript.md) into the
// final transcript: drop Microphone echoes, attribute the surviving Microphone
// lines to the recorder, and strip every [echo]/[solo] tag. The agent supplies the
// few judgment calls (regime, recorder name, per-line corrections) as flags; the
// bulk rewrite stays out of the model so no authoritative content is regenerated.
//
// Usage: clean.mjs <transcript.md> --regime <speakers|headphones> [--recorder "Name"]
//                  [--drop m:ss,m:ss] [--keep m:ss,m:ss]
//   --regime speakers    drop [echo] lines, keep [solo] lines as the recorder's own
//   --regime headphones  keep every Microphone line as the recorder's own
//   --drop  force-drop the Microphone line(s) at these timestamps (a reworded echo
//           the matcher left in [solo])
//   --keep  force-keep the Microphone line(s) at these timestamps (a real
//           contribution the matcher mistagged as [echo])
//
// Overwrites the file in place — this same file is the final artifact. To redo with
// different decisions, re-run prepare.mjs first to regenerate the tagged draft.

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const USAGE =
  'Usage: clean.mjs <transcript.md> --regime <speakers|headphones> [--recorder "Name"] [--drop m:ss,...] [--keep m:ss,...]';

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      regime: { type: "string" },
      recorder: { type: "string" },
      drop: { type: "string" },
      keep: { type: "string" },
    },
  });
} catch (err) {
  console.error(`${err.message}\n${USAGE}`);
  process.exit(64);
}

const transcriptPath = parsed.positionals[0];
const { regime, recorder } = parsed.values;

if (!transcriptPath) {
  console.error(USAGE);
  process.exit(64);
}
if (regime !== "speakers" && regime !== "headphones") {
  console.error(
    '--regime must be "speakers" or "headphones" (resolve an "uncertain" regime with the user first).',
  );
  process.exit(64);
}

function parseTimes(value) {
  return new Set(
    (value || "")
      .split(",")
      .map((time) => time.trim())
      .filter(Boolean),
  );
}
const dropTimes = parseTimes(parsed.values.drop);
const keepTimes = parseTimes(parsed.values.keep);

let raw;
try {
  raw = readFileSync(transcriptPath, "utf8");
} catch {
  console.error(`Cannot read transcript: ${transcriptPath}`);
  process.exit(66);
}

const LINE = /^\[(\d+:\d{2})\] (.+?): ([\s\S]*)$/;

function micTag(label) {
  const match = label.match(/^Microphone\[(echo|solo)\]$/);
  if (match) {
    return match[1];
  }
  return label === "Microphone" ? "solo" : null;
}

function keepMic(tag, time) {
  if (dropTimes.has(time)) {
    return false;
  }
  if (keepTimes.has(time)) {
    return true;
  }
  if (regime === "headphones") {
    return true;
  }
  return tag === "solo";
}

const out = [];
let dropped = 0;
let attributed = 0;
let micSurvives = false;

for (const line of raw.split("\n")) {
  const match = line.match(LINE);
  if (!match) {
    out.push(line);
    continue;
  }
  const [, time, label, text] = match;
  const tag = micTag(label);
  if (tag === null) {
    out.push(`[${time}] ${label}: ${text}`);
    continue;
  }
  if (!keepMic(tag, time)) {
    dropped += 1;
    continue;
  }
  micSurvives = true;
  attributed += 1;
  out.push(`[${time}] ${recorder ?? "Microphone"}: ${text}`);
}

if (micSurvives && !recorder) {
  console.error(
    'Surviving Microphone lines need attribution: pass --recorder "Name".',
  );
  process.exit(64);
}

writeFileSync(transcriptPath, out.join("\n"));

console.log(
  JSON.stringify(
    {
      transcript: transcriptPath,
      regime,
      recorder: recorder ?? null,
      microphoneKept: attributed,
      microphoneDropped: dropped,
      forcedDrop: [...dropTimes],
      forcedKeep: [...keepTimes],
    },
    null,
    2,
  ),
);
