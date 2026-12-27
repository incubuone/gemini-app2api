// Durable append-only request metadata log (JSONL) under the state directory.
// Entries are the same sanitized metadata already shown in the admin overview:
// never prompts, replies, credentials, or raw provider payloads.
import fs from "node:fs";
import path from "node:path";

export const REQUEST_LOG_FILE = "request-log.ndjson";
export const REQUEST_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const REQUEST_LOG_BACKUP_GENERATIONS = 2;
export const REQUEST_LOG_SEED_LIMIT = 200;

function isValidEntry(entry) {
  return (
    entry !== null &&
    typeof entry === "object" &&
    !Array.isArray(entry) &&
    typeof entry.id === "string" &&
    entry.id.length > 0 &&
    entry.id.length <= 128 &&
    Number.isFinite(entry.at) &&
    Number.isInteger(entry.status) &&
    entry.status >= 100 &&
    entry.status <= 599
  );
}

export class RequestLogStore {
  constructor({
    directory,
    file,
    maxBytes = REQUEST_LOG_MAX_BYTES,
    backupGenerations = REQUEST_LOG_BACKUP_GENERATIONS,
  } = {}) {
    this.file = file ?? (directory ? path.join(directory, REQUEST_LOG_FILE) : null);
    this.maxBytes =
      Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : REQUEST_LOG_MAX_BYTES;
    this.backupGenerations =
      Number.isSafeInteger(backupGenerations) && backupGenerations >= 0
        ? backupGenerations
        : REQUEST_LOG_BACKUP_GENERATIONS;
    this.fd = null;
    this.bytes = 0;
    this.closed = false;
    this._warned = false;
  }

  _open() {
    if (this.fd !== null) return;
    const stat = fs.lstatSync(this.file, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw Object.assign(new Error("request log is a symlink"), { code: "REQUEST_LOG_UNSAFE" });
    this.fd = fs.openSync(this.file, "a+", 0o600);
    this.bytes = fs.fstatSync(this.fd).size;
    if (this.bytes > 0) {
      // A crash can leave a torn final line without its newline; terminate it
      // so the next append does not glue onto the partial JSON.
      const lastByte = Buffer.alloc(1);
      fs.readSync(this.fd, lastByte, 0, 1, this.bytes - 1);
      if (lastByte[0] !== 0x0a) {
        fs.writeSync(this.fd, "\n");
        this.bytes += 1;
      }
    }
  }

  _closeFd() {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {}
      this.fd = null;
    }
  }

  _rotate() {
    this._closeFd();
    const rename = (from, to) => {
      try {
        fs.renameSync(from, to);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    };
    for (let generation = this.backupGenerations; generation >= 1; generation--) {
      const from = generation === 1 ? this.file : `${this.file}.${generation - 1}`;
      rename(from, `${this.file}.${generation}`);
    }
    if (this.backupGenerations === 0) {
      try {
        fs.unlinkSync(this.file);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    this.bytes = 0;
  }

  // Returns false (never throws) so logging can never fail a model request.
  append(entry) {
    if (!this.file || this.closed) return false;
    try {
      const line = Buffer.from(JSON.stringify(entry) + "\n", "utf8");
      if (this.bytes > 0 && this.bytes + line.length > this.maxBytes) this._rotate();
      this._open();
      if (this.bytes > 0 && this.bytes + line.length > this.maxBytes) this._rotateAfterOpen();
      let offset = 0;
      while (offset < line.length) {
        offset += fs.writeSync(this.fd, line, offset, line.length - offset);
      }
      // No fsync: it blocks the event loop on every request. This is history, not state;
      // a power cut may lose the last lines and loadRecent skips a torn one.
      this.bytes += line.length;
      return true;
    } catch (error) {
      this._closeFd();
      if (!this._warned) {
        this._warned = true;
        console.error(`request-log append failed: ${error?.code || "error"}`);
      }
      return false;
    }
  }

  _rotateAfterOpen() {
    // bytes was just learned from fstat; rotate the oversized file and reopen.
    this._rotate();
    this._open();
  }

  loadRecent(limit = REQUEST_LOG_SEED_LIMIT) {
    if (!this.file || !(limit > 0)) return [];
    try {
      const byId = new Map();
      let sequence = 0;
      const files = [];
      for (let generation = this.backupGenerations; generation >= 1; generation--) {
        files.push(`${this.file}.${generation}`);
      }
      files.push(this.file);
      for (const file of files) {
        let text;
        try {
          const stat = fs.lstatSync(file, { throwIfNoEntry: false });
          if (!stat?.isFile() || stat.isSymbolicLink()) continue;
          text = fs.readFileSync(file, "utf8");
        } catch {
          continue;
        }
        for (const rawLine of text.split("\n")) {
          if (!rawLine.trim()) continue;
          let entry;
          try {
            entry = JSON.parse(rawLine);
          } catch {
            continue; // torn final line after a crash
          }
          if (!isValidEntry(entry)) continue;
          byId.set(entry.id, { entry, sequence: sequence++ });
        }
      }
      return [...byId.values()]
        .sort((a, b) => b.entry.at - a.entry.at || b.sequence - a.sequence)
        .slice(0, limit)
        .map(({ entry }) => entry);
    } catch {
      return [];
    }
  }

  close() {
    this.closed = true;
    this._closeFd();
  }
}
