// idea-3462: turns the summary reporter's droppedFiles / lateErrorFiles into failing files plus loud stderr lines.
// Pure so test/run-tests-drop-guard.test.mjs can call it. `rel` maps an absolute test path to the printed form.
export function dropGuardFindings(summary, rel = (f) => f) {
  const messages = [];
  const files = new Set();
  const dropped = [];
  for (const d of summary?.droppedFiles ?? []) {
    const f = rel(d.file);
    files.add(f);
    dropped.push({ file: f, enqueued: d.enqueued, ended: d.ended });
    messages.push(`npm test: DROPPED TESTS in ${f}: ${d.enqueued} queued but only ${d.ended} finished (${d.enqueued - d.ended} never reported). The file stopped partway (process.exit, a late import error, a crash); the counts above undercount it. Failing the run.`);
  }
  for (const raw of summary?.lateErrorFiles ?? []) {
    const f = rel(raw);
    files.add(f);
    messages.push(`npm test: LATE ASYNC ERROR in ${f}: asynchronous activity after the test ended (a timer, promise or import failed once the tests were done). Failing the run.`);
  }
  return { files: [...files], dropped, messages };
}
