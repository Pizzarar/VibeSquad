// VS-side Storybook state is confined to the managed directory under the resolved home.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const sameFile = (a, b) => a?.dev === b.dev && a?.ino === b.ino;

function inspectStatePath(home, filePath, createParents = false) {
  const relative = path.relative(path.resolve(home, "storybook"), path.resolve(filePath));
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("File escapes the Storybook state directory");
  }

  if (createParents) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const realHome = fs.realpathSync.native(home);
  const parts = relative.split(path.sep);
  const name = parts.pop();
  let dir = realHome;
  let parent;
  for (const part of ["storybook", ...parts]) {
    dir = path.join(dir, part);
    if (createParents) {
      try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (err) {
        if (err?.code !== "EEXIST") throw err;
      }
    }
    parent = fs.lstatSync(dir);
    if (!parent.isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) {
      throw new Error(`Storybook state parent is a symlink or not a directory: ${dir}`);
    }
  }

  const full = path.join(dir, name);
  const file = fs.lstatSync(full, { throwIfNoEntry: false });
  if (file && !file.isFile()) {
    throw new Error(`Storybook state file is a symlink or not a regular file: ${full}`);
  }
  return { full, parent, file, realHome };
}

function assertSameParent(expected, current) {
  if (expected.full !== current.full || !sameFile(current.parent, expected.parent)) {
    throw new Error("Storybook state parent changed during access");
  }
}

export function readStorybookStateFile(home, filePath) {
  const target = inspectStatePath(home, filePath);
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  const fd = fs.openSync(target.full, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const current = inspectStatePath(home, filePath);
    assertSameParent(target, current);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || !current.file || !sameFile(current.file, opened)) {
      throw new Error("Storybook state file changed during open");
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function writeStorybookStateFile(home, filePath, contents) {
  const target = inspectStatePath(home, filePath, true);
  const tmp = `${target.full}.${randomBytes(12).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  let tempFile;
  try {
    try {
      tempFile = fs.fstatSync(fd);
      assertSameParent(target, inspectStatePath(home, filePath));
      fs.writeFileSync(fd, contents, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    assertSameParent(target, inspectStatePath(home, filePath));
    const pending = inspectStatePath(target.realHome, tmp);
    if (!sameFile(pending.parent, target.parent) || !sameFile(pending.file, tempFile)) {
      throw new Error("Storybook temporary state file changed during write");
    }
    fs.renameSync(tmp, target.full);
  } catch (err) {
    // Clean up only our own file in the original directory, even if the home alias changed.
    try {
      const pending = inspectStatePath(target.realHome, tmp);
      if (tempFile && sameFile(pending.parent, target.parent) && sameFile(pending.file, tempFile)) {
        fs.unlinkSync(tmp);
      }
    } catch { /* best effort, preserving the original error */ }
    throw err;
  }
}
