// Collects {tests, pass, fail, failingFiles, droppedFiles, lateErrorFiles} for the silent npm test reporter and can also
// run as a standalone node --test reporter. Counts come from the summary lines ("tests N" / "pass N" / "fail N").
//
// idea-3462 drop guard: a test file can stop partway (process.exit(0) mid-file, an import that dies after tests were queued, an
// error after the test ended) and the run still reads nearly green with a smaller count (boring-mode: 48 of 145). node:test emits
// test:enqueue for every test as the file registers it, then exactly one test:pass or test:fail when it ends. A test that was
// enqueued but never ended means the file did not run to completion. That is read from node's own event stream, so no static
// counting of test() calls. Two signals per file:
//   droppedFiles    {file, enqueued, ended}: more enqueues than pass/fail events (nested tests and suites count too).
//   lateErrorFiles  the "asynchronous activity after the test ended" diagnostic node attaches to a file.
const lateRe = /asynchronous activity after the test ended|Promise resolution is still pending but the event loop has already resolved/;

export function collectTestSummary() {
  const out = { tests: null, pass: null, fail: null, failingFiles: [], droppedFiles: [], lateErrorFiles: [] };
  const failing = new Set();
  const late = new Set();
  const perFile = new Map(); // file -> { enq, end }
  const slot = (f) => { let s = perFile.get(f); if (!s) perFile.set(f, (s = { enq: 0, end: 0 })); return s; };
  // The file-level pseudo test (name == file basename, nesting 0) gets no pass event when it passes on some node versions; skip it.
  const isFileLevel = (d) => d.nesting === 0 && typeof d.file === "string" && (d.file.endsWith(`/${d.name}`) || d.file.endsWith(`\\${d.name}`) || d.file === d.name);
  function record({ type, data }) {
    if (type === "test:diagnostic" && !data.file) {
      const m = /^(tests|pass|fail) (\d+)$/.exec(String(data.message));
      if (m) out[m[1]] = Number(m[2]);
    } else if (type === "test:diagnostic" && data.file && lateRe.test(String(data.message))) {
      late.add(data.file);
    } else if (type === "test:summary" && !data.file && out.tests === null) {
      out.tests = data.counts?.tests ?? null;
      out.pass = data.counts?.passed ?? null;
      out.fail = data.counts?.failed ?? null;
    } else if (type === "test:enqueue" && data.file && !isFileLevel(data)) {
      slot(data.file).enq++;
    } else if ((type === "test:pass" || type === "test:fail") && data.file && !isFileLevel(data)) {
      slot(data.file).end++;
    }
    // A todo test is expected to fail; node counts it as passing, so it must not name its file as failing (idea-3469).
    const isTodo = data.todo != null && data.todo !== false; // "" and t.todo("") still mark a todo test
    if (type === "test:fail" && data.file && !isTodo) failing.add(data.file);
  }
  function serialize() {
    out.failingFiles = [...failing];
    out.lateErrorFiles = [...late];
    out.droppedFiles = [...perFile].filter(([, s]) => s.enq > s.end).map(([file, s]) => ({ file, enqueued: s.enq, ended: s.end }));
    return JSON.stringify(out);
  }
  return { record, serialize };
}

export default async function* summaryReporter(source) {
  const summary = collectTestSummary();
  for await (const event of source) summary.record(event);
  yield summary.serialize();
}
