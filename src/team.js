// Teammates: people the owner invites to see Handoff ("viewer") or to see it and approve tools and
// answer Claude's questions ("approver"). Nobody but the owner can start or steer Claude, change
// settings, or reach the laptop's files (unless the owner turns on "teammates can see files").
//
// An invite is a one-time link (7 days); the teammate picks their own password with it and signs in
// with their name and that password. Removing someone, or changing their role, applies to their open
// sign-ins straight away. Kept in data/team.json (passwords as scrypt hashes, invite tokens hashed).
// Each request a teammate makes runs with who.run({ id, name, role }), so the audit log says who.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { hashPassword, verifyPassword } from './auth.js';
import { httpErr } from './runner.js';

export const who = new AsyncLocalStorage();
export const ROLES = ['viewer', 'approver'];
const INVITE_MS = 7 * 86400e3, MAX_PEOPLE = 20;
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const cleanName = n => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 40);

// What a teammate may do. GET routes that only read chats; approvers also decide approvals and
// answer questions. Everything else (and anything new) is the owner's.
const READ = [
  /^\/api\/me$/, /^\/api\/projects$/, /^\/api\/projects\/[^/]+\/sessions$/, /^\/api\/live$/, /^\/api\/events$/, /^\/api\/options$/, /^\/api\/meta$/, /^\/api\/search$/,
  /^\/api\/sessions\/[0-9a-f-]{36}(\/(transcript|activity|agents|agents\/[A-Za-z0-9_-]{1,64}|stream|find|search|around|since|export|queue))?$/
];
const FILES = [/^\/api\/sessions\/[0-9a-f-]{36}\/(files|file|raw|download|changes|diff)$/];
const APPROVE = [/^\/api\/permissions\/[A-Za-z0-9_-]{6,40}$/, /^\/api\/sessions\/[0-9a-f-]{36}\/answer$/];
const ANYONE = [/^\/api\/logout$/];

export class Team {
  constructor({ dataDir, now = Date.now }) {
    this.now = now;
    this.file = path.join(dataDir, 'team.json');
    this.data = { people: [], files: false };
    this.dummy = hashPassword(crypto.randomBytes(16).toString('hex')); // so a wrong name takes as long as a wrong password
    try { const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.data = { people: Array.isArray(d.people) ? d.people : [], files: !!d.files }; } catch { /* nobody yet */ }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
  }

  pub(p) {
    return { id: p.id, name: p.name, role: p.role, created: p.created, joined: !!p.passwordHash, lastSeen: p.lastSeen || null, invitePending: !p.passwordHash && p.inviteExpires > this.now(), inviteExpires: p.inviteExpires || null };
  }
  view() { return { people: this.data.people.map(p => this.pub(p)), files: this.data.files }; }
  get(id) { return this.data.people.find(p => p.id === id) || null; }

  setFiles(on) { this.data.files = !!on; this.save(); return this.view(); }

  // a new person (or a fresh link for one who hasn't joined, or who forgot their password)
  // -> { person, token } (the token goes in the link, shown once)
  invite({ id, name, role }) {
    let p = id ? this.get(id) : null;
    if (id && !p) throw httpErr(404, 'no such person');
    if (!p) {
      name = cleanName(name);
      if (!name) throw httpErr(400, 'their name');
      if (!ROLES.includes(role)) throw httpErr(400, 'role must be viewer or approver');
      if (this.data.people.length >= MAX_PEOPLE) throw httpErr(400, `at most ${MAX_PEOPLE} people`);
      if (this.data.people.some(x => x.name.toLowerCase() === name.toLowerCase())) throw httpErr(409, 'someone already has that name');
      p = { id: crypto.randomBytes(6).toString('hex'), name, role, created: new Date(this.now()).toISOString() };
      this.data.people.push(p);
    }
    const token = crypto.randomBytes(24).toString('base64url');
    p.inviteHash = sha(token);
    p.inviteExpires = this.now() + INVITE_MS;
    p.passwordHash = undefined; // a fresh link means a fresh password
    p.version = (p.version || 0) + 1; // ends their open sign-ins
    this.save();
    return { person: this.pub(p), token };
  }

  byInvite(token) {
    const h = sha(token || '');
    const p = this.data.people.find(x => x.inviteHash && crypto.timingSafeEqual(Buffer.from(x.inviteHash), Buffer.from(h)));
    return p && p.inviteExpires > this.now() ? p : null;
  }

  join(token, password) {
    const p = this.byInvite(token);
    if (!p) throw httpErr(410, 'This invite link has expired or was already used. Ask for a new one.');
    if (String(password || '').length < 10) throw httpErr(400, 'Pick a password of at least 10 characters.');
    p.passwordHash = hashPassword(String(password));
    p.inviteHash = undefined; p.inviteExpires = undefined;
    p.version = (p.version || 0) + 1;
    this.save();
    return p;
  }

  // name + password -> the person, or null (always does the slow check)
  login(name, password) {
    const p = this.data.people.find(x => x.name.toLowerCase() === cleanName(name).toLowerCase() && x.passwordHash);
    const ok = verifyPassword(String(password || ''), p?.passwordHash || this.dummy);
    return ok && p ? p : null;
  }

  setRole(id, role) {
    const p = this.get(id);
    if (!p) throw httpErr(404, 'no such person');
    if (!ROLES.includes(role)) throw httpErr(400, 'role must be viewer or approver');
    p.role = role;
    this.save();
    return this.pub(p);
  }

  remove(id) {
    if (!this.get(id)) throw httpErr(404, 'no such person');
    this.data.people = this.data.people.filter(p => p.id !== id);
    this.save();
    return { ok: true };
  }

  // A sign-in's user ({ id, version }) -> the person as they are now, or null (removed, or re-invited)
  current(user) {
    const p = user && this.get(user.id);
    if (!p || !p.passwordHash || (p.version || 0) !== user.version) return null;
    if (this.now() - (p.lastSeenAt || 0) > 60e3) { p.lastSeenAt = this.now(); p.lastSeen = new Date(p.lastSeenAt).toISOString(); this.save(); }
    return p;
  }

  allows(p, method, pathname) {
    const any = list => list.some(re => re.test(pathname));
    if (method === 'POST' && any(ANYONE)) return true;
    if (method === 'GET' || method === 'HEAD') return any(READ) || (this.data.files && any(FILES));
    if (method === 'POST' && p.role === 'approver') return any(APPROVE);
    return false;
  }
}
