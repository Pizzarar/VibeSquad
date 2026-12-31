// Silent node --test reporter for the per-file watchdog (scripts/test-watchdog.mjs) and final run summary.
// Its destination file gets one JSON line {t, file} per live event that belongs to a test file. No start/end bookkeeping:
// the file-level event shape differs across node versions and path forms, so the watchdog decides "still running" by
// looking for the file's live process instead. (Node withholds test:start/pass/fail until a test ends; enqueue/dequeue are live.)
import { writeFile } from "node:fs/promises";
import { collectTestSummary } from "./test-summary-reporter.mjs";

const summaryFile = new URL(import.meta.url).searchParams.get("summary");

export default async function* progressReporter(source) {
  const summary = collectTestSummary();
  for await (const event of source) {
    summary.record(event);
    if (event.data?.file) yield `${JSON.stringify({ t: Date.now(), file: event.data.file })}\n`;
  }
  if (summaryFile) await writeFile(summaryFile, summary.serialize(), { flush: true });
}
