// Honcho identity for IRC: keep Honcho's sender map (~/.honcho/openclaw-peers.json by default)
// pointing each hostmask at a stable per-nick profile, so a person keeps one profile when their
// host changes. Owner nicks are only mapped from the owners' own masks.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const low = (s) => String(s ?? "").toLowerCase();
// Keeps ~/.honcho/openclaw-peers.json mapping each sender mask to a stable per-nick peer id,
// so a person keeps one Honcho profile when their host changes. Owner nicks are only mapped
// from the owners' own masks; anyone else using an owner's nick is left to Honcho's default
// (a separate per-mask peer).
export const peerIdFor = (nick) => "irc-" + low(nick).replace(/[^a-z0-9_-]/g, "_").slice(0, 90);

export class PeerSync {
  constructor({ file, ownerMasks = [] }) {
    this.file = file;
    this.owners = new Map(ownerMasks.map((m) => [low(m), String(m).split("!")[0]]));
    this.ownerNicks = new Set([...this.owners.values()].map(low));
    this.done = new Set();
  }
  // whose mask this is: an owner's mask is the owner's, whatever nick is on it
  #nickOf(mask) { return this.owners.get(low(mask)) ?? String(mask).split("!")[0]; }
  // A peer id only keeps letters, digits, _ and -, so "sam[" and "sam|" would share one. The id someone
  // already has stays theirs; a new nick whose plain id is another nick's gets one of its own.
  idFor(nick, peers) {
    const plain = peerIdFor(nick);
    let taken = false, theirs = null;
    for (const [k, v] of Object.entries(peers)) {
      const same = low(this.#nickOf(k)) === low(nick);
      if (same && v?.startsWith?.("irc-")) theirs ??= v;
      else if (!same && v === plain) taken = true;
    }
    return theirs ?? (taken ? `${plain.slice(0, 80)}-${createHash("sha256").update(low(nick)).digest("hex").slice(0, 8)}` : plain);
  }
  desired(senderId, peers = this.read().peers) {
    const mask = String(senderId ?? "");
    const nick = this.#nickOf(mask);
    if (!nick || !mask.includes("!")) return null;
    if (this.owners.has(low(mask))) return this.idFor(nick, peers);
    if (this.ownerNicks.has(low(nick))) return null;
    return this.idFor(nick, peers);
  }
  read() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return { version: 1, defaultUnknownPolicy: j.defaultUnknownPolicy ?? "per-sender", peers: j.peers ?? {} };
    } catch {
      return { version: 1, defaultUnknownPolicy: "per-sender", peers: {} };
    }
  }
  // Returns true when the file changed.
  ensure(senderIds) {
    const todo = [];
    for (const s of senderIds) {
      if (this.done.has(s)) continue;
      this.done.add(s);
      todo.push(s);
    }
    if (!todo.length) return false;
    const f = this.read();
    let changed = false;
    for (const s of todo) {
      if (f.peers[s] !== undefined) continue;
      const id = this.desired(s, f.peers);
      if (id) { f.peers[s] = id; changed = true; }
    }
    if (!changed) return false;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(f, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    return true;
  }
  // Every Honcho peer id a nick is stored under: its per-nick id plus whatever its masks map to.
  peerIdsOf(nick) {
    const { peers } = this.read();
    const ids = new Set([this.idFor(nick, peers)]); // never one that's another nick's
    for (const [k, v] of Object.entries(peers)) if (low(k.split("!")[0]) === low(nick) && v) ids.add(v);
    return [...ids];
  }
  // Privacy: remove every mask for a nick from the peers file (the facts Honcho learned are
  // deleted separately, through HonchoMemory).
  forgetNick(nick) {
    const f = this.read();
    let n = 0;
    for (const k of Object.keys(f.peers)) if (low(k.split("!")[0]) === low(nick)) { delete f.peers[k]; n++; }
    for (const s of this.done) if (low(String(s).split("!")[0]) === low(nick)) this.done.delete(s); // so they can be mapped afresh
    if (!n) return "";
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(f, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    return `${n} Honcho identity mapping${n === 1 ? "" : "s"}`;
  }
}
