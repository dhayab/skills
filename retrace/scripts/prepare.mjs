#!/usr/bin/env node
// Resolve a Trace meeting, join speaker names, diagnose the Microphone channel,
// and emit a name-resolved transcript file for the caller to clean and summarize.
//
// Usage: prepare.mjs <selector>
//   selector = "last" | name/date substring
//
// stdout: compact JSON diagnosis (small). The name-resolved transcript is written
// to <meeting>/retrace-transcript.md (with [echo]/[solo] mic tags intact). That file is
// the caller's working draft: it reads it off disk, then edits it in place to drop
// echoes, attribute the mic, and strip the tags into a final, usable transcript.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const selector = process.argv[2];
if (!selector) {
  console.error(
    "Usage: prepare.mjs <selector>  (last | name/date substring)",
  );
  process.exit(64);
}

let meetings;
try {
  meetings = JSON.parse(
    execFileSync("tracecli", ["list", "--json"], { encoding: "utf8" }),
  );
} catch (err) {
  if (err.code === "ENOENT") {
    console.error(
      "tracecli not found. Install it with:\n  brew install trace-app-mac/tap/tracecli",
    );
    process.exit(69);
  }
  console.error(`Failed to run "tracecli list --json": ${err.message}`);
  process.exit(70);
}
if (!Array.isArray(meetings) || meetings.length === 0) {
  console.error("No meetings found.");
  process.exit(1);
}

function pick() {
  if (selector.toLowerCase() === "last") {
    return meetings[0];
  }
  const query = selector.toLowerCase();
  return meetings.filter((meeting) => {
    return (
      (meeting.name || "").toLowerCase().includes(query) ||
      (meeting.folder || "").toLowerCase().includes(query) ||
      (meeting.startedAt || "").toLowerCase().includes(query)
    );
  });
}

let chosen = pick();
if (Array.isArray(chosen)) {
  if (chosen.length === 0) {
    console.error(`No meeting matched "${selector}".`);
    process.exit(1);
  }
  if (chosen.length > 1) {
    console.error(
      `Ambiguous selector "${selector}" matched ${chosen.length} meetings:`,
    );
    chosen.forEach((meeting, idx) => {
      console.error(
        `  ${idx + 1}. ${meeting.startedAt}  ${meeting.name}  (${meeting.folder})`,
      );
    });
    process.exit(2);
  }
  chosen = chosen[0];
}
if (!chosen.hasTranscript) {
  console.error(
    `Meeting "${chosen.name}" (${chosen.startedAt}) has no transcript yet.`,
  );
  process.exit(3);
}

const dir = chosen.path;
const transcript = JSON.parse(
  readFileSync(join(dir, "transcript.json"), "utf8"),
);

const nameByLabel = {};
let speakersFileFound = false;
try {
  const speakers = JSON.parse(readFileSync(join(dir, "speakers.json"), "utf8"));
  for (const speaker of speakers.speakers || []) {
    for (const label of speaker.labels || []) {
      nameByLabel[label] = speaker.name;
    }
  }
  speakersFileFound = true;
} catch {
  // No speakers.json — fall back to raw diarized labels.
}

const segments = (transcript.segments || []).map((seg) => {
  return {
    start: seg.start,
    end: seg.end,
    speaker: seg.speaker,
    name: nameByLabel[seg.speaker] || seg.speaker,
    text: (seg.text || "").trim(),
  };
});

const micSegments = segments.filter((seg) => {
  return seg.speaker === "Microphone";
});
const otherSegments = segments.filter((seg) => {
  return seg.speaker !== "Microphone";
});

