---
name: retrace
description: Summarize a recorded Trace meeting transcript with named speakers and named action-item owners. Use when the user invokes /retrace or asks to summarize, recap, or extract action items from a Trace meeting/recording/transcript. Accepts an optional selector ("last", a meeting name, or a date/time substring); prompts interactively if none is given.
---

# Retrace

Summarize a meeting recorded by the `tracecli` Trace app, with **real speaker names** and **named action-item owners**. The hard-won lessons (read the speaker sidecar, read files off disk, classify the mic channel) are baked into the resolver script — do not re-derive them.

## Workflow

1. **Check `tracecli` is installed** — `command -v tracecli`. If it's missing, tell the user to install it and stop:

   ```sh
   brew install trace-app-mac/tap/tracecli
   ```

2. **Resolve the selector** (the skill argument):
   - `last` or a name/date substring → pass straight to the script.
   - **No argument** → run `tracecli list --json`, show the user the recent meetings, and ask which one with `AskUserQuestion`. Use the chosen `folder` or `name` as the selector.

3. **Prepare the draft** (does meeting resolution, name-join, and mic diagnosis, then writes the working draft). The script ships with this skill at `scripts/prepare.mjs`, relative to this skill's base directory — resolve it against that directory, do not assume an install location:

   ```sh
   node "<skill-dir>/scripts/prepare.mjs" "<selector>"
   ```

   - Exit 2 = ambiguous: show the listed matches, ask the user to pick one, re-run.
   - Exit 3 = not transcribed yet: tell the user (offer `tracecli summarise` / wait).
   - Exit 69 = `tracecli` not installed: surface the install command from step 1.
   - On success it prints a JSON diagnosis and writes a name-resolved working draft to `<meeting>/retrace-transcript.md` (mic lines still carry `[echo]`/`[solo]` tags).

4. **Read the working draft directly off disk** — `Read` the `aiTranscript` path from the JSON. Do **not** pipe it back through the CLI.

5. **Settle the Microphone channel — these decisions become `clean.mjs` flags in step 6.** The script tags each mic line in the draft as `Microphone[echo]` or `Microphone[solo]`, and the JSON `microphone` block splits them into `likelyEcho`/`likelySolo` with counts. `regime` is a **low-trust hint** — it has been wrong even outside the borderline band, so never relay it as fact. Decide:
   - **Regime.** `uncertain` (or any time you're unsure): **ask the user how it was recorded — speakers or headphones — before attributing;** frame the question around that fact, not the script's guess. `speakers` means the mic re-captured system audio → `--regime speakers` (drops `[echo]`, keeps `[solo]` as the recorder's own). `headphones` means the mic was isolated → `--regime headphones` (every `Microphone` line is the recorder's own voice).
   - **Recorder name.** Required whenever any `Microphone` line will survive. Ask the user if attribution matters; never leave lines owned by "Microphone".
   - **Corrections.** Tagging is heuristic (echoes are reworded across the two transcription passes), so **spot-check the `[solo]` lines** in the draft (and skim the `[echo]` samples in the JSON). Note the `[m:ss]` timestamp of any mistake: a reworded echo sitting in `[solo]` → `--drop`; a real contribution mistagged `[echo]` → `--keep`.

6. **Clean the draft into the final transcript** by running `clean.mjs` (ships alongside `prepare.mjs`; resolve it against this skill's base directory). It does the deterministic rewrite — drops echoes, attributes surviving `Microphone` lines to the recorder, strips every `[echo]`/`[solo]` tag — and overwrites `retrace-transcript.md` in place as the final artifact. **Do not hand-edit the bulk of the file**; re-emitting authoritative content through the model is the slow path this step exists to avoid.

   ```sh
   node "<skill-dir>/scripts/clean.mjs" "<aiTranscript path>" --regime <speakers|headphones> --recorder "<name>" [--drop m:ss,...] [--keep m:ss,...]
   ```

   - `--recorder` is required whenever any `Microphone` line survives.
   - `--drop` / `--keep` carry your step-5 corrections; timestamps must match the `[m:ss]` in the draft exactly.
   - It prints a JSON summary (kept/dropped counts). To redo with different decisions, re-run `prepare.mjs` to regenerate the tagged draft, then `clean.mjs` again.

   After it runs, fix any obviously garbled attributions you caught while spot-checking with a few **targeted** `Edit`s. The result must read `[time] Name: text` on every line — no `Speaker N` / `Microphone` labels and no leftover tags — with timestamps and chronological order intact.

7. **Summarize** over the cleaned transcript and **write the summary to `<meeting>/retrace-summary.md`** (`Write`; same folder as `retrace-transcript.md`). Use `keyMoments` (and their notes) as anchors for what participants flagged as important. Produce:
   - **TL;DR** (2–3 sentences)
   - **Key topics & discussion** (attributed to names)
   - **Decisions made**
   - **Action items** — a table with a **named owner** per row (no anonymous "Speaker N" / "Microphone"); cite source wording where ownership is non-obvious
   - **Housekeeping / next steps**

   Then surface the summary to the user and tell them both files were written (`retrace-transcript.md`, `retrace-summary.md`).

## Notes

- `speakers.json` maps diarized labels → names; one name may own multiple labels (e.g. `Speaker 5` & `Speaker 6`). The script handles this. If `speakersFileFound` is false, names are unavailable — say so and fall back to labels.
- Honor the user's requested output shape (e.g. just action items, Slack-ready). Default to the full structure above.
- Flag low-confidence spots: garbled segments, foreign-language passages, and any name the user disputes.
