"use strict";
// W1-T19334: a short rmd command keeps what it compiled.
//
// tsx writes each compiled file to its cache in the background and does not wait. A command that ends in
// `process.exit` right after its answer leaves those files empty, so the next one compiled some 950 files again.
// This preload, which bin/rmd loads ahead of tsx, finishes each of tsx's cache writes before the compile returns.
//
// The text goes to a name of its own and is then renamed, so a killed command leaves no half-written entry. That name
// still ends in one dash-free part, which is the shape tsx's own clean-up removes after seven days.
// Every other write is passed on as it came, and a failed write is reported to tsx, which goes on without the entry.
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { basename, dirname } = require("node:path");

/** tsx's cache folder: `tsx-<uid>` directly under the temp folder. */
const isCacheEntry = (path) => typeof path === "string" && /^tsx-\d+$/.test(basename(dirname(path)))
  && dirname(dirname(path)) === tmpdir();

const writeLater = fs.promises.writeFile;
fs.promises.writeFile = function writeFile(path, data, ...rest) {
  if (rest.length > 0 || typeof data !== "string" || !isCacheEntry(path)) return writeLater.call(this, path, data, ...rest);
  const part = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(part, data);
    fs.renameSync(part, path);
    return Promise.resolve();
  } catch (error) {
    fs.rmSync(part, { force: true });
    return Promise.reject(error);
  }
};

// Programs this command starts inherit its options. They start as they did before, without this file.
const own = process.execArgv.indexOf(__filename);
if (own > 0) process.execArgv.splice(own - 1, 2);