function formatTime(seconds) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}
function normalize(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
function bigrams(text) {
  const words = normalize(text).split(" ").filter(Boolean);
  const grams = [];
  for (let i = 0; i < words.length - 1; i += 1) {
    grams.push(`${words[i]} ${words[i + 1]}`);
  }
  return grams;
}
// Echo re-capture lags the original by a beat and is split across diarized
// segments, so a strict same-window overlap misses it. Match each mic line
// against a padded window of nearby named-speaker audio instead.
const WINDOW_PAD_SECONDS = 3;
function nearbyContext(micSeg) {
  return otherSegments
    .filter((other) => {
      return (
        other.start < micSeg.end + WINDOW_PAD_SECONDS &&
        micSeg.start - WINDOW_PAD_SECONDS < other.end
      );
    })
    .map((other) => {
      return other.text;
    })
    .join(" ");
}
// Fraction of the mic line echoed by nearby named audio, scored on bigrams
// (word order) not single words — so shared vocabulary alone doesn't read as an
// echo, and an echo split across two named segments still matches.
function echoScore(micText, contextText) {
  const mic = normalize(micText);
  const context = normalize(contextText);
  if (!mic || !context) {
    return 0;
  }
  if (context.includes(mic)) {
    return 1;
  }
  const micGrams = bigrams(micText);
  if (micGrams.length === 0) {
    return new Set(context.split(" ")).has(mic) ? 1 : 0;
  }
  const contextGrams = new Set(bigrams(contextText));
  const hits = micGrams.filter((gram) => {
    return contextGrams.has(gram);
  }).length;
  return hits / micGrams.length;
}

const ECHO_THRESHOLD = 0.6;
const echoSamples = [];
const soloSamples = [];
for (const micSeg of micSegments) {
  micSeg.isEcho =
    echoScore(micSeg.text, nearbyContext(micSeg)) >= ECHO_THRESHOLD;
  const bucket = micSeg.isEcho ? echoSamples : soloSamples;
  if (bucket.length < 6) {
    bucket.push({
      at: formatTime(micSeg.start),
      text: micSeg.text.slice(0, 80),
    });
  }
}
const duplicateCount = micSegments.filter((seg) => {
  return seg.isEcho;
}).length;
const soloCount = micSegments.length - duplicateCount;
const duplicateRatio = micSegments.length
  ? duplicateCount / micSegments.length
  : 0;

// Low-trust hint: it has been wrong even outside the uncertain band, so the
// caller must confirm the recording setup with the user when uncertain.
let regime = "none";
if (micSegments.length > 0) {
  // Echo scoring is precision-oriented (reworded re-captures don't count), so a
  // contaminated meeting often lands mid-range. Keep the confident "headphones"
  // claim — the one that misled before — gated behind a near-zero echo rate.
  if (duplicateRatio >= 0.4) {
    regime = "speakers";
  } else if (duplicateRatio < 0.15) {
    regime = "headphones";
  } else {
    regime = "uncertain";
  }
}
const REGIME_MEANING = {
  none: "no Microphone channel present",
  speakers:
    "likely mic re-captured system audio (echo): drop [echo] lines, KEEP [solo] lines as the recorder's own contributions",
  headphones:
    "likely mic isolated: every Microphone line is the recorder's own voice — promote to a first-class speaker",
  uncertain:
    "ambiguous — ask the user whether it was recorded on speakers or headphones before attributing; do not trust this hint",
};
const regimeMeaning = REGIME_MEANING[regime];
const lines = [`# ${chosen.name}`, `Started: ${chosen.startedAt}`, ""];
for (const seg of segments) {
  const label =
    seg.speaker === "Microphone"
      ? `Microphone[${seg.isEcho ? "echo" : "solo"}]`
      : seg.name;
  lines.push(`[${formatTime(seg.start)}] ${label}: ${seg.text}`);
}
const outPath = join(dir, "retrace-transcript.md");
writeFileSync(outPath, lines.join("\n"));

console.log(
  JSON.stringify(
    {
      meeting: {
        name: chosen.name,
        startedAt: chosen.startedAt,
        folder: chosen.folder,
        durationSeconds: chosen.durationSeconds,
      },
      aiTranscript: outPath,
      speakersFileFound,
      speakerMap: nameByLabel,
      keyMoments: transcript.keyMoments || [],
      microphone: {
        segments: micSegments.length,
        regime,
        regimeMeaning,
        duplicateRatio: Number(duplicateRatio.toFixed(2)),
        likelyEcho: { count: duplicateCount, samples: echoSamples },
        likelySolo: { count: soloCount, samples: soloSamples },
      },
    },
    null,
    2,
  ),
);
