// Local data store. Everything lives on this device (IndexedDB) and works with no signal.
// sync.js copies changed records to and from the ward's encrypted Google store.
// The "routes" below keep the same shape as a web server so the screens in app.js stay simple.
'use strict';

const Store = (() => {
  const R = new Map(); // id -> { id, type, data, ts, by, dirty }
  let dbp = null;

  // ---------- IndexedDB ----------
  function idb() {
    if (!dbp) dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open('ward-register', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('records', { keyPath: 'id' });
        req.result.createObjectStore('meta');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
      t.onerror = () => reject(t.error);
    });
  }
  const getMeta = (k) => tx('meta', 'readonly', (s) => s.get(k));
  const setMeta = (k, v) => tx('meta', 'readwrite', (s) => s.put(v, k));
  const delMeta = (k) => tx('meta', 'readwrite', (s) => s.delete(k));

  async function load() {
    const all = await tx('records', 'readonly', (s) => s.getAll());
    R.clear();
    for (const r of all) R.set(r.id, r);
  }
  async function persist(recs) {
    await tx('records', 'readwrite', (s) => recs.forEach((r) => s.put(r)));
  }
  async function wipe() {
    R.clear();
    await tx('records', 'readwrite', (s) => s.clear());
    await tx('meta', 'readwrite', (s) => s.clear());
  }

  // ---------- Records ----------
  let currentUser = null;
  const listeners = new Set();
  const now = () => Date.now();
  const uuid = () => crypto.randomUUID ? crypto.randomUUID() : ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c) => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));

  function get(id) { const r = R.get(id); return r && r.data ? { id, ...r.data } : null; }
  function all(type) { const out = []; for (const r of R.values()) if (r.type === type && r.data) out.push({ id: r.id, ...r.data }); return out; }

  const pending = [];
  // Patient records keep a time per field (_ft), so two phones' changes are merged field by field: a phone saving an old
  // copy of the patient (old bed, not yet discharged…) no longer undoes newer changes made on another phone (Nidhi, 2026-11-19).
  const MERGED = new Set(['admission']);
  const same = (x, y) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);
  function fieldTimes(data, prevRec, t) {
    const prev = prevRec && prevRec.data, pft = (prev && prev._ft) || {}, ft = {};
    for (const k of Object.keys(data)) {
      if (k === '_ft') continue;
      ft[k] = !prev || !same(data[k], prev[k]) ? t : (pft[k] ?? prevRec.ts ?? t);
    }
    return ft;
  }
  function mergeFields(mine, rr) {
    const md = mine.data, rd = rr.data, mft = md._ft || {}, rft = rd._ft || {};
    const out = { ...rd }, ft = { ...rft };
    let keptMine = false;
    for (const k of new Set([...Object.keys(md), ...Object.keys(rd)])) {
      if (k === '_ft') continue;
      const mt = mft[k] ?? mine.ts, rt = rd._ft ? (rft[k] ?? rr.ts) : rr.ts;
      if (!same(md[k], rd[k]) && mt > rt) { out[k] = md[k]; ft[k] = mt; keptMine = true; } else ft[k] = Math.max(rt, mft[k] ?? 0);
    }
    out._ft = ft;
    return { data: out, keptMine };
  }
  function put(id, type, data) {
    const t = now();
    if (data && MERGED.has(type)) data = { ...data, _ft: fieldTimes(data, R.get(id), t) };
    const rec = { id, type, data, ts: t, by: currentUser ? currentUser.id : null, dirty: true };
    R.set(id, rec);
    pending.push(rec);
    return rec;
  }
  async function commit() {
    const recs = pending.splice(0);
    if (recs.length) { await persist(recs); listeners.forEach((f) => f('local')); }
  }
  // Records arriving from other devices. Newer timestamp wins; our own unsent newer edits are kept.
  async function applyRemote(recs) {
    const changed = [];
    for (const rr of recs) {
      const mine = R.get(rr.id);
      if (mine && mine.ts >= rr.ts) continue;
      if (mine && mine.data && rr.data && MERGED.has(rr.type)) {
        const m = mergeFields(mine, rr);
        // Something of ours was newer: keep it and send the merged record back, so every phone ends up the same.
        const rec = m.keptMine ? { ...rr, data: m.data, ts: Math.max(now(), rr.ts + 1), dirty: true } : { ...rr, data: m.data, dirty: false };
        R.set(rr.id, rec);
        changed.push(rec);
        continue;
      }
      const rec = { ...rr, dirty: false };
      R.set(rr.id, rec);
      changed.push(rec);
    }
    if (changed.length) { await persist(changed); listeners.forEach((f) => f('remote')); }
    return changed.length;
  }
  // Records moved to the archive: removed from this device only (no change is sent back).
  async function dropLocal(ids) {
    const gone = ids.filter((id) => R.has(id));
    if (!gone.length) return 0;
    gone.forEach((id) => R.delete(id));
    await tx('records', 'readwrite', (s) => gone.forEach((id) => s.delete(id)));
    listeners.forEach((f) => f('remote'));
    return gone.length;
  }
  const allIds = () => [...R.keys()];
  function dirtyRecords() { return [...R.values()].filter((r) => r.dirty); }
  async function markClean(ids, tsById) {
    const recs = [];
    for (const id of ids) {
      const r = R.get(id);
      if (r && r.ts === tsById[id]) { r.dirty = false; recs.push(r); }
    }
    await persist(recs);
  }

  // ---------- Helpers shared with the old server ----------
  class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
  function today() { const d = new Date(); return ymd(d); }
  function ymd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
  function shiftDate(date, days) { const d = new Date(date + 'T12:00:00'); d.setDate(d.getDate() + days); return ymd(d); }
  const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
  const str = (v, max = 2000) => (v == null ? '' : String(v).trim().slice(0, max));
  const stamp = () => { const d = new Date(); return `${ymd(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`; };

  async function hashPassword(password, saltHex) {
    const salt = saltHex || [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 150000 }, key, 256);
    return `${salt}:${[...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
  async function checkPassword(password, stored) {
    const [salt] = stored.split(':');
    return (await hashPassword(password, salt)) === stored;
  }

  function range(prefix, from, to, pad = 2) { const o = []; for (let i = from; i <= to; i++) o.push(prefix + String(i).padStart(pad, '0')); return o; }
  const ICU_BEDS = ['# 6C ICU', ...range('6C/', 1, 20)].join('\n');
  const DEFAULT_BEDS = ['# 6B Ward', ...range('6B/', 1, 17), '# 6B Post-Op Cubicle', ...range('6B/PO', 1, 12, 1), '# 6B Chemo Cubicle', ...range('6B/', 18, 23), '# 6A Ward', ...range('6A/', 9, 26), ICU_BEDS].join('\n');
  const DEFAULT_UNITS = ['SA 12', 'VJ 7', 'AD 7', 'DKY 7', 'PG 7', 'AV 4', 'SN 3', 'GD 3'].join('\n');
  const DEFAULT_EMERGENCY = '6B/01, 6B/02, 6B/03, 6B/04';
  // Round fields. Ward and ICU patients each have their own list; the Ward SR picks which ones each patient needs.
  const WARD_PARAMS = [
    ['w_fever', 'Fever', 'yesno'], ['w_flatus', 'Flatus / Stools', 'yesno'], ['w_urine', 'Urine', 'yesno'], ['w_vomiting', 'Vomiting', 'yesno'], ['w_pain', 'Pain', 'yesno'],
    ['w_uo', 'Urine output', 'number', 'ml'], ['w_uo_kg', 'Urine output', 'number', 'ml/kg/hr'], ['w_ag', 'Abdominal girth', 'number', 'cm'],
    ['w_ng', 'NG output', 'number', 'ml'], ['w_ng_colour', 'NG colour / content', 'text'],
  ];
  const ICU_PARAMS = [
    ['i_activity', 'Activity', 'choice', '', 'Good,Decreased,Poor'], ['i_crt', 'CRT', 'choice', '', '<3 s,>3 s'], ['i_periph', 'Peripheries', 'choice', '', 'Warm,Cold'],
    ['i_hr', 'HR', 'number', 'bpm'], ['i_pulses', 'Pulses', 'choice', '', 'Feeble,Good volume,Not palpable'], ['i_ag', 'AG', 'number', 'cm'], ['i_hc', 'HC', 'number', 'cm'],
    ['i_oral', 'Oral intake', 'choice', '', 'Good,Poor'], ['i_vomiting', 'Vomiting', 'yesno'], ['i_stools', 'Stools', 'yesno'], ['i_stoma', 'Stoma', 'choice', '', 'Functional,No'],
    ['i_input', 'Input', 'number', 'ml'], ['i_output', 'Total output', 'number', 'ml'], ['i_uo_kg', 'Urine output', 'number', 'ml/kg/hr'],
  ];
  function seedParams() {
    WARD_PARAMS.forEach(([key, label, type, unit = '', options = ''], i) => put('param:' + key, 'param', { key, label, type, unit, options, group: 'ward', sort: (i + 1) * 10, active: 1 }));
    ICU_PARAMS.forEach(([key, label, type, unit = '', options = ''], i) => put('param:' + key, 'param', { key, label, type, unit, options, group: 'icu', sort: 500 + (i + 1) * 10, active: 1 }));
  }

  // Called once by the admin who sets up the ward.
  function seedDefaults() {
    seedParams();
    put('setting:beds', 'setting', { value: DEFAULT_BEDS });
    put('setting:units', 'setting', { value: DEFAULT_UNITS });
    put('setting:emergency_beds', 'setting', { value: DEFAULT_EMERGENCY });
  }

  // Post-op cubicles are named PO1–PO12, not PO01. Renames beds in wards set up before that change.
  async function fixPostOpNames() {
    const fix = (b) => (b || '').replace(/\/PO0(\d)\b/g, '/PO$1');
    const beds = get('setting:beds');
    if (!beds || fix(beds.value) === beds.value) return;
    put('setting:beds', 'setting', { value: fix(beds.value) });
    for (const a of all('admission')) if (fix(a.bed) !== a.bed) put(a.id, 'admission', { ...strip(a), bed: fix(a.bed) });
    for (const m of all('move')) if (fix(m.from_bed) !== m.from_bed || fix(m.to_bed) !== m.to_bed) put(m.id, 'move', { ...strip(m), from_bed: fix(m.from_bed), to_bed: fix(m.to_bed) });
    await commit();
  }

  // Brings wards set up with an earlier version up to date: new round fields and the 6C ICU beds.
  async function upgrade() {
    if (!get('setting:beds')) return;
    await fixPostOpNames();
    if (!get('param:w_fever')) {
      for (const p of all('param')) if (!p.group && p.active) put(p.id, 'param', { ...strip(p), active: 0 });
      seedParams();
    }
    // Earlier roles: Ward SR is now SR, Night SR is now JR.
    for (const u of all('user')) {
      const role = { ward_sr: 'sr', night_sr: 'jr' }[u.role];
      if (role) put(u.id, 'user', { ...strip(u), role });
    }
    const beds = getSetting('beds');
    if (!/^6C\//m.test(beds)) put('setting:beds', 'setting', { value: beds.replace(/\s*$/, '') + '\n' + ICU_BEDS });
    // 6A goes up to bed 26 (as in the department's sheet).
    const now = getSetting('beds');
    if (/^6A\/23$/m.test(now) && !/^6A\/24$/m.test(now)) put('setting:beds', 'setting', { value: now.replace(/^6A\/23$/m, ['6A/23', ...range('6A/', 24, 26)].join('\n')) });
    await commit();
  }

  const getSetting = (k) => (get('setting:' + k) || { value: '' }).value;
  function getBedSections() {
    const sections = [];
    for (const raw of getSetting('beds').split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('#')) sections.push({ name: line.replace(/^#+/, '').trim(), beds: [] });
      else { if (!sections.length) sections.push({ name: 'Beds', beds: [] }); sections[sections.length - 1].beds.push(line); }
    }
    return sections;
  }
  const allBeds = () => getBedSections().flatMap((s) => s.beds);
  function getUnits() {
    return getSetting('units').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const m = l.match(/^(.*?)\s+(\d+)$/);
      return m ? { name: m[1].trim(), beds: Number(m[2]) } : { name: l, beds: 0 };
    });
  }
  const getIcuBeds = () => getBedSections().filter((s) => /ICU/i.test(s.name)).flatMap((s) => s.beds);
  const getEmergencyBeds = () => getSetting('emergency_beds').split(/[,\n]/).map((b) => b.trim()).filter(Boolean);
  const params = () => all('param').sort((a, b) => a.sort - b.sort || a.label.localeCompare(b.label));
  const userName = (id) => { const u = get(id); return u ? u.name : ''; };

  function audit(action, detail = '') {
    put('audit:' + uuid(), 'audit', { at: stamp(), user_id: currentUser ? currentUser.id : null, action, detail });
  }

  function bedOnDate(adm, date, moves) {
    const later = moves.filter((m) => m.admission_id === adm.id && m.move_date > date).sort((a, b) => (a.move_date < b.move_date ? -1 : a.move_date > b.move_date ? 1 : a.at - b.at));
    return later.length ? later[0].from_bed : adm.bed;
  }
  function getAdmission(id) {
    const a = get(id);
    if (!a || !id.startsWith('adm:')) throw new HttpError(404, 'Patient not found');
    return a;
  }
  function occupants(bed, exceptId) {
    return all('admission').filter((a) => a.bed === bed && !a.discharge_date && a.id !== exceptId);
  }
  const defaultMonitor = (bed) => {
    const group = getIcuBeds().includes(bed) ? 'icu' : 'ward';
    return params().filter((p) => p.active && p.group === group).map((p) => p.key);
  };
  // Extra round fields for one patient, e.g. { label: 'Right stent output', type: 'number', unit: 'ml' }.
  // Older records stored just the name; those are free-text fields.
  function extraFields(list) {
    const seen = new Set(), out = [];
    for (const x of list) {
      const e = typeof x === 'string' ? { label: x, type: 'text', unit: '' } : (x || {});
      const label = str(e.label, 60);
      if (!label || seen.has(label.toLowerCase())) continue;
      seen.add(label.toLowerCase());
      const type = ['number', 'yesno', 'text'].includes(e.type) ? e.type : 'text';
      out.push({ label, type, unit: type === 'number' ? str(e.unit, 20) : '' });
    }
    return out.slice(0, 20);
  }
  function admissionFields(body) {
    const f = {
      name: str(body.name, 120), ip_no: str(body.ip_no, 40), age: str(body.age, 30), sex: str(body.sex, 10),
      diagnosis: str(body.diagnosis, 500), procedure_done: str(body.procedure_done, 500),
      surgery_date: isDate(body.surgery_date) ? body.surgery_date : null,
      surgery_date2: isDate(body.surgery_date2) ? body.surgery_date2 : null,
      surgery_date3: isDate(body.surgery_date3) ? body.surgery_date3 : null,
      cr_no: str(body.cr_no || (body.clinical && body.clinical.cr_no) || '', 30), // CR No. from the face sheet (also kept in ICU Clinical Details)
      surgery_manual: !!body.surgery_manual, // surgery dates typed in by hand: the scrub-team repair leaves them
      unit: str(body.unit, 60), admit_date: isDate(body.admit_date) ? body.admit_date : null, // may be left blank
      monitor: Array.isArray(body.monitor) ? body.monitor.map((k) => str(k, 40)).filter(Boolean) : defaultMonitor(body.bed),
      fields_set: !!body.fields_set,
      extra_fields: Array.isArray(body.extra_fields) ? extraFields(body.extra_fields) : [],
      instructions: str(body.instructions, 2000), // shown as "Short notes"
      ot_findings: str(body.ot_findings, 3000), // "OT Findings": what was found at operation
      ot_overs: str(body.ot_overs, 3000), // "OT Overs": things to do after the operation (rectal pack out on POD 2, stent out on POD 10…)
      dob: isDate(body.dob) ? body.dob : null, birth_weight: str(body.birth_weight, 20), gestation: str(body.gestation, 20),
      current_weight: str(body.current_weight, 20), weight_date: isDate(body.weight_date) ? body.weight_date : null, weight: str(body.weight, 20),
      height: str(body.height, 20), // cm, from the work-up (centiles, BP limits in Rounds)
      clinical: cleanFields(body.clinical, 3000), // ICU Rounds "Clinical Details": history and examination
    };
    if (!f.name) throw new HttpError(400, 'Patient name or initials are required');
    return f;
  }
  // A flat form of short texts (Clinical Details, OT notes): known-safe keys, strings only.
  function cleanFields(x, max) {
    const out = {};
    if (!x || typeof x !== 'object' || Array.isArray(x)) return out;
    for (const [k, v] of Object.entries(x).slice(0, 120)) if (/^[a-z0-9_]{1,40}$/.test(k) && v != null && v !== '') out[k] = str(String(v), max);
    return out;
  }
  const strip = (o, ...keys) => { const c = { ...o }; delete c.id; keys.forEach((k) => delete c[k]); return c; };

  // ---------- Routes ----------
  const routes = [];
  function route(method, pattern, roles, handler) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, roles, handler });
  }
  // SR and JR edit everything; consultants view and add their round notes; admin is an SR who also runs the Admin page.
  const ANY = null, PUBLIC = 'public', EDITORS = ['admin', 'sr', 'jr'], ADMIN = ['admin'];
  // viewer: sees everything including Rounds, changes nothing (no rounds, admissions, discharges or consultant notes).
  const ROLES = ['admin', 'sr', 'jr', 'consultant', 'viewer'];
  const failedLogins = new Map();
  const SESSION_HOURS = 12;
  const IDLE_MINUTES = 15; // keep in step with LOCK_MINUTES in app.js

  function publicUser(u) { return { id: u.id, username: u.username, name: u.name, role: u.role, initials: u.initials || '' }; }
  // Initials (NP for Nidhi Patil) name the person on scrub teams and the OT log. Letters only, 1-4, unique.
  function cleanInitials(v, selfId) {
    const x = str(v, 4).toUpperCase().replace(/[^A-Z]/g, '');
    if (x && all('user').some((u) => u.id !== selfId && (u.initials || '') === x)) throw new HttpError(400, `Initials ${x} are already used by someone else`);
    return x;
  }
  async function startSession(u) {
    currentUser = publicUser(u);
    await setMeta('session', { user_id: u.id, expires: now() + SESSION_HOURS * 3600e3, last: now() });
    return currentUser;
  }
  async function restoreSession() {
    const s = await getMeta('session');
    // Opening the app after 15 minutes without use asks for the password again.
    const u = s && s.expires > now() && (!s.last || now() - s.last < IDLE_MINUTES * 60e3) && get(s.user_id);
    currentUser = u && u.active ? publicUser(u) : null;
    return currentUser;
  }

  function validatePassword(p) { if (typeof p !== 'string' || p.length < 6) throw new HttpError(400, 'Password must be at least 6 characters'); }
  async function createUser(body) {
    const username = str(body.username, 50).toLowerCase();
    if (!/^[a-z0-9._-]{3,50}$/.test(username)) throw new HttpError(400, 'Username: 3+ letters/numbers, no spaces');
    if (!ROLES.includes(body.role)) throw new HttpError(400, 'Pick a role');
    const name = str(body.name, 80);
    if (!name) throw new HttpError(400, 'Name is required');
    validatePassword(body.password);
    if (all('user').some((u) => u.username === username)) throw new HttpError(400, 'That username is taken');
    const id = 'user:' + uuid();
    const initials = cleanInitials(body.initials, id);
    put(id, 'user', { username, name, initials, role: body.role, pass_hash: await hashPassword(body.password), active: 1, created_at: stamp() });
    return { id, username, name, initials, role: body.role };
  }

  route('GET', '/api/state', PUBLIC, () => ({ setupNeeded: !all('user').length, user: currentUser, today: today() }));

  route('POST', '/api/setup', PUBLIC, async ({ body }) => {
    if (all('user').length) throw new HttpError(400, 'Setup is already done');
    seedDefaults();
    const u = await createUser({ ...body, role: 'admin' });
    audit('set up ward');
    return startSession(get(u.id));
  });

  route('POST', '/api/login', PUBLIC, async ({ body }) => {
    const username = str(body.username, 50).toLowerCase();
    const f = failedLogins.get(username);
    if (f && f.until > now()) throw new HttpError(429, 'Too many wrong attempts. Wait 5 minutes and try again.');
    const u = all('user').find((x) => x.username === username);
    if (!u || !u.active || !(await checkPassword(String(body.password || ''), u.pass_hash))) {
      const lockExpired = f && f.until && f.until <= now();
      const count = (f && !lockExpired ? f.count : 0) + 1;
      failedLogins.set(username, { count, until: count >= 5 ? now() + 5 * 60e3 : 0 });
      throw new HttpError(401, u ? 'Wrong username or password' : 'Wrong username or password. If your account was made on another device, wait for it to sync.');
    }
    failedLogins.delete(username);
    const out = await startSession(u);
    audit('login');
    return out;
  });

  // The person is still using the app: keep the session awake.
  route('POST', '/api/touch', ANY, async () => {
    const s = await getMeta('session');
    if (s) await setMeta('session', { ...s, last: now() });
    return { ok: true };
  });

  route('POST', '/api/logout', ANY, async () => { currentUser = null; await delMeta('session'); return { ok: true }; });

  route('POST', '/api/me/password', ANY, async ({ body }) => {
    const u = get(currentUser.id);
    if (!(await checkPassword(String(body.current || ''), u.pass_hash))) throw new HttpError(400, 'Current password is wrong');
    validatePassword(body.password);
    put(u.id, 'user', { ...strip(u), pass_hash: await hashPassword(body.password) });
    audit('change own password');
    return { ok: true };
  });

  route('GET', '/api/meta', ANY, () => ({
    sections: getBedSections(), params: params(), bedsText: getSetting('beds'),
    units: getUnits(), unitsText: getSetting('units'), emergencyBeds: getEmergencyBeds(), otBlocked: [...OTS, 'free'].filter((o) => roomBlocked(o)), icuBeds: getIcuBeds(), theme: getSetting('theme') || 'auto', today: today(),
    // Everyone with initials, for the scrub-team tiles.
    people: all('user').filter((u) => u.active && u.initials).map((u) => ({ initials: u.initials, name: u.name, role: u.role })),
  }));

  route('GET', '/api/register', ANY, ({ query }) => {
    const date = isDate(query.date) ? query.date : today();
    const prev = shiftDate(date, -1);
    const adms = all('admission').filter((a) => (!a.admit_date || a.admit_date <= date) && (!a.discharge_date || a.discharge_date >= date))
      .sort((a, b) => ((a.admit_date || '') < (b.admit_date || '') ? -1 : (a.admit_date || '') > (b.admit_date || '') ? 1 : 0));
    const moves = all('move');
    const ot = otByAdmission(), procs = otProcs(), inv = invByAdmission(), planned = plannedByAdmission(), pend = otPending();
    return {
      date,
      admissions: adms.map((a) => {
        const r = get(`round:${a.id}:${date}`), p = get(`round:${a.id}:${prev}`);
        const n = get(`note:${a.id}:${date}`), pn = get(`note:${a.id}:${prev}`);
        return {
          ...a, bed_on_date: bedOnDate(a, date, moves), ot: ot[a.id] || [], otprocs: procs[a.id] || [], otpending: pend[a.id] || [], planned_surgery: planned[a.id] || '', inv: inv[a.id] || [],
          round: r ? { vals: r.vals, remarks: r.remarks, filled_by: userName(r.filled_by), filled_at: r.filled_at } : null,
          prev_round: p ? { vals: p.vals, remarks: p.remarks } : null,
          unit_note: n ? n.note : '', unit_note_by: n ? userName(n.updated_by) : '', prev_unit_note: pn ? pn.note : '',
        };
      }),
    };
  });

  // A UHID can be in the ward only once.
  const activeByUhid = (uhid, exceptId) => { const u = str(uhid, 40).toLowerCase(); return u ? all('admission').find((a) => !a.discharge_date && a.id !== exceptId && (a.ip_no || '').trim().toLowerCase() === u) : null; };
  route('POST', '/api/admissions', EDITORS, ({ body }) => {
    const bed = str(body.bed, 30);
    if (!allBeds().includes(bed)) throw new HttpError(400, 'Unknown bed');
    const dup = activeByUhid(body.ip_no);
    if (dup) throw new HttpError(400, `UHID ${dup.ip_no} is already admitted: ${dup.name} in ${dup.bed}`);
    const occ = occupants(bed);
    // One patient per bed: never admit into an occupied bed (Nidhi, 2026-11-11). Discharge or move the patient there first.
    if (occ.length) throw new HttpError(409, `Bed ${bed} already has ${occ.map((o) => o.name).join(', ')}. Discharge or move them first, or pick an empty bed.`);
    const f = admissionFields(body);
    const id = 'adm:' + uuid();
    put(id, 'admission', { ...f, bed, discharge_date: null, outcome: '', created_by: currentUser.id, updated_at: stamp() });
    audit('admit', `${f.name} to ${bed}`);
    linkOtEntries(id);
    return { id };
  });

  // Beds holding more than one patient (from before the one-per-bed rule, or two phones admitting offline at the same time).
  route('GET', '/api/sharedbeds', ANY, () => {
    const by = new Map();
    for (const a of all('admission')) if (!a.discharge_date && a.bed) { if (!by.has(a.bed)) by.set(a.bed, []); by.get(a.bed).push(a); }
    const order = allBeds();
    return [...by].filter(([, l]) => l.length > 1).sort((x, y) => order.indexOf(x[0]) - order.indexOf(y[0]))
      .map(([bed, l]) => ({ bed, patients: l.sort((x, y) => ((x.admit_date || '') < (y.admit_date || '') ? -1 : 1)).map((a) => ({ id: a.id, name: a.name, uhid: a.ip_no || '', admit_date: a.admit_date || '' })) }));
  });

  // The same child entered twice: keep one admission and bring the other's rounds, notes, OT findings and details into it.
  route('GET', '/api/duplicates', EDITORS, () => {
    const groups = new Map();
    for (const a of all('admission')) { const u = (a.ip_no || '').trim().toLowerCase(); if (!a.discharge_date && u) { if (!groups.has(u)) groups.set(u, []); groups.get(u).push(a); } }
    const rounds = all('round');
    return [...groups.values()].filter((g) => g.length > 1).map((g) => g.map((a) => {
      const rs = rounds.filter((r) => r.admission_id === a.id);
      return { id: a.id, name: a.name, bed: a.bed, uhid: a.ip_no, admit_date: a.admit_date, rounds: rs.length, last_round: rs.map((r) => r.date).sort().pop() || '' };
    }));
  });
  route('POST', '/api/admissions/:id/merge', EDITORS, ({ body, params: p }) => {
    const keep = getAdmission(p.id), other = getAdmission(str(body.other, 80));
    if (keep.id === other.id) throw new HttpError(400, 'Pick two different entries');
    const same = (keep.ip_no || '').trim().toLowerCase() && (keep.ip_no || '').trim().toLowerCase() === (other.ip_no || '').trim().toLowerCase();
    if (!same && keep.bed !== other.bed) throw new HttpError(400, 'These are not the same child (UHID and bed differ)');
    for (const r of all('round').filter((x) => x.admission_id === other.id)) {
      const nid = `round:${keep.id}:${r.date}`, mine = get(nid);
      if (!mine) put(nid, 'round', { ...strip(r), admission_id: keep.id });
      else {
        const vals = { ...r.vals, ...mine.vals };
        const remarks = [mine.remarks, r.remarks].filter((x, i, l) => x && l.indexOf(x) === i).join(' | ');
        put(nid, 'round', { ...strip(mine), vals, remarks });
      }
      put(r.id, 'round', null);
    }
    for (const n of all('note').filter((x) => x.admission_id === other.id)) {
      const nid = `note:${keep.id}:${n.date}`, mine = get(nid);
      put(nid, 'note', mine ? { ...strip(mine), note: [mine.note, n.note].filter((x, i, l) => x && l.indexOf(x) === i).join(' | ') } : { ...strip(n), admission_id: keep.id });
      put(n.id, 'note', null);
    }
    for (const t of ['ot', 'inv', 'move', 'work', 'otnote', 'pnote', 'med', 'ix', 'preop', 'workup']) for (const r of all(t).filter((x) => x.admission_id === other.id)) put(r.id, t, { ...strip(r), admission_id: keep.id });
    for (const e of all('otentry').filter((x) => x.admission_id === other.id)) put(e.id, 'otentry', { ...strip(e), admission_id: keep.id });
    // Details: fill what the kept entry is missing; short notes from both are kept.
    const next = { ...strip(keep) };
    for (const k of ['ip_no', 'age', 'sex', 'diagnosis', 'procedure_done', 'unit', 'dob', 'birth_weight', 'gestation', 'current_weight', 'weight', 'height']) if (!next[k] && other[k]) next[k] = other[k];
    if (other.admit_date && (!next.admit_date || other.admit_date < next.admit_date)) next.admit_date = other.admit_date;
    const sds = [...new Set([keep.surgery_date, keep.surgery_date2, keep.surgery_date3, other.surgery_date, other.surgery_date2, other.surgery_date3].filter(Boolean))].sort().slice(0, 3);
    [next.surgery_date, next.surgery_date2, next.surgery_date3] = [sds[0] || null, sds[1] || null, sds[2] || null];
    next.instructions = [keep.instructions, other.instructions].filter((x, i, l) => x && l.indexOf(x) === i).join('\n');
    next.ot_findings = [keep.ot_findings, other.ot_findings].filter((x, i, l) => x && l.indexOf(x) === i).join('\n');
    next.ot_overs = [keep.ot_overs, other.ot_overs].filter((x, i, l) => x && l.indexOf(x) === i).join('\n');
    put(keep.id, 'admission', { ...next, bed_set_at: now(), updated_at: stamp() });
    put(other.id, 'admission', null);
    audit('merge duplicate', `${other.name} (${other.bed}) into ${keep.name} (${keep.bed})`);
    return { ok: true };
  });
  route('PUT', '/api/admissions/:id', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id);
    const f = admissionFields({ ...a, ...body });
    put(a.id, 'admission', { ...strip(a), ...f, updated_at: stamp() });
    // Procedure done is one thing: a change here also goes to the scrub-team pop-up of the latest operation.
    if (body.procedure_done != null && (f.procedure_done || '') !== (a.procedure_done || '')) {
      const ops = scrubbedEntries(a.id), last = ops[ops.length - 1];
      const v = ops.length > 1 ? (f.procedure_done || '').split(';').pop().trim() : (f.procedure_done || '');
      if (last && v && v !== (last.done || '')) { put(last.id, 'otentry', { ...strip(last), done: str(v, 300), updated_by: currentUser.id, updated_at: stamp() }); touchOtList(last.list_id, `noted the procedure done for ${last.name}`); }
    }
    audit('edit patient', `${f.name} (${a.bed})`);
    linkOtEntries(a.id);
    return { ok: true };
  });

  const UNDO_DISCHARGE_MS = 24 * 3600e3;
  // Discharges from before this rule carry no time: those count from their discharge date (today or yesterday only).
  const undoableDischarge = (a) => !!a.discharge_date && (typeof a.discharged_at === 'number' ? Date.now() - a.discharged_at <= UNDO_DISCHARGE_MS : a.discharge_date >= shiftDate(today(), -1));
  route('POST', '/api/admissions/:id/discharge', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id);
    const date = isDate(body.date) ? body.date : today();
    if (a.admit_date && date < a.admit_date) throw new HttpError(400, 'Discharge date is before the admission date');
    put(a.id, 'admission', { ...strip(a), discharge_date: date, outcome: str(body.outcome, 60) || 'Discharged', discharged_at: Date.now() });
    audit('discharge', `${a.name} from ${a.bed} on ${date}`);
    const shifted = resumeShifts() || 0;
    return { ok: true, shifted };
  });

  route('POST', '/api/admissions/:id/undo-discharge', EDITORS, ({ params: p }) => {
    const a = getAdmission(p.id);
    // The bed may have been given to someone else since; the patient can't come back into an occupied bed.
    // Only within 24 hours of pressing Discharge (Nidhi, 2026-10-27). Older discharges, and ones made before this rule, stay.
    if (!a.discharge_date) throw new HttpError(400, 'This patient is not discharged');
    if (!undoableDischarge(a)) throw new HttpError(400, 'A discharge can only be undone within 24 hours. Admit the patient again instead.');
    const occ = occupants(a.bed, a.id);
    if (occ.length) throw new HttpError(409, `${a.bed} now has ${occ.map((o) => o.name).join(', ')}. Free the bed or move them first.`);
    put(a.id, 'admission', { ...strip(a), discharge_date: null, outcome: '', discharged_at: null });
    audit('undo discharge', a.name);
    return { ok: true };
  });

  route('POST', '/api/admissions/:id/transfer', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id);
    const to = str(body.bed, 30);
    if (!allBeds().includes(to)) throw new HttpError(400, 'Unknown bed');
    if (to === a.bed) throw new HttpError(400, 'Patient is already in that bed');
    const occ = occupants(to, a.id);
    // One patient per bed: an occupied bed takes a swap only (Nidhi, 2026-11-11). To move after that patient goes home, use Bed shifts.
    if (occ.length && !body.swap) throw new HttpError(409, `Bed ${to} already has ${occ.map((o) => o.name).join(', ')}`);
    const date = isDate(body.date) ? body.date : today();
    const move = (adm, from, dest) => {
      const at = now();
      put('move:' + uuid(), 'move', { admission_id: adm.id, from_bed: from, to_bed: dest, move_date: date, moved_by: currentUser.id, at });
      put(adm.id, 'admission', { ...strip(adm), bed: dest, bed_set_at: at });
      bedToOtLists(adm.id, dest);
    };
    move(a, a.bed, to);
    // Swap: whoever was in the target bed takes this patient's old bed, like the old sheet did.
    if (body.swap) occ.forEach((o) => move(o, to, a.bed));
    audit(body.swap ? 'swap beds' : 'transfer', `${a.name} ${a.bed} -> ${to}` + (body.swap && occ.length ? `, ${occ.map((o) => o.name).join(', ')} -> ${a.bed}` : ''));
    return { ok: true };
  });

  // Planned bed shifts: written the evening before, carried out together with one Execute the next morning.
  const shiftPlan = () => get('plan:shifts') || { rows: [] };
  route('GET', '/api/shifts', ANY, () => {
    const pl = shiftPlan();
    return { rows: pl.rows || [], saved_by: userName(pl.saved_by), saved_at: pl.saved_at || '', executed_by: userName(pl.executed_by), executed_at: pl.executed_at || '' };
  });
  route('PUT', '/api/shifts', EDITORS, ({ body }) => {
    const beds = allBeds();
    const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 60)
      .map((r) => ({ from: str(r.from, 30), to: str(r.to, 30), swap: !!r.swap })).filter((r) => r.from || r.to);
    for (const r of rows) { r.name = r.from ? occupants(r.from).map((o) => o.name).join(', ') : ''; r.name2 = r.swap && r.to ? occupants(r.to).map((o) => o.name).join(', ') : ''; }
    for (const r of rows) if ((r.from && !beds.includes(r.from)) || (r.to && !beds.includes(r.to))) throw new HttpError(400, `Unknown bed in ${r.from} → ${r.to}`);
    put('plan:shifts', 'plan', { rows, saved_by: currentUser.id, saved_at: stamp(), executed_by: null, executed_at: '' });
    audit('save bed shift list', `${rows.length} shifts`);
    return { ok: true };
  });
  // Work out the moves for some rows of the list. Each row is one move; a Swap row also sends the patient in the
  // To bed back to the From bed. Problems are reported per row.
  function planShifts(rows, idx) {
    const problems = new Map();
    const bad = (i, m) => problems.set(i, (problems.has(i) ? problems.get(i) + '; ' : '') + m);
    const moves = [];
    for (const i of idx) {
      const r = rows[i];
      if (!r.from || !r.to) { bad(i, 'both beds are needed'); continue; }
      if (r.from === r.to) { bad(i, 'same bed'); continue; }
      moves.push({ i, from: r.from, to: r.to });
      if (r.swap && occupants(r.to).length) moves.push({ i, from: r.to, to: r.from });
    }
    for (const k of ['from', 'to']) {
      const seen = new Map();
      for (const m of moves) { if (seen.has(m[k])) { bad(m.i, k === 'from' ? `the patient in ${m.from} is moved twice (check the Swap ticks)` : `two patients are sent to ${m.to}`); bad(seen.get(m[k]), problems.get(m.i)); } else seen.set(m[k], m.i); }
    }
    const movers = new Map();
    for (const m of moves) {
      const occ = occupants(m.from);
      if (!occ.length) bad(m.i, `${m.from} is empty`);
      else if (occ.length > 1) bad(m.i, `${m.from} has more than one patient`);
      else { m.adm = occ[0]; movers.set(occ[0].id, m); }
    }
    // A row waits while its To bed still has a patient who is not moving now (for example, going home later today),
    // and so does any row that needs a bed a waiting patient has not left yet.
    const waiting = new Map();
    for (let changed = true; changed;) {
      changed = false;
      for (const m of moves) {
        if (waiting.has(m.i) || problems.has(m.i)) continue;
        for (const o of occupants(m.to)) {
          const mv = movers.get(o.id);
          if (!mv) { waiting.set(m.i, o.name); changed = true; break; }
          if (waiting.has(mv.i)) { waiting.set(m.i, waiting.get(mv.i)); changed = true; break; }
        }
      }
    }
    return { moves, problems, waiting };
  }
  function doMoves(moves, skip, date) {
    for (const m of moves) {
      if (skip(m.i)) continue;
      const at = now();
      put('move:' + uuid(), 'move', { admission_id: m.adm.id, from_bed: m.from, to_bed: m.to, move_date: date, moved_by: currentUser.id, at });
      put(m.adm.id, 'admission', { ...strip(m.adm), bed: m.to, bed_set_at: at });
      bedToOtLists(m.adm.id, m.to);
    }
  }
  const nameIn = (moves, i, bed) => { const m = moves.find((x) => x.i === i && x.from === bed); return m && m.adm ? m.adm.name : ''; };

  route('POST', '/api/shifts/execute', EDITORS, ({ body }) => {
    const pl = shiftPlan();
    const rows = (pl.rows || []).filter((r) => r.from || r.to);
    if (!rows.length) throw new HttpError(400, 'The list is empty');
    if (pl.executed_at) throw new HttpError(400, 'This list was already carried out');
    const { moves, problems, waiting } = planShifts(rows, rows.map((_, i) => i));
    if (problems.size) throw new HttpError(400, [...problems].map(([i, m]) => `${rows[i].from || '?'} → ${rows[i].to || '?'}: ${m}`).join('\n'));
    const date = isDate(body.date) ? body.date : today();
    doMoves(moves, (i) => waiting.has(i), date);
    // Keep who moved, so the list still prints correctly after the beds have changed.
    const out = rows.map((r, i) => ({
      ...r, name: nameIn(moves, i, r.from), name2: r.swap ? nameIn(moves, i, r.to) : '',
      ...(waiting.has(i) ? { status: 'waiting', wait_for: waiting.get(i), ids: moves.filter((m) => m.i === i).map((m) => m.adm.id) } : { status: 'done' }),
    }));
    put('plan:shifts', 'plan', { ...strip(pl), rows: out, executed_by: currentUser.id, executed_at: stamp() });
    audit('carry out bed shifts', out.map((r) => `${r.name} ${r.from} -> ${r.to}${r.status === 'waiting' ? ' (waiting)' : ''}`).join(', '));
    return { moved: out.filter((r) => r.status === 'done').length, waiting: out.filter((r) => r.status === 'waiting').length };
  });

  // After a discharge: carry out any shifts that were waiting for a bed to empty.
  function resumeShifts() {
    const pl = shiftPlan();
    const rows = (pl.rows || []).map((r) => ({ ...r }));
    let idx = rows.map((r, i) => (r.status === 'waiting' ? i : -1)).filter((i) => i >= 0);
    if (!idx.length) return;
    // A patient who was moved or discharged by hand since: that shift no longer applies.
    for (const i of idx) {
      const r = rows[i];
      const inPlace = (id) => { const a = get(id); return a && !a.discharge_date && (a.bed === r.from || (r.swap && a.bed === r.to)); };
      if (!(r.ids || []).every(inPlace)) { rows[i] = { ...r, status: 'cancelled', note: 'Patient was moved or discharged by hand' }; }
    }
    idx = idx.filter((i) => rows[i].status === 'waiting');
    let plan = planShifts(rows, idx);
    for (const [i, m] of plan.problems) rows[i] = { ...rows[i], status: 'cancelled', note: m };
    if (plan.problems.size) { idx = idx.filter((i) => !plan.problems.has(i)); plan = planShifts(rows, idx); }
    const ready = idx.filter((i) => !plan.waiting.has(i) && !plan.problems.has(i));
    doMoves(plan.moves, (i) => !ready.includes(i), today());
    for (const i of ready) rows[i] = { ...rows[i], status: 'done', done_at: stamp() };
    for (const i of idx) if (plan.waiting.has(i)) rows[i] = { ...rows[i], wait_for: plan.waiting.get(i) };
    put('plan:shifts', 'plan', { ...strip(pl), rows });
    if (ready.length) audit('waiting bed shifts carried out', ready.map((i) => `${rows[i].name} ${rows[i].from} -> ${rows[i].to}`).join(', '));
    return ready.length;
  }
  route('POST', '/api/shifts/cancel', EDITORS, ({ body }) => {
    const pl = shiftPlan();
    const rows = (pl.rows || []).map((r) => ({ ...r }));
    const i = Number(body.index);
    if (!rows[i] || rows[i].status !== 'waiting') throw new HttpError(400, 'That shift is not waiting');
    rows[i] = { ...rows[i], status: 'cancelled', note: 'Cancelled by ' + currentUser.name };
    // Shifts that depended on this one now wait for whoever stays in their bed.
    const idx = rows.map((r, j) => (r.status === 'waiting' ? j : -1)).filter((j) => j >= 0);
    const { waiting } = planShifts(rows, idx);
    for (const j of idx) if (waiting.has(j)) rows[j] = { ...rows[j], wait_for: waiting.get(j) };
    put('plan:shifts', 'plan', { ...strip(pl), rows });
    audit('cancel waiting bed shift', `${rows[i].from} -> ${rows[i].to}`);
    return { ok: true };
  });

  route('PUT', '/api/rounds/:id/:date', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id);
    if (!isDate(p.date)) throw new HttpError(400, 'Bad date');
    const vals = {};
    for (const [k, v] of Object.entries(body.vals || {})) { const s = str(v, 500); if (s) vals[str(k, 40)] = s; }
    put(`round:${a.id}:${p.date}`, 'round', { admission_id: a.id, date: p.date, vals, remarks: str(body.remarks, 2000), filled_by: currentUser.id, filled_at: stamp() });
    audit('round entry', `${a.name} ${p.date}`);
    return { ok: true };
  });

  // OT findings and instructions: short posts anyone can add, like the WhatsApp group.
  // Per admitted patient: each OT day with the procedure done and the scrub team, from the OT lists.
  // Operations on an OT day that is over, still without a scrub team: added later from the Rounds box (Nidhi, 2026-11-19).
  function otPending() {
    const out = {}, t = today();
    for (const e of all('otentry')) {
      if (e.cancelled || e.case_cancelled || !e.admission_id || (e.scrub || []).length) continue;
      const l = get(e.list_id);
      if (l && l.date < t) (out[e.admission_id] = out[e.admission_id] || []).push({ date: l.date, ot: l.ot, surgery: e.done || e.surgery || '', list_id: l.id, entry_id: e.id });
    }
    return out;
  }
  function otProcs() {
    const out = {};
    for (const e of all('otentry')) {
      if (e.cancelled || e.case_cancelled || !e.admission_id || !(e.scrub || []).length) continue;
      const l = get(e.list_id);
      // scrub_by: who saved the scrub team, with their role (the discharge summary's Managing SR when no SR is in the team).
      const by = e.updated_by ? get(e.updated_by) : null;
      if (l) (out[e.admission_id] = out[e.admission_id] || []).push({ date: e.op_date || l.date, ot: l.ot, done: e.done || e.surgery || '', surgery: e.surgery || '', kind: l.kind || '', scrub: e.scrub || [], list_id: l.id, entry_id: e.id,
        scrub_by: by ? by.name : '', scrub_by_role: by ? by.role : '' });
    }
    for (const k in out) out[k].sort((x, y) => (x.date < y.date ? -1 : 1));
    return out;
  }
  // Per admitted patient: the surgery planned on their latest OT list (shown when no procedure done is noted yet).
  function plannedByAdmission() {
    const out = {}, at = {};
    for (const e of all('otentry')) {
      if (e.cancelled || e.case_cancelled || !e.admission_id || !e.surgery) continue;
      const l = get(e.list_id);
      if (l && !(at[e.admission_id] >= l.date)) { at[e.admission_id] = l.date; out[e.admission_id] = e.surgery; }
    }
    return out;
  }
  // The patient's OT entries that have a scrub team, oldest first.
  function scrubbedEntries(admId) {
    return all('otentry').filter((e) => e.admission_id === admId && !e.cancelled && !e.case_cancelled && (e.scrub || []).length && get(e.list_id))
      .sort((x, y) => ((x.op_date || get(x.list_id).date) < (y.op_date || get(y.list_id).date) ? -1 : 1));
  }
  function otByAdmission() {
    const out = {};
    for (const o of all('ot').sort((x, y) => (x.at < y.at ? -1 : 1))) {
      (out[o.admission_id] = out[o.admission_id] || []).push({ id: o.id, text: o.text, at: o.at, scrub: o.scrub || [], surgery: o.surgery || '', by: userName(o.by), mine: !!currentUser && o.by === currentUser.id, edited: o.edited_at ? `${userName(o.edited_by)} ${o.edited_at.slice(11, 16)}` : '' });
    }
    return out;
  }
  // Findings posted for a patient who is on that day's OT list mark that day as a surgery date:
  // the first one is surgery 1, a re-posting later becomes surgery 2, then 3 (POD counts from each).
  // Posts in the small hours (before 6 AM) count for the previous day's list. The dates stay editable.
  function otDay() { const now = new Date(); return now.getHours() < 6 ? ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)) : today(); }
  // This patient's (not cancelled) entry on any OT list of that day.
  // UHIDs compared without spaces, dashes or case ("1090 92279" = "109092279").
  const sameUhid = (x, y) => { const n = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, ''); return !!n(x) && n(x) === n(y); };
  function otEntryOn(a, day) {
    const lists = new Set(all('otlist').filter((l) => l.date === day).map((l) => l.id));
    return all('otentry').find((e) => !e.cancelled && !e.case_cancelled && lists.has(e.list_id) && (e.admission_id === a.id || sameUhid(e.uhid, a.ip_no)));
  }
  // any: count the day even if the patient was not on an OT list (OT findings posted from Rounds).
  function surgeryFromOtList(a, day = otDay(), any = false) {
    if (!any && !otEntryOn(a, day)) return null;
    const keys = ['surgery_date', 'surgery_date2', 'surgery_date3'];
    const dates = keys.map((k) => a[k]).filter(Boolean);
    if (dates.includes(day)) return { n: dates.indexOf(day) + 1, date: day, already: true };
    if (dates.length >= 3) return { full: true, date: day };
    const sorted = [...dates, day].sort();
    put(a.id, 'admission', { ...strip(a), ...Object.fromEntries(keys.map((k, i) => [k, sorted[i] || null])), updated_at: stamp() });
    audit('surgery date from OT list', `${a.name} ${day}`);
    return { n: sorted.indexOf(day) + 1, date: day };
  }
  route('POST', '/api/ot/:id', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id);
    const text = str(body.text, 3000);
    // Who scrubbed in, in order: operating surgeon, first assistant, second assistant…
    const scrub = (Array.isArray(body.scrub) ? body.scrub : []).map((x) => str(x, 60)).filter((x, i, l) => x && l.indexOf(x) === i).slice(0, 10);
    if (!text && !scrub.length) throw new HttpError(400, 'Type something first');
    const day = otDay();
    let surgery = str(body.surgery, 300);
    if (scrub.length && !surgery) { const ent = otEntryOn(a, day); surgery = (ent && ent.surgery) || a.procedure_done || ''; }
    put('ot:' + uuid(), 'ot', { admission_id: a.id, text, by: currentUser.id, at: stamp(), day, scrub, surgery });
    audit('OT note', a.name);
    // Posting OT findings counts as operated that day, unless the poster unticked it (plain instructions).
    return { ok: true, surgery: null };
  });
  // Investigations booked for a date (barium swallow, CT under GA, PET CT…): shown in Rounds, on the register for the next day, and in the alert bar on the day.
  function invByAdmission() {
    const out = {};
    for (const v of all('inv').sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.at < y.at ? -1 : 1))) {
      (out[v.admission_id] = out[v.admission_id] || []).push({ id: v.id, text: v.text, date: v.date, by: userName(v.by), mine: !!currentUser && v.by === currentUser.id });
    }
    return out;
  }
  route('POST', '/api/inv/:id', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id);
    const text = str(body.text, 300);
    if (!text) throw new HttpError(400, 'Type the investigation');
    if (!isDate(body.date)) throw new HttpError(400, 'Pick the date it is booked for');
    put('inv:' + uuid(), 'inv', { admission_id: a.id, text, date: body.date, by: currentUser.id, at: stamp() });
    audit('investigation', `${a.name}: ${text} on ${body.date}`);
    return { ok: true };
  });
  // OT notes (operation records) for a patient: the form fields, filled once and printed as the department's Operation Record.
  // Whoever saves an OT note signs it: their name and designation print at the foot.
  const DESIGNATION = { admin: 'Senior Resident', sr: 'Senior Resident', jr: 'Junior Resident', consultant: 'Consultant', viewer: 'Resident' };
  const signer = () => ({ name: currentUser.name || '', designation: currentUser.designation || DESIGNATION[currentUser.role] || '' });
  const getOtNote = (id) => { const n = get(id); if (!n || !id.startsWith('otnote:')) throw new HttpError(404, 'OT note not found'); return n; };
  // Pre-op instructions (Nidhi, 2026-11-28): the patient's next OT list day and surgery, and the last saved instructions.
  route('GET', '/api/preop/:id', ANY, ({ params: p }) => {
    const a = getAdmission(p.id), t = today();
    const mine = all('otentry').filter((e) => e.admission_id === a.id && !e.cancelled && !e.case_cancelled && get(e.list_id))
      .map((e) => ({ e, l: get(e.list_id) })).sort((x, y) => (x.l.date < y.l.date ? -1 : 1));
    const next = mine.find((x) => x.l.date >= t) || mine[mine.length - 1];
    const saved = all('preop').filter((x) => x.admission_id === a.id).sort((x, y) => (x.at < y.at ? 1 : -1))[0] || null;
    return { next: next ? { date: next.l.date, ot: next.l.ot, surgery: next.e.done || next.e.surgery || '', consultant: next.e.consultant || '' } : null,
      saved: saved ? { ...saved, by_name: userName(saved.by) } : null };
  });
  route('PUT', '/api/preop/:id', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id), id = 'preop:' + a.id.replace(/^[a-z]+:/, '');
    put(id, 'preop', { admission_id: a.id, f: cleanFields(body.f, 3000), by: currentUser.id, at: stamp() });
    return { ok: true };
  });
  // Work-up (Nidhi, 2026-11-28): one per admission, filled from a chosen template and then edited.
  route('GET', '/api/workup/:id', ANY, ({ params: p }) => {
    const a = getAdmission(p.id);
    const saved = all('workup').filter((x) => x.admission_id === a.id).sort((x, y) => (x.at < y.at ? 1 : -1))[0] || null;
    return { saved: saved ? { ...saved, by_name: userName(saved.by) } : null };
  });
  route('PUT', '/api/workup/:id', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id), id = 'workup:' + a.id.replace(/^[a-z]+:/, '');
    const f = cleanFields(body.f, 8000);
    put(id, 'workup', { admission_id: a.id, f, by: currentUser.id, at: stamp() });
    // Height (and a first weight) also go on the patient, so Rounds can show the BP limits.
    const up = {};
    if (f.height && f.height !== a.height) up.height = str(f.height, 20);
    if (f.weight && !a.weight && !/^6C\//.test(a.bed || '')) up.weight = str(f.weight, 20);
    if (Object.keys(up).length) put(a.id, 'admission', { ...strip(a), ...up, updated_at: stamp() });
    return { ok: true };
  });
  // Every saved work-up, newest first, to start a new patient's work-up from (search by name, UHID, diagnosis).
  route('GET', '/api/workups', ANY, () => all('workup').map((w) => { const a = get(w.admission_id); return a ? { id: w.id, admission_id: a.id, name: a.name, ip_no: a.ip_no || '', diagnosis: a.diagnosis || '', at: w.at, by_name: userName(w.by), f: w.f } : null; })
    .filter(Boolean).sort((x, y) => (x.at < y.at ? 1 : -1)));
  // Work-up templates saved by users, with who made them.
  route('GET', '/api/wutemplates', ANY, () => all('wutpl').map((t) => ({ id: t.id, name: t.name, f: t.f, by: t.by, by_name: userName(t.by), at: t.at })).sort((x, y) => x.name.localeCompare(y.name)));
  route('POST', '/api/wutemplates', EDITORS, ({ body }) => {
    const name = str(body.name, 80).trim();
    if (!name) throw new HttpError(400, 'Give the template a name');
    const id = 'wutpl:' + uuid();
    put(id, 'wutpl', { name, f: cleanFields(body.f, 8000), by: currentUser.id, at: stamp() });
    return { id };
  });
  route('DELETE', '/api/wutemplates/:id', EDITORS, ({ params: p }) => {
    const t = get(p.id);
    if (!t || !p.id.startsWith('wutpl:')) throw new HttpError(404, 'Template not found');
    if (t.by !== currentUser.id && currentUser.role !== 'admin') throw new HttpError(403, 'Only the person who made this template can delete it');
    put(p.id, 'wutpl', null);
    return { ok: true };
  });
  route('GET', '/api/otnotes/:id', ANY, ({ params: p }) => all('otnote').filter((n) => n.admission_id === p.id)
    .sort((x, y) => (x.at < y.at ? 1 : -1)).map((n) => ({ ...n, by_name: userName(n.by), edited_name: n.edited_by ? userName(n.edited_by) : '' })));
  route('POST', '/api/otnotes/:id', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id), id = 'otnote:' + uuid();
    put(id, 'otnote', { admission_id: a.id, f: cleanFields(body.f, 6000), by: currentUser.id, at: stamp(), signed: signer() });
    audit('OT note', a.name);
    return { id };
  });
  route('PUT', '/api/otnote/:id', EDITORS, ({ body, params: p }) => {
    const n = getOtNote(p.id);
    put(n.id, 'otnote', { ...strip(n), f: cleanFields(body.f, 6000), edited_by: currentUser.id, edited_at: stamp(), signed: signer() });
    return { ok: true };
  });
  route('DELETE', '/api/otnote/:id', EDITORS, ({ params: p }) => { getOtNote(p.id); put(p.id, 'otnote', null); return { ok: true }; });
  // Progress notes (ICU): one per visit, signed by whoever saves; medications are a running list per patient with start/stop dates.
  const getPNote = (id) => { const n = get(id); if (!n || !id.startsWith('pnote:')) throw new HttpError(404, 'Progress note not found'); return n; };
  route('GET', '/api/pnotes/:id', ANY, ({ params: p }) => all('pnote').filter((n) => n.admission_id === p.id)
    .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : x.at < y.at ? 1 : -1)).map((n) => ({ ...n, by_name: userName(n.by), edited_name: n.edited_by ? userName(n.edited_by) : '' })));
  route('POST', '/api/pnotes/:id', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id), id = 'pnote:' + uuid();
    put(id, 'pnote', { admission_id: a.id, date: isDate(body.date) ? body.date : today(), f: cleanFields(body.f, 4000), by: currentUser.id, at: stamp(), signed: signer() });
    return { id };
  });
  route('PUT', '/api/pnote/:id', EDITORS, ({ body, params: p }) => {
    const n = getPNote(p.id);
    put(n.id, 'pnote', { ...strip(n), date: isDate(body.date) ? body.date : n.date, f: cleanFields(body.f, 4000), edited_by: currentUser.id, edited_at: stamp(), signed: signer() });
    return { ok: true };
  });
  route('DELETE', '/api/pnote/:id', EDITORS, ({ params: p }) => { getPNote(p.id); put(p.id, 'pnote', null); return { ok: true }; });
  const medFields = (b) => {
    const f = { drug: str(b.drug, 120), dose: str(b.dose, 60), route: str(b.route, 30), freq: str(b.freq, 40), start: isDate(b.start) ? b.start : today(),
      stop: isDate(b.stop) ? b.stop : null, antibiotic: !!b.antibiotic };
    if (!f.drug) throw new HttpError(400, 'Type the medicine');
    return f;
  };
  const getMed = (id) => { const m = get(id); if (!m || !id.startsWith('med:')) throw new HttpError(404, 'Medicine not found'); return m; };
  route('GET', '/api/meds/:id', ANY, ({ params: p }) => all('med').filter((m) => m.admission_id === p.id).sort((x, y) => (x.start < y.start ? -1 : x.start > y.start ? 1 : x.at < y.at ? -1 : 1)));
  route('POST', '/api/meds/:id', EDITORS, ({ body, params: p }) => { const a = getAdmission(p.id), id = 'med:' + uuid(); put(id, 'med', { admission_id: a.id, ...medFields(body), by: currentUser.id, at: stamp() }); return { id }; });
  route('PUT', '/api/med/:id', EDITORS, ({ body, params: p }) => { const m = getMed(p.id); put(m.id, 'med', { ...strip(m), ...medFields({ ...m, ...body }), edited_by: currentUser.id }); return { ok: true }; });
  route('DELETE', '/api/med/:id', EDITORS, ({ params: p }) => { getMed(p.id); put(p.id, 'med', null); return { ok: true }; });
  // Investigation results (ICU first): kind 'lab' (one sample date, test values), 'culture' (specimen, organism, sensitivities) or 'report' (imaging and other written reports).
  const IX_KINDS = ['lab', 'culture', 'report'];
  const getIx = (id) => { const x = get(id); if (!x || !id.startsWith('ix:')) throw new HttpError(404, 'Investigation not found'); return x; };
  route('GET', '/api/ixs/:id', ANY, ({ params: p }) => all('ix').filter((x) => x.admission_id === p.id)
    .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : x.at < y.at ? 1 : -1)).map((x) => ({ ...x, by_name: userName(x.by), edited_name: x.edited_by ? userName(x.edited_by) : '' })));
  route('POST', '/api/ixs/:id', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id), id = 'ix:' + uuid();
    if (!IX_KINDS.includes(body.kind)) throw new HttpError(400, 'Unknown investigation type');
    put(id, 'ix', { admission_id: a.id, kind: body.kind, date: isDate(body.date) ? body.date : today(), f: cleanFields(body.f, 8000), by: currentUser.id, at: stamp() });
    return { id };
  });
  route('PUT', '/api/ix/:id', EDITORS, ({ body, params: p }) => {
    const x = getIx(p.id);
    put(x.id, 'ix', { ...strip(x), date: isDate(body.date) ? body.date : x.date, f: cleanFields(body.f, 8000), edited_by: currentUser.id, edited_at: stamp() });
    return { ok: true };
  });
  route('DELETE', '/api/ix/:id', EDITORS, ({ params: p }) => { getIx(p.id); put(p.id, 'ix', null); return { ok: true }; });
  // Discharge summary: one per patient, edited until printed; whoever saves it signs it.
  route('GET', '/api/dsum/:id', ANY, ({ params: p }) => { const a = getAdmission(p.id); const d = get('dsum:' + a.id); return d ? { ...d, by_name: userName(d.by) } : null; });
  route('PUT', '/api/dsum/:id', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id), id = 'dsum:' + a.id, d = get(id);
    put(id, 'dsum', { ...(d ? strip(d) : {}), admission_id: a.id, f: cleanFields(body.f, 12000), by: currentUser.id, at: stamp(), signed: signer() });
    audit('discharge summary', a.name);
    return { ok: true };
  });
  // Worklist (JR and SR): the day's to-dos per patient. The work day runs 9 am to 9 am; at 9 am ticked items are dropped
  // (deleted, not kept anywhere) and pending ones carry over.
  const WORK_LISTS = ['jr', 'sr', 'icu'];
  // ICU (6C) patients have one ICU worklist of their own; they never show on the JR or SR list (Nidhi, 2026-10-30).
  const workListFor = (list, a) => (a ? (getIcuBeds().includes(a.bed) ? 'icu' : list === 'icu' ? 'jr' : list) : list);
  // Residents, the admin and the view-only (Rounds) role use the worklist; consultants don't see it (Nidhi, 2026-10-27).
  const WORKERS = ['admin', 'sr', 'jr', 'viewer'];
  const workDayStart = () => { const d = new Date(); if (d.getHours() < 9) d.setDate(d.getDate() - 1); d.setHours(9, 0, 0, 0); return d.getTime(); };
  const pruneWork = () => { const start = workDayStart(); for (const w of all('work')) if (w.done && (w.done_at || 0) < start) put(w.id, 'work', null); };
  const getWork = (id) => { const w = get(id); if (!w || !id.startsWith('work:')) throw new HttpError(404, 'Worklist item not found'); return w; };
  route('GET', '/api/work', WORKERS, () => {
    pruneWork();
    return all('work').map((w) => {
      const a = w.admission_id ? get(w.admission_id) : null;
      return { ...w, list: workListFor(w.list, a), bed: a ? a.bed : w.bed || '', name: a ? a.name : w.name || '', discharged: !!(a && a.discharge_date) };
    });
  });
  route('POST', '/api/work', WORKERS, ({ body }) => {
    let list = WORK_LISTS.includes(body.list) ? body.list : 'jr';
    const text = str(body.text, 300);
    if (!text) throw new HttpError(400, 'Type what is to be done');
    let admission_id = null, bed = '', name = '';
    if (body.admission_id) admission_id = getAdmission(body.admission_id).id;
    else { bed = str(body.bed, 40); name = str(body.name, 120); if (!bed && !name) throw new HttpError(400, 'Pick a patient, or type a bed or name'); }
    if (admission_id) list = workListFor(list, get(admission_id));
    const id = 'work:' + uuid();
    put(id, 'work', { list, admission_id, bed, name, text, priority: !!body.priority, done: false, done_at: null, by: currentUser.id, at: Date.now() });
    return { id };
  });
  route('PUT', '/api/work/:id', WORKERS, ({ body, params: p }) => {
    const w = getWork(p.id);
    const next = { ...strip(w) };
    if (body.done != null) { next.done = !!body.done; next.done_at = next.done ? Date.now() : null; next.done_by = next.done ? currentUser.id : null; }
    if (body.priority != null) next.priority = !!body.priority;
    if (body.text != null) { const t = str(body.text, 300); if (!t) throw new HttpError(400, 'Type what is to be done'); next.text = t; }
    put(w.id, 'work', next);
    return { ok: true };
  });
  route('DELETE', '/api/work/:id', WORKERS, ({ params: p }) => { getWork(p.id); put(p.id, 'work', null); return { ok: true }; });
  route('DELETE', '/api/inv/:iid', EDITORS, ({ params: p }) => {
    const v = get(p.iid);
    if (!v || !p.iid.startsWith('inv:')) throw new HttpError(404, 'Investigation not found');
    put(p.iid, 'inv', null);
    audit('delete investigation', v.text);
    return { ok: true };
  });
  // Fix the wording of OT findings already posted (any resident; who edited it and when is kept).
  route('PUT', '/api/ot/:oid', EDITORS, ({ body, params: p }) => {
    const o = get(p.oid);
    if (!o || !p.oid.startsWith('ot:')) throw new HttpError(404, 'Entry not found');
    const text = str(body.text, 3000);
    if (!text && !(o.scrub || []).length) throw new HttpError(400, 'Type something first');
    put(p.oid, 'ot', { ...strip(o), text, edited_by: currentUser.id, edited_at: stamp() });
    audit('edit OT note', userName(o.by));
    return { ok: true };
  });
  route('DELETE', '/api/ot/:oid', ANY, ({ params: p }) => {
    const o = get(p.oid);
    if (!o || !p.oid.startsWith('ot:')) throw new HttpError(404, 'Entry not found');
    if (o.by !== currentUser.id && currentUser.role !== 'admin') throw new HttpError(403, 'Only the person who posted this can delete it');
    put(p.oid, 'ot', null);
    audit('delete OT note', userName(o.by));
    return { ok: true };
  });

  route('PUT', '/api/notes/:id/:date', ['admin', 'sr', 'jr', 'consultant'], ({ body, params: p }) => {
    const a = getAdmission(p.id);
    if (!isDate(p.date)) throw new HttpError(400, 'Bad date');
    const note = str(body.note, 2000);
    const id = `note:${a.id}:${p.date}`;
    if (!note) { if (R.has(id)) put(id, 'note', null); }
    else put(id, 'note', { admission_id: a.id, date: p.date, note, updated_by: currentUser.id, updated_at: stamp() });
    audit('consultant note', `${a.name} ${p.date}`);
    return { ok: true };
  });

  // Round entries for this child saved under another entry: a duplicate admission (same UHID or name), or an entry since
  // merged away. The activity log names the patient for each round saved, which finds them (Nidhi, 2026-11-29).
  function roundsElsewhere(a) {
    const norm = (x) => String(x || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const nm = norm(a.name), u = norm(a.ip_no);
    const twins = new Set(all('admission').filter((x) => x.id !== a.id && ((u && norm(x.ip_no) === u) || (nm && norm(x.name) === nm))).map((x) => x.id));
    const logged = new Set(all('audit').filter((x) => x.action === 'round entry').map((x) => norm(x.detail)));
    const from = a.admit_date || '0000-00-00', to = a.discharge_date || today();
    const mine = new Set(all('round').filter((r) => r.admission_id === a.id).map((r) => r.date));
    return all('round').filter((r) => r.admission_id !== a.id && r.date >= from && r.date <= to && !mine.has(r.date)
      && (twins.has(r.admission_id) || (nm && logged.has(`${nm} ${r.date}`) && !get(r.admission_id))))
      .sort((x, y) => (x.date < y.date ? -1 : 1))
      .map((r) => { const o = get(r.admission_id); return { id: r.id, date: r.date, vals: r.vals, remarks: r.remarks, filled_by: userName(r.filled_by), under: o ? `${o.name} (${o.bed}${o.discharge_date ? ', discharged' : ''})` : 'an entry that was removed' }; });
  }
  route('POST', '/api/admissions/:id/adopt-rounds', EDITORS, ({ body, params: p }) => {
    const a = getAdmission(p.id), want = new Set((body.ids || []).map((x) => str(x, 200)));
    const found = roundsElsewhere(a).filter((r) => want.has(r.id));
    for (const f of found) {
      const r = get(f.id);
      put(`round:${a.id}:${r.date}`, 'round', { ...strip(r), admission_id: a.id });
      put(r.id, 'round', null);
    }
    audit('rounds brought back', `${a.name}: ${found.map((f) => f.date).join(', ')}`);
    return { moved: found.length };
  });
  route('GET', '/api/admissions/:id', ANY, ({ params: p }) => {
    const a = getAdmission(p.id);
    const rounds = all('round').filter((r) => r.admission_id === a.id).sort((x, y) => (x.date < y.date ? -1 : 1))
      .map((r) => ({ date: r.date, vals: r.vals, remarks: r.remarks, filled_at: r.filled_at, filled_by: userName(r.filled_by) }));
    const notes = all('note').filter((n) => n.admission_id === a.id).map((n) => ({ date: n.date, note: n.note }));
    const moves = all('move').filter((m) => m.admission_id === a.id).sort((x, y) => (x.move_date < y.move_date ? -1 : x.move_date > y.move_date ? 1 : x.at - y.at));
    // admitted_by: who admitted the patient (the discharge summary's Admission SR).
    return { ...a, rounds, notes, elsewhere: roundsElsewhere(a), moves, ot: otByAdmission()[a.id] || [], otprocs: otProcs()[a.id] || [], otpending: otPending()[a.id] || [], planned_surgery: plannedByAdmission()[a.id] || '', admitted_by: userName(a.created_by) };
  });

  route('GET', '/api/patients', ANY, ({ query }) => {
    const q = str(query.q, 60).toLowerCase();
    const from = isDate(query.from) ? query.from : '0000-00-00';
    const to = isDate(query.to) ? query.to : '9999-12-31';
    return all('admission')
      .filter((a) => (!q || [a.name, a.ip_no, a.diagnosis, a.bed].join(' ').toLowerCase().includes(q)) && (!a.admit_date || a.admit_date <= to) && (!a.discharge_date || a.discharge_date >= from))
      .sort((a, b) => ((a.admit_date || '') < (b.admit_date || '') ? 1 : -1)).slice(0, 300);
  });

  route('GET', '/api/users', ADMIN, () => all('user').map((u) => ({ id: u.id, username: u.username, name: u.name, initials: u.initials || '', role: u.role, active: u.active, created_at: u.created_at }))
    .sort((a, b) => b.active - a.active || a.name.localeCompare(b.name)));

  route('POST', '/api/users', ADMIN, async ({ body }) => { const u = await createUser(body); audit('create user', u.username); return u; });

  route('PUT', '/api/users/:id', ADMIN, async ({ body, params: p }) => {
    const u = get(p.id);
    if (!u || !p.id.startsWith('user:')) throw new HttpError(404, 'User not found');
    const role = ROLES.includes(body.role) ? body.role : u.role;
    const active = body.active === undefined ? u.active : (body.active ? 1 : 0);
    if (u.id === currentUser.id && (role !== 'admin' || !active)) throw new HttpError(400, "You can't remove your own admin access");
    const next = { ...strip(u), name: str(body.name, 80) || u.name, role, active };
    if (body.initials !== undefined) next.initials = cleanInitials(body.initials, u.id);
    if (body.password) { validatePassword(body.password); next.pass_hash = await hashPassword(body.password); }
    put(u.id, 'user', next);
    audit('edit user', u.username);
    return { ok: true };
  });

  route('POST', '/api/params', ADMIN, ({ body }) => {
    const label = str(body.label, 60);
    if (!label) throw new HttpError(400, 'Name is required');
    const type = ['number', 'yesno', 'choice', 'text'].includes(body.type) ? body.type : 'text';
    let key = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'param';
    while (R.has('param:' + key)) key += '_x';
    const sort = Math.max(0, ...params().map((x) => x.sort)) + 10;
    const group = body.group === 'icu' ? 'icu' : 'ward';
    put('param:' + key, 'param', { key, label, type, unit: str(body.unit, 20), options: str(body.options, 500), group, sort, active: 1 });
    audit('add parameter', label);
    return { key };
  });

  route('PUT', '/api/params/:key', ADMIN, ({ body, params: p }) => {
    const x = get('param:' + p.key);
    if (!x) throw new HttpError(404, 'Parameter not found');
    put('param:' + p.key, 'param', {
      ...strip(x), label: str(body.label, 60) || x.label,
      unit: body.unit === undefined ? x.unit : str(body.unit, 20), options: body.options === undefined ? x.options : str(body.options, 500),
      sort: Number.isFinite(Number(body.sort)) ? Number(body.sort) : x.sort, active: body.active === undefined ? x.active : (body.active ? 1 : 0),
    });
    audit('edit parameter', x.label);
    return { ok: true };
  });

  route('PUT', '/api/beds', ADMIN, ({ body }) => {
    const text = str(body.text, 20000);
    const beds = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    if (!beds.length) throw new HttpError(400, 'The bed list is empty');
    if (new Set(beds).size !== beds.length) throw new HttpError(400, 'A bed is listed twice');
    const stranded = all('admission').filter((a) => !a.discharge_date && !beds.includes(a.bed));
    if (stranded.length) throw new HttpError(400, `Move these patients first: ${stranded.map((a) => `${a.name} (${a.bed})`).join(', ')}`);
    put('setting:beds', 'setting', { value: text });
    audit('edit bed list');
    return { ok: true };
  });

  route('PUT', '/api/units', ADMIN, ({ body }) => {
    const units = str(body.units, 5000), emergency = str(body.emergency_beds, 2000);
    const known = allBeds();
    const unknown = emergency.split(/[,\n]/).map((b) => b.trim()).filter((b) => b && !known.includes(b));
    if (unknown.length) throw new HttpError(400, `Not in the bed list: ${unknown.join(', ')}`);
    put('setting:units', 'setting', { value: units });
    put('setting:emergency_beds', 'setting', { value: emergency });
    audit('edit units');
    return { ok: true };
  });

  // Bring in patients from a prepared import file (made from the department's Google Sheet).
  // A bed that already has someone in it is skipped, so importing the same file twice does no harm.
  route('POST', '/api/import', ADMIN, ({ body }) => {
    const list = Array.isArray(body.patients) ? body.patients.slice(0, 500) : [];
    const beds = allBeds();
    const out = { added: [], skipped: [], removed: 0 };
    // Replace: erase every patient now in the app (with their rounds, notes, OT entries and bed moves) before importing.
    if (body.replace) {
      for (const r of [...R.values()]) {
        if (!r.data) continue;
        if (r.type === 'admission') { put(r.id, 'admission', null); out.removed++; }
        else if (['round', 'note', 'ot', 'move', 'inv', 'otnote', 'pnote', 'med', 'dsum', 'ix', 'preop', 'workup'].includes(r.type)) put(r.id, r.type, null);
      }
    }
    for (const p of list) {
      const bed = str(p.bed, 30);
      if (!beds.includes(bed)) { out.skipped.push(`${bed} (not in the bed list)`); continue; }
      if (occupants(bed).length) { out.skipped.push(`${bed} (already has a patient)`); continue; }
      let f;
      try { f = admissionFields({ ...p, bed }); } catch (e) { out.skipped.push(`${bed} (${e.message})`); continue; }
      const id = 'adm:' + uuid();
      put(id, 'admission', { ...f, bed, discharge_date: null, outcome: '', created_by: currentUser.id, updated_at: stamp() });
      linkOtEntries(id);
      out.added.push(bed);
    }
    audit('import patients', `${body.replace ? out.removed + ' erased, ' : ''}${out.added.length} added, ${out.skipped.length} skipped`);
    return out;
  });

  // Light or dark look for every device in the ward ('auto' follows each device's own setting).
  route('PUT', '/api/theme', ADMIN, ({ body }) => {
    const value = ['light', 'dark'].includes(body.theme) ? body.theme : 'auto';
    put('setting:theme', 'setting', { value });
    audit('change theme', value);
    return { ok: true };
  });

  // ---------- OT lists: one list per OT per day, each with its patients (recognised by UHID) ----------
  // An "Other OT" tile ('free') where any OT number (e.g. 9) is typed (Nidhi, 2026-12-14). It stays locked until the admin unlocks it.
  const OTS = ['11', '12', '13', '14', '15', '16'];
  const LOCKED_AT_START = ['free'];
  const validOt = (ot) => /^[0-9A-Za-z]{1,4}$/.test(ot) && ot !== 'free';
  const otEntries = (listId) => all('otentry').filter((e) => e.list_id === listId).sort((x, y) => (x.order || 0) - (y.order || 0));
  const getOtList = (id) => { const l = get(id); if (!l || !id.startsWith('otlist:')) throw new HttpError(404, 'List not found'); return l; };
  // Any change to a list's patients counts as an edit of the list (shown as "last edited" on screen).
  const touchOtList = (listId, what) => {
    const l = get(listId); if (!l) return;
    const at = stamp(), edits = [{ by: currentUser.id, at, what }, ...(l.edits || [])].slice(0, 5);
    put(listId, 'otlist', { ...strip(l), updated_by: currentUser.id, updated_at: at, edits });
  };
  // Ages like "2m", "12y", "6.5y", "2y 3m", "57d" moved on from the day they were written to another day.
  function ageOn(age, from, to) {
    const t = String(age || '').trim().toLowerCase();
    // Within a month the age as written still holds; keep it exactly as typed.
    if (!t || !isDate(from) || !isDate(to) || Math.abs(Date.parse(to) - Date.parse(from)) < 30 * 864e5) return age || '';
    const m = t.match(/^(?:(\d+(?:\.\d+)?)\s*y(?:rs?|ears?)?)?\s*(?:(\d+(?:\.\d+)?)\s*m(?:o|onths?)?)?\s*(?:(\d+)\s*d(?:ays?)?)?$/);
    if (!m || (!m[1] && !m[2] && !m[3])) return age;
    const days = (+m[1] || 0) * 365.25 + (+m[2] || 0) * 30.44 + (+m[3] || 0) + (Date.parse(to) - Date.parse(from)) / 864e5;
    return ageText(days);
  }
  const ageFromDob = (dob, to) => (isDate(dob) && isDate(to) ? ageText((Date.parse(to) - Date.parse(dob)) / 864e5) : '');
  function ageText(days) {
    if (days < 0) return '';
    if (days < 60) return Math.floor(days) + 'd';
    if (days < 730) return Math.floor(days / 30.44) + 'm';
    const y = Math.floor(days / 365.25), mo = Math.floor((days - y * 365.25) / 30.44);
    return y < 5 && mo ? `${y}y ${mo}m` : y + 'y';
  }
  function otEntryFields(b) {
    return {
      uhid: str(b.uhid, 30), name: str(b.name, 80), age: str(b.age, 20), sex: str(b.sex, 10), bed: str(b.bed, 30),
      diagnosis: str(b.diagnosis, 600), surgery: str(b.surgery, 600), consultant: str(b.consultant, 80),
      blood: str(b.blood, 40), special: str(b.special, 800), admission_id: str(b.admission_id, 60),
      ot_overs: str(b.ot_overs, 3000), // OT Overs for a patient not in our wards (private ward, day care); ward patients keep theirs on the admission
    };
  }
  // The latest details known for a UHID: an earlier OT entry or an admission, with the age brought up to `date`.
  function lookupUhid(uhid, date) {
    const u = str(uhid, 30).toLowerCase();
    if (!u) return null;
    const found = [];
    for (const e of all('otentry')) {
      if ((e.uhid || '').toLowerCase() !== u) continue;
      const l = get(e.list_id);
      found.push({ at: (l && l.date) || (e.created_at || '').slice(0, 10), src: { ...e, age_on: (l && l.date) || (e.created_at || '').slice(0, 10) } });
    }
    for (const a of all('admission')) {
      if ((a.ip_no || '').toLowerCase() !== u) continue;
      const on = a.discharge_date || today();
      found.push({ at: on, adm: a, src: { uhid: a.ip_no, name: a.name, age: a.age, sex: a.sex, diagnosis: a.diagnosis, surgery: a.procedure_done, consultant: a.unit, age_on: a.admit_date || (a.updated_at || '').slice(0, 10) || on, dob: a.dob, cr_no: a.cr_no || (a.clinical && a.clinical.cr_no) || '' } });
    }
    if (!found.length) return null;
    found.sort((x, y) => (x.at < y.at ? 1 : -1));
    const s = found[0].src;
    const current = found.map((f) => f.adm).find((a) => a && !a.discharge_date);
    return {
      uhid: s.uhid, name: s.name || '', sex: s.sex || '', diagnosis: s.diagnosis || '', surgery: s.surgery || '', consultant: s.consultant || '',
      age: (s.dob && ageFromDob(s.dob, date)) || ageOn(s.age, s.age_on, date),
      bed: current ? current.bed : '', admission_id: current ? current.id : '', blood: s.blood || '', special: s.special || '',
      dob: (found.map((f) => f.src.dob).find(Boolean)) || '', cr_no: (found.map((f) => f.src.cr_no).find(Boolean)) || '',
      // Earlier stays of this child (same UHID), oldest first: the admit pop-up shows "Admission no. N".
      admissions: found.filter((f) => f.adm).map((f) => ({ id: f.adm.id, admit_date: f.adm.admit_date || '', discharge_date: f.adm.discharge_date || '', outcome: f.adm.outcome || '', bed: f.adm.bed }))
        .sort((x, y) => (x.admit_date < y.admit_date ? -1 : 1)),
    };
  }
  // A child already on a coming OT list who is then admitted (same UHID) gets linked to the admission, so the list shows the bed.
  const isDayCare = (bed) => /^mch\s*2\s*\/\s*par$/i.test((bed || '').trim());
  function linkOtEntries(admId) {
    const a = get(admId);
    if (!a || a.discharge_date) return;
    // No admission date (imported patients): entries from the last 60 days count.
    const from = a.admit_date || shiftDate(today(), -60);
    const first = (n) => String(n || '').toLowerCase().replace(/^(baby of|b\/o|mr\.?|miss|master)\s+/, '').trim().split(/\s+/)[0] || '';
    for (const e of all('otentry')) {
      // Not linked yet, or linked to an admission that is gone or already discharged (a duplicate that was merged, an old stay).
      const other = e.admission_id && e.admission_id !== a.id ? get(e.admission_id) : null;
      const free = !e.admission_id || (e.admission_id !== a.id && (!other || other.discharge_date));
      // Same UHID; or, with no UHID typed on the OT list, the same bed and first name.
      const match = a.ip_no && e.uhid ? sameUhid(e.uhid, a.ip_no) : (!e.uhid && e.bed && (e.bed || '').trim().toLowerCase() === (a.bed || '').toLowerCase() && first(e.name) && first(e.name) === first(a.name));
      if (e.cancelled || !free || !match) continue;
      const l = get(e.list_id);
      if (!l || l.date < from) continue;
      // A list from a past day keeps the bed it was made with (Nidhi, 2026-11-18); today's and coming lists show the current bed.
      const keepBed = l.date < today() && (e.bed || '').trim();
      put(e.id, 'otentry', { ...strip(e), admission_id: a.id, ...(keepBed ? {} : { bed: a.bed }), ...(isDayCare(e.bed) ? { from_daycare: true } : {}) });
      touchOtList(l.id, `linked ${e.name} to bed ${a.bed}`);
    }
  }
  // A ward bed typed on today's or a coming list for a child not yet admitted admits them to that bed today, so they show on the register and in Rounds.
  function autoAdmitEntry(id) {
    const e = get(id), l = e && get(e.list_id);
    if (!e || !l || e.cancelled || e.case_cancelled || e.admission_id || !e.bed || isDayCare(e.bed) || l.date < today()) return {};
    if (!EDITORS.includes(currentUser.role)) return {};
    const bed = allBeds().find((b) => b.toLowerCase() === e.bed.trim().toLowerCase());
    if (!bed) return {};
    const u = (e.uhid || '').toLowerCase();
    const already = u && all('admission').find((a) => !a.discharge_date && (a.ip_no || '').toLowerCase() === u);
    if (already) { linkOtEntries(already.id); return {}; }
    const occ = occupants(bed);
    if (occ.length) return { warning: `${e.name} was not admitted: bed ${bed} already has ${occ.map((o) => o.name).join(', ')}.` };
    const units = getUnits().map((x) => x.name);
    const unit = (e.consultant || l.surgeon || '').split('/').map((x) => x.trim()).find((x) => units.includes(x)) || '';
    const f = admissionFields({ name: e.name, ip_no: e.uhid, age: e.age, sex: e.sex, diagnosis: e.diagnosis, unit, admit_date: today(), bed });
    const aid = 'adm:' + uuid();
    put(aid, 'admission', { ...f, bed, discharge_date: null, outcome: '', from_otlist: e.id, created_by: currentUser.id, updated_at: stamp() });
    put(e.id, 'otentry', { ...strip(e), bed, admission_id: aid });
    audit('admit', `${f.name} to ${bed} (from OT list)`);
    touchOtList(l.id, `admitted ${e.name} to ${bed}`);
    linkOtEntries(aid);
    return { admitted: bed };
  }
  // On today's and coming lists an admitted child shows the bed they are in now (after any bed move); earlier lists keep what was printed.
  function liveBed(e, l) {
    if (e.cancelled || !e.admission_id || l.date < today()) return e.bed;
    const a = get(e.admission_id);
    return a && !a.discharge_date ? a.bed : e.bed;
  }
  const listOut = (l) => ({ ...l, count: otEntries(l.id).filter((e) => !e.cancelled).length });

  route('GET', '/api/otlists', ANY, ({ query }) => {
    let lists = all('otlist');
    if (query.ot) lists = lists.filter((l) => l.ot === query.ot);
    if (query.from) lists = lists.filter((l) => l.date >= query.from);
    return lists.sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : x.ot < y.ot ? -1 : 1)).map(listOut);
  });
  // Each OT is marked Routine or Emergency; it can change, so each list keeps its own copy for printing.
  const KINDS = ['Routine', 'Emergency'];
  const roomKind = (ot) => { const r = get('otroom:' + ot); return (r && r.kind) || 'Routine'; };
  route('GET', '/api/otrooms', ANY, () => Object.fromEntries(OTS.map((ot) => [ot, roomKind(ot)])));
  // Only the admin marks an OT Routine / Emergency or blocks it (OTs not running yet). A blocked OT keeps its old lists but takes no new ones.
  const roomBlocked = (ot) => {
    if (ot !== 'free' && !OTS.includes(ot)) return roomBlocked('free'); // a typed OT number follows the Other OT tile
    const r = get('otroom:' + ot);
    return r ? !!r.blocked : LOCKED_AT_START.includes(ot);
  };
  route('PUT', '/api/otrooms/:ot', ADMIN, ({ body, params: p }) => {
    if (p.ot !== 'free' && !validOt(p.ot)) throw new HttpError(404, 'No such OT');
    if (body.blocked != null && p.ot !== 'free' && !OTS.includes(p.ot)) throw new HttpError(400, 'Lock or unlock the Other OT tile instead');
    const cur = get('otroom:' + p.ot) || {};
    if (body.blocked != null) {
      put('otroom:' + p.ot, 'otroom', { kind: cur.kind || 'Routine', blocked: !!body.blocked });
      audit(body.blocked ? 'block OT' : 'unblock OT', p.ot === 'free' ? 'Other OT' : `OT ${p.ot}`);
      return { ok: true, blocked: !!body.blocked };
    }
    const kind = KINDS.includes(body.kind) ? body.kind : 'Routine';
    put('otroom:' + p.ot, 'otroom', { kind, blocked: !!cur.blocked });
    // Today's and later lists of this OT follow the change; earlier lists stay as they were printed.
    for (const l of all('otlist')) if (l.ot === p.ot && l.date >= today() && (l.kind || 'Routine') !== kind) put(l.id, 'otlist', { ...strip(l), kind });
    audit('mark OT', `OT ${p.ot} ${kind}`);
    return { ok: true, kind };
  });
  function newOtList(ot, date, body = {}) {
    if (roomBlocked(ot)) throw new HttpError(400, OTS.includes(ot) ? `OT ${ot} is blocked. Pick another OT.` : 'Other OT is locked. Ask the admin to unlock it.');
    // The surgeon starts from the last list of the same OT. KEEP OT WARM is printed on every list, so the note starts empty.
    const last = all('otlist').filter((l) => l.ot === ot).sort((x, y) => (x.date < y.date ? 1 : -1))[0];
    const id = 'otlist:' + uuid();
    put(id, 'otlist', { ot, date, surgeon: body.surgeon != null ? str(body.surgeon, 120) : (last ? last.surgeon : ''), note: body.note != null ? str(body.note, 200) : '', kind: KINDS.includes(body.kind) ? body.kind : roomKind(ot), created_by: currentUser.id, created_at: stamp() });
    audit('create OT list', `OT ${ot} ${date}`);
    return get(id);
  }
  route('POST', '/api/otlists', ANY, ({ body }) => {
    const ot = str(body.ot, 4), date = body.date;
    if (!validOt(ot)) throw new HttpError(400, 'Pick an OT');
    if (!isDate(date)) throw new HttpError(400, 'Pick a date');
    const have = all('otlist').find((l) => l.ot === ot && l.date === date);
    if (have) return { ...listOut(have), existed: true };
    return listOut(newOtList(ot, date, body));
  });
  route('GET', '/api/otlists/:id', ANY, ({ params: p }) => {
    const l = getOtList(p.id);
    return { ...l, created_by: userName(l.created_by), updated_by: l.updated_by ? userName(l.updated_by) : '', edits: (l.edits || []).map((x) => ({ ...x, by: userName(x.by) })), entries: otEntries(l.id).map((e) => ({ ...e, bed: liveBed(e, l), by: userName(e.created_by), findings: otFindings(e, l), case_cancelled: e.case_cancelled ? { ...e.case_cancelled, by: userName(e.case_cancelled.by) } : undefined })) };
  });
  route('PUT', '/api/otlists/:id', ANY, ({ body, params: p }) => {
    const l = getOtList(p.id);
    const surgeon = str(body.surgeon, 120), note = str(body.note, 200);
    put(l.id, 'otlist', { ...strip(l), surgeon, note });
    if (surgeon !== (l.surgeon || '') || note !== (l.note || '')) touchOtList(l.id, surgeon !== (l.surgeon || '') ? 'changed the surgeon' : 'changed the note');
    return { ok: true };
  });
  // One day's list marked Routine or Emergency (the print title follows). Admin only, like the OT's own setting.
  route('PUT', '/api/otlists/:id/kind', ADMIN, ({ body, params: p }) => {
    const l = getOtList(p.id);
    if (!KINDS.includes(body.kind)) throw new HttpError(400, 'Pick Routine or Emergency');
    if ((l.kind || 'Routine') !== body.kind) { put(l.id, 'otlist', { ...strip(l), kind: body.kind }); touchOtList(l.id, 'marked it ' + body.kind); }
    return { ok: true };
  });
  route('DELETE', '/api/otlists/:id', ANY, ({ params: p }) => {
    const l = getOtList(p.id);
    for (const e of otEntries(l.id)) put(e.id, 'otentry', null);
    put(l.id, 'otlist', null);
    audit('delete OT list', `OT ${l.ot} ${l.date}`);
    return { ok: true };
  });
  // Shift a whole list to another OT (and/or day). If that OT already has a list that day, the patients join it.
  route('POST', '/api/otlists/:id/shift', ANY, ({ body, params: p }) => {
    const l = getOtList(p.id);
    const ot = str(body.ot, 4), date = isDate(body.date) ? body.date : l.date;
    if (!validOt(ot)) throw new HttpError(400, 'Pick an OT');
    if (ot === l.ot && date === l.date) throw new HttpError(400, 'Pick another OT or day');
    if (roomBlocked(ot)) throw new HttpError(400, `OT ${ot} is blocked. Pick another OT.`);
    const when = date.split('-').reverse().join('/');
    const target = all('otlist').find((x) => x.ot === ot && x.date === date);
    if (!target) {
      put(l.id, 'otlist', { ...strip(l), ot, date, kind: roomKind(ot) });
      touchOtList(l.id, `shifted the list from OT ${l.ot}${date !== l.date ? `, ${l.date.split('-').reverse().join('/')}` : ''} to OT ${ot}, ${when}`);
      audit('shift OT list', `OT ${l.ot} ${l.date} → OT ${ot} ${date}`);
      return { list_id: l.id, merged: false };
    }
    const there = otEntries(target.id).filter((x) => !x.cancelled);
    const same = (a, b) => (a.uhid && b.uhid && a.uhid.toLowerCase() === b.uhid.toLowerCase()) || (a.admission_id && a.admission_id === b.admission_id);
    let order = there.length ? Math.max(...otEntries(target.id).map((x) => x.order || 0)) : 0, moved = 0, skipped = [];
    for (const e of otEntries(l.id)) {
      if (!e.cancelled && there.some((x) => same(x, e))) { skipped.push(e.name); put(e.id, 'otentry', null); continue; }
      put(e.id, 'otentry', { ...strip(e), list_id: target.id, order: ++order });
      if (!e.cancelled) moved++;
    }
    put(l.id, 'otlist', null);
    touchOtList(target.id, `added ${moved} patient${moved === 1 ? '' : 's'} from OT ${l.ot}`);
    audit('shift OT list', `OT ${l.ot} ${l.date} → OT ${ot} ${date} (joined)`);
    return { list_id: target.id, merged: true, skipped };
  });
  route('GET', '/api/otsearch', ANY, ({ query }) => {
    const q = String(query.q || '').trim().toLowerCase();
    if (q.length < 2) return [];
    const lists = new Map(all('otlist').map((l) => [l.id, l]));
    return all('otentry').filter((e) => lists.has(e.list_id) && ((e.uhid || '').toLowerCase().includes(q) || (e.name || '').toLowerCase().includes(q)))
      .map((e) => { const l = lists.get(e.list_id); return { ...e, ot: l.ot, date: l.date, surgeon: l.surgeon || '', bed: liveBed(e, l), case_cancelled: e.case_cancelled ? { ...e.case_cancelled, by: userName(e.case_cancelled.by) } : undefined }; })
      .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0)).slice(0, 50);
  });
  // Every patient on every OT list, one row each (shifted copies left out), for "View all OT lists".
  route('GET', '/api/otall', ANY, () => {
    const rows = [];
    for (const l of all('otlist')) for (const e of otEntries(l.id)) {
      if (e.cancelled) continue;
      rows.push({ list_id: l.id, entry_id: e.id, date: l.date, ot: l.ot, kind: l.kind || 'Routine', uhid: e.uhid || '', name: e.name || '', age: e.age || '', sex: e.sex || '',
        diagnosis: e.diagnosis || '', procedure: e.done || e.surgery || '', consultant: e.consultant || '', scrub: e.scrub || [], order: e.order || 0, case_cancelled: !!e.case_cancelled });
    }
    return rows;
  });
  route('GET', '/api/uhid/:uhid', ANY, ({ params: p, query }) => lookupUhid(p.uhid, isDate(query.date) ? query.date : today()) || {});
  route('POST', '/api/otlists/:id/entries', ANY, ({ body, params: p }) => {
    const l = getOtList(p.id);
    let f = otEntryFields(body);
    // Adding a ward patient straight from their bed: fill in what the register knows.
    if (body.admission_id && !body.name) {
      const a = getAdmission(body.admission_id);
      const known = (a.ip_no && lookupUhid(a.ip_no, l.date)) || {};
      f = otEntryFields({ ...known, uhid: a.ip_no, name: a.name, sex: a.sex, bed: a.bed, diagnosis: a.diagnosis, surgery: known.surgery || a.procedure_done, consultant: a.unit || l.surgeon,
        age: ageFromDob(a.dob, l.date) || ageOn(a.age, a.admit_date || today(), l.date) || a.age, admission_id: a.id });
    }
    if (!f.name) throw new HttpError(400, 'Name is required');
    const list = otEntries(l.id), live = list.filter((e) => !e.cancelled);
    if (f.uhid && live.some((e) => (e.uhid || '').toLowerCase() === f.uhid.toLowerCase())) throw new HttpError(400, `UHID ${f.uhid} is already on this list`);
    if (f.admission_id && live.some((e) => e.admission_id === f.admission_id)) throw new HttpError(400, `${f.name} is already on this list`);
    const id = 'otentry:' + uuid();
    put(id, 'otentry', { ...f, list_id: l.id, order: list.length ? Math.max(...list.map((e) => e.order || 0)) + 1 : 1, created_by: currentUser.id, created_at: stamp() });
    touchOtList(l.id, `added ${f.name}`);
    audit('add to OT list', `${f.name} → OT ${l.ot} ${l.date}`);
    return { id, ...autoAdmitEntry(id) };
  });
  const getEntry = (id) => { const e = get(id); if (!e || !id.startsWith('otentry:')) throw new HttpError(404, 'Entry not found'); return e; };
  route('PUT', '/api/otentries/:id', ANY, ({ body, params: p }) => {
    const e = getEntry(p.id);
    const f = otEntryFields({ ...e, ...body });
    if (!f.name) throw new HttpError(400, 'Name is required');
    // A day-care child (MCH2/PAR) who is admitted to a ward bed counts as "day care converted to ward" in the census.
    const conv = isDayCare(e.bed) && f.admission_id && !isDayCare(f.bed) ? { from_daycare: true } : {};
    put(e.id, 'otentry', { ...strip(e), ...f, ...conv, updated_by: currentUser.id, updated_at: stamp() });
    touchOtList(e.list_id, `edited ${f.name}`);
    return { ok: true, ...autoAdmitEntry(e.id) };
  });
  // OT cancelled for the day: the entry stays on that list marked cancelled, and a copy goes on the new day's list.
  route('POST', '/api/otentries/:id/repost', ANY, ({ body, params: p }) => {
    const e = getEntry(p.id);
    if (e.cancelled) throw new HttpError(400, `${e.name} has already been reposted`);
    const ot = str(body.ot, 4), date = body.date, reason = str(body.reason, 200), keep = !!body.keep;
    if (!validOt(ot)) throw new HttpError(400, 'Pick an OT');
    if (!isDate(date)) throw new HttpError(400, 'Pick a date');
    const from = getOtList(e.list_id);
    if (from.ot === ot && from.date === date) throw new HttpError(400, 'Pick another day or OT');
    const l = all('otlist').find((x) => x.ot === ot && x.date === date) || newOtList(ot, date);
    const live = otEntries(l.id).filter((x) => !x.cancelled);
    if ((e.uhid && live.some((x) => (x.uhid || '').toLowerCase() === e.uhid.toLowerCase())) || (e.admission_id && live.some((x) => x.admission_id === e.admission_id))) throw new HttpError(400, `${e.name} is already on the OT ${ot} list for that day`);
    const id = 'otentry:' + uuid();
    put(id, 'otentry', { ...strip(e, 'order', 'created_by', 'created_at', 'updated_by', 'updated_at', 'reposted_from'), list_id: l.id,
      order: live.length ? Math.max(...otEntries(l.id).map((x) => x.order || 0)) + 1 : 1, reposted_from: { ot: from.ot, date: from.date, reason, kept: keep }, created_by: currentUser.id, created_at: stamp(),
      scrub: [], done: '' });
    // "Keep in both": the patient stays on this list too. Otherwise they are shifted (kept here greyed as moved, not printed).
    if (!keep) put(e.id, 'otentry', { ...strip(e), cancelled: true, cancel_reason: reason, reposted_to: { ot, date, list_id: l.id }, updated_by: currentUser.id, updated_at: stamp() });
    const when = date.split('-').reverse().join('/');
    touchOtList(from.id, keep ? `also put ${e.name} on OT ${ot}, ${when}` : `shifted ${e.name} to OT ${ot}, ${when}`);
    touchOtList(l.id, `added ${e.name} (from OT ${from.ot})`);
    audit('repost OT', `${e.name} → OT ${ot} ${date}${keep ? ' (kept on both)' : ''}`);
    return { list_id: l.id };
  });

  // Everyone's logbook: the operations they scrubbed in for, from the OT findings posts.
  // OT findings for one patient on one list: posted from the OT list, or from Rounds on that day.
  function otFindings(e, l) {
    return all('ot').filter((o) => o.entry_id === e.id || (!o.entry_id && e.admission_id && o.admission_id === e.admission_id && (o.day || o.at.slice(0, 10)) === l.date))
      .sort((x, y) => (x.at < y.at ? -1 : 1)).map((o) => ({ id: o.id, text: o.text, at: o.at, by: userName(o.by), mine: o.by === currentUser.id, edited: o.edited_at ? `${userName(o.edited_by)} ${o.edited_at.slice(11, 16)}` : '' }));
  }
  // The procedure done on an OT day goes into the patient's "Surgery" on the register: filled if empty,
  // replaced if it was this same entry's earlier wording, otherwise added after the earlier surgery (second operation).
  function noteProcedure(a, done, prevDone) {
    if (!a || !done) return;
    const cur = a.procedure_done || '';
    const next = !cur || cur === prevDone ? done : cur.toLowerCase().includes(done.toLowerCase()) ? cur : `${cur}; ${done}`;
    if (next !== cur) put(a.id, 'admission', { ...strip(a), procedure_done: str(next, 500), updated_at: stamp() });
  }
  route('POST', '/api/otentries/:id/findings', EDITORS, ({ body, params: p }) => {
    const e = getEntry(p.id), l = getOtList(e.list_id);
    const text = str(body.text, 3000), done = body.done != null ? str(body.done, 300) : (e.done || '');
    if (!text && !done) throw new HttpError(400, 'Type something first');
    if (l.date > today()) throw new HttpError(400, 'This list is for a later day');
    const a = e.admission_id && get(e.admission_id);
    // The procedure actually done goes on the OT list entry (OT Log, Rounds); an admitted patient without one in the register gets it there too.
    if (done !== (e.done || '')) {
      put(e.id, 'otentry', { ...strip(e), done, updated_by: currentUser.id, updated_at: stamp() });
      touchOtList(l.id, `noted the procedure done for ${e.name}`);
      noteProcedure(a, done, e.done || '');
    }
    // Admitted patients' findings also show in Rounds and the ward's OT alerts; day-care findings stay with the OT list.
    if (text) { put('ot:' + uuid(), 'ot', { admission_id: a ? a.id : null, entry_id: e.id, text, by: currentUser.id, at: stamp(), day: l.date }); audit('OT note', e.name); }
    return { ok: true, surgery: null };
  });
  // The same child posted on more than one list: once one entry has its scrub team, the others on that day or earlier
  // with nothing recorded (no team, not marked cancelled, not shifted) are removed. Later lists (a staged operation) are left alone.
  const samePatient = (x, e) => (e.admission_id && x.admission_id === e.admission_id) || (e.uhid && (x.uhid || '').trim().toLowerCase() === e.uhid.trim().toLowerCase());
  function dropDuplicateEntries(e) {
    const l = get(e.list_id);
    if (!l || !(e.scrub || []).length) return 0;
    let n = 0;
    for (const x of all('otentry')) {
      if (x.id === e.id || x.cancelled || x.case_cancelled || (x.scrub || []).length || !samePatient(x, e)) continue;
      const xl = get(x.list_id);
      if (!xl || xl.date > l.date) continue;
      put(x.id, 'otentry', null); n++;
      touchOtList(xl.id, `removed ${x.name} (operated on OT ${l.ot}, ${l.date.split('-').reverse().join('/')})`);
    }
    return n;
  }
  // POD comes from scrub teams. If a surgery date went missing (a device saved the patient with an older copy, or the
  // OT entry was linked to the patient later), put back every day this patient had a scrub team, up to three.
  // A patient whose surgery dates were typed in by hand (surgery_manual) is left as typed.
  // The bed is the one the latest bed move sent the patient to. A phone that had not yet received that move could save the
  // patient (scrub team, surgery date, procedure done) with the old bed and put them back there (Nidhi, 2026-11-16).
  // Move records are never overwritten, so the newest move wins over an older copy of the patient's record.
  // A bed move also changes the bed on the patient's OT list entries for today and coming days, so the list (and its print
  // after the day) shows where the child is now. Lists of earlier days keep their bed.
  function bedToOtLists(admId, bed) {
    for (const e of all('otentry')) {
      if (e.admission_id !== admId || e.cancelled || e.bed === bed) continue;
      const l = get(e.list_id);
      if (l && l.date >= today()) put(e.id, 'otentry', { ...strip(e), bed });
    }
  }
  // v127 tried to put patients back in the bed of their latest move. With older records (merged duplicates, moves made before
  // v127) it moved several patients into the wrong bed (Nidhi, 2026-11-19). It is switched off, and each move it made is
  // undone once: the patient goes back to the bed they were in, if they are still in the bed it put them in.
  function undoBedFixes() {
    for (const au of all('audit')) {
      if (au.action !== 'bed kept after an older copy' || au.undone) continue;
      const d = au.detail || '', k = d.lastIndexOf(': ');
      const m = k > 0 && d.slice(k + 2).match(/^(.+?) -> (.+)$/);
      if (m) {
        const name = d.slice(0, k), [, from, to] = m;
        const a = all('admission').find((x) => !x.discharge_date && x.name === name && x.bed === to);
        if (a) {
          const at = now();
          put('move:' + uuid(), 'move', { admission_id: a.id, from_bed: to, to_bed: from, move_date: today(), moved_by: currentUser.id, at, undo_fix: true });
          put(a.id, 'admission', { ...strip(a), bed: from, bed_set_at: at });
          bedToOtLists(a.id, from);
        }
      }
      put(au.id, 'audit', { ...strip(au), undone: true });
    }
  }

  route('POST', '/api/surgerydates/repair', EDITORS, () => {
    undoBedFixes();
    let fixed = 0;
    const t = today(), keys = ['surgery_date', 'surgery_date2', 'surgery_date3'];
    for (const a0 of all('admission')) {
      if (a0.discharge_date) continue;
      linkOtEntries(a0.id);
      const a = get(a0.id);
      if (!a || a.surgery_manual) continue;
      const u = (a.ip_no || '').toLowerCase(), have = keys.map((k) => a[k]).filter(Boolean);
      const days = new Set();
      for (const e of all('otentry')) {
        if (e.cancelled || e.case_cancelled || !(e.scrub || []).length) continue;
        const l = get(e.list_id);
        if (!l || !l.date || l.date > t) continue;
        const day = e.op_date || l.date;
        const mine = e.admission_id === a.id || (!e.admission_id && u && sameUhid(e.uhid, a.ip_no) && (!a.admit_date || day >= a.admit_date));
        if (mine) days.add(day);
      }
      const missing = [...days].filter((d) => !have.includes(d));
      if (!missing.length || have.length >= 3) continue;
      const sorted = [...new Set([...have, ...missing])].sort().slice(-3);
      put(a.id, 'admission', { ...strip(a), ...Object.fromEntries(keys.map((k, i) => [k, sorted[i] || null])), updated_at: stamp() });
      audit('surgery date from scrub team', `${a.name} ${missing.join(', ')}`);
      fixed++;
    }
    return { fixed };
  });
  route('POST', '/api/otentries/dedupe', EDITORS, () => {
    let n = 0;
    for (const e of all('otentry')) if (!e.cancelled && !e.case_cancelled && (e.scrub || []).length && get(e.id)) n += dropDuplicateEntries(get(e.id));
    return { removed: n };
  });
  route('PUT', '/api/otentries/:id/scrub', ANY, ({ body, params: p }) => {
    const e = getEntry(p.id);
    const scrub = (Array.isArray(body.scrub) ? body.scrub : []).map((x) => str(x, 60)).filter((x, i, l) => x && l.indexOf(x) === i).slice(0, 10);
    const done = body.done != null ? str(body.done, 300) : (e.done || '');
    const l0 = get(e.list_id);
    // Scrub team after the OT day: the date of surgery is asked for and POD counts from it (Nidhi, 2026-11-18).
    let opDate = body.op_date !== undefined ? (isDate(body.op_date) ? body.op_date : null) : (e.op_date || null);
    if (opDate && l0 && opDate === l0.date) opDate = null;
    if (opDate && opDate > today()) throw new HttpError(400, 'The date of surgery cannot be after today');
    if (scrub.length && l0 && l0.date < today() && !opDate && body.op_date === undefined) throw new HttpError(400, 'The OT day is over: enter the date of surgery with the scrub team');
    const oldDay = e.op_date || (l0 && l0.date);
    // The OT list shows the bed the patient is in now (shifted that morning, for example); saving the team never puts back an older bed (Nidhi, 2026-11-18).
    put(e.id, 'otentry', { ...strip(e), scrub, done, op_date: opDate, bed: l0 ? liveBed(e, l0) : e.bed, updated_by: currentUser.id, updated_at: stamp() });
    touchOtList(e.list_id, `set the scrub team for ${e.name}`);
    // A scrub team means the operation happened: that list's day becomes a surgery date for an admitted patient (POD counts from it).
    const l = get(e.list_id);
    let surgery = null;
    if (e.case_cancelled && scrub.length) throw new HttpError(400, 'This case was marked cancelled. Undo that first.');
    // Only a scrub team counts as operated: the procedure done then goes to the register, Rounds and the Logbook.
    if (!e.cancelled && l && l.date <= today()) {
      const linked = e.admission_id && get(e.admission_id);
      const a = (linked && !linked.discharge_date ? linked : null) || (e.uhid && all('admission').find((x) => !x.discharge_date && sameUhid(x.ip_no, e.uhid))) || linked;
      // Linked to the patient's current stay; the bed written on the OT list stays as it was (Nidhi, 2026-11-18).
      if (a && !a.discharge_date && e.admission_id !== a.id) put(e.id, 'otentry', { ...strip(get(e.id)), admission_id: a.id });
      if (a && scrub.length) {
        const ops = scrubbedEntries(a.id), latest = !ops.length || ops[ops.length - 1].id === e.id;
        // The pop-up and Rounds show the same Procedure done: one operation replaces it, a later one is added after the earlier.
        if (latest && ops.length <= 1 && done) put(a.id, 'admission', { ...strip(get(a.id)), procedure_done: done, updated_at: stamp() });
        else noteProcedure(get(a.id), done, e.done || '');
        const day = opDate || l.date;
        // The date of surgery changed: the old day stops being a surgery date.
        if ((e.scrub || []).length && oldDay && oldDay !== day) {
          const keys = ['surgery_date', 'surgery_date2', 'surgery_date3'], cur = get(a.id);
          const left = keys.map((k) => cur[k]).filter((d) => d && d !== oldDay).sort();
          put(a.id, 'admission', { ...strip(cur), ...Object.fromEntries(keys.map((k, i) => [k, left[i] || null])), updated_at: stamp() });
        }
        surgery = surgeryFromOtList(get(a.id), day, true);
      }
      // Team cleared: that day is no longer a surgery date.
      else if (a && !scrub.length && (e.scrub || []).length) {
        const keys = ['surgery_date', 'surgery_date2', 'surgery_date3'], cur = get(a.id);
        const left = keys.map((k) => cur[k]).filter((d) => d && d !== oldDay).sort();
        put(a.id, 'admission', { ...strip(cur), ...Object.fromEntries(keys.map((k, i) => [k, left[i] || null])), updated_at: stamp() });
      }
    }
    const removed = scrub.length ? dropDuplicateEntries(get(e.id)) : 0;
    return { ok: true, surgery, removed };
  });

  // Case cancelled on the day (not operated): the patient stays on the list, greyed, for the record. undo:true brings it back.
  route('PUT', '/api/otentries/:id/casecancel', ANY, ({ body, params: p }) => {
    const e = getEntry(p.id);
    const next = { ...strip(e), updated_by: currentUser.id, updated_at: stamp() };
    if (body.undo) delete next.case_cancelled;
    else { next.case_cancelled = { reason: str(body.reason, 300), by: currentUser.id, at: stamp() }; next.scrub = []; }
    put(e.id, 'otentry', next);
    touchOtList(e.list_id, body.undo ? `restored ${e.name} (case cancelled undone)` : `marked ${e.name}'s case cancelled`);
    return { ok: true };
  });

  // Duty roster: one record per day (WIC, ICU, SR on call, consultant on call, OT 11/14, OT 12/15, SR Assist), as initials or names.
  const ROSTER_KEYS = ['wic', 'icu', 'call', 'cons_call', 'ot1', 'ot2', 'assist', 'opd', 'opd1', 'opd2', 'opd3', 'opd4', 'opd5'];
  // Class schedule by weekday (mon … sun), shown as a line above the roster (Nidhi, 2026-11-13).
  const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const classSchedule = () => { const r = get('setting:class_schedule'); return (r && r.value && typeof r.value === 'object') ? r.value : {}; };
  const classOn = (date) => classSchedule()[WEEKDAYS[new Date(date + 'T12:00:00').getDay()]] || '';
  route('PUT', '/api/classes', EDITORS, ({ body }) => {
    const v = { ...classSchedule() };
    for (const d of WEEKDAYS) if (body[d] !== undefined) v[d] = str(body[d], 300);
    put('setting:class_schedule', 'setting', { value: v });
    audit('edit class schedule', '');
    return { ok: true };
  });
  route('GET', '/api/classes', ANY, () => classSchedule());
  const rosterNames = () => { const r = get('setting:roster_names'); return (r && r.value && typeof r.value === 'object') ? r.value : {}; };
  route('GET', '/api/roster/:date', ANY, ({ params: p }) => {
    if (!isDate(p.date)) throw new HttpError(400, 'Bad date');
    const r = get('roster:' + p.date);
    return { day: r ? { ...strip(r), edited_by: r.edited_by ? userName(r.edited_by) : '' } : null, names: rosterNames(), class: classOn(p.date) };
  });
  route('GET', '/api/rostermonth/:month', ANY, ({ params: p }) => {
    if (!/^\d{4}-\d{2}$/.test(p.month)) throw new HttpError(400, 'Bad month');
    const days = all('roster').filter((r) => (r.date || '').slice(0, 7) === p.month).map((r) => strip(r, 'edited_by', 'edited_at')).sort((a, b) => (a.date < b.date ? -1 : 1));
    return { days, names: rosterNames() };
  });
  route('PUT', '/api/roster/:date', EDITORS, ({ body, params: p }) => {
    if (!isDate(p.date)) throw new HttpError(400, 'Bad date');
    const old = get('roster:' + p.date);
    const next = { ...(old ? strip(old) : {}), date: p.date, edited_by: currentUser.id, edited_at: stamp() };
    for (const k of ROSTER_KEYS) if (body[k] !== undefined) next[k] = str(body[k], 80);
    put('roster:' + p.date, 'roster', next);
    audit('edit duty roster', p.date);
    return { ok: true };
  });
  route('POST', '/api/roster/import', ADMIN, ({ body }) => {
    const days = Array.isArray(body.days) ? body.days : [];
    let n = 0;
    for (const d of days) {
      if (!isDate(d.date)) continue;
      // Only the duties in the file are replaced, so a consultant-only file keeps the SR names already imported.
      const old = get('roster:' + d.date);
      const rec = { ...(old ? strip(old) : {}), date: d.date, imported_at: stamp() };
      for (const k of ROSTER_KEYS) if (d[k] !== undefined) rec[k] = str(d[k], 80);
      put('roster:' + d.date, 'roster', rec); n++;
    }
    const names = { ...rosterNames() };
    for (const [k, v] of Object.entries(body.names || {})) { const i = str(k, 6).toUpperCase(), nm = str(v, 80); if (i && nm) names[i] = nm; }
    put('setting:roster_names', 'setting', { value: names });
    if (body.classes && typeof body.classes === 'object') {
      const v = { ...classSchedule() };
      for (const d of WEEKDAYS) if (body.classes[d] !== undefined) v[d] = str(body.classes[d], 300);
      put('setting:class_schedule', 'setting', { value: v });
    }
    audit('import duty roster', `${n} days`);
    return { days: n };
  });

  // ---------- Census: monthly figures for 6A, 6B and 6C (ICU) ----------
  const CENSUS_WARDS = ['6A', '6B', '6C'];
  const wardOfBed = (bed) => (bed || '').split('/')[0].toUpperCase();
  function monthDays(m) {
    const out = [], end = today();
    for (let d = m + '-01'; d.slice(0, 7) === m && d <= end; d = shiftDate(d, 1)) out.push(d);
    return out;
  }
  function censusMonth(m, full) {
    const days = monthDays(m), inM = (d) => !!d && d.slice(0, 7) === m;
    const adms = all('admission'), moves = all('move');
    const pt = (a, d) => ({ id: a.id, name: a.name, uhid: a.ip_no || '', age: a.age, sex: a.sex, bed: bedOnDate(a, d, moves), unit: a.unit, diagnosis: a.diagnosis, procedure: a.procedure_done, admit_date: a.admit_date, discharge_date: a.discharge_date, outcome: a.discharge_date ? a.outcome || 'Discharged' : '' });
    const case_ = (e, l) => ({ id: e.admission_id || '', name: e.name, uhid: e.uhid || '', age: e.age, sex: e.sex, bed: e.bed, unit: e.consultant || l.surgeon || '', diagnosis: e.diagnosis, procedure: e.done || e.surgery, date: l.date, ot: 'OT ' + l.ot, reason: (e.case_cancelled && e.case_cancelled.reason) || '' });
    const beds = {}; for (const sec of getBedSections()) for (const b of sec.beds) { const w = wardOfBed(b); beds[w] = (beds[w] || 0) + 1; }
    const blank = () => ({ beds: 0, admissions: 0, discharges: 0, operated: 0, outcomes: {}, lists: { admitted: [], discharged: [], operated: [] }, byUnit: {}, stays: [], occupancy: days.map(() => 0), admitsByDay: days.map(() => 0), dischByDay: days.map(() => 0) });
    const W = Object.fromEntries(CENSUS_WARDS.map((w) => [w, { ...blank(), beds: beds[w] || 0 }]));
    for (const a of adms) {
      if (inM(a.admit_date)) {
        const w = W[wardOfBed(bedOnDate(a, a.admit_date, moves))];
        if (w) { w.admissions++; if (full) w.lists.admitted.push(pt(a, a.admit_date)); w.admitsByDay[days.indexOf(a.admit_date)] += days.includes(a.admit_date) ? 1 : 0; const u = a.unit || '—'; w.byUnit[u] = (w.byUnit[u] || 0) + 1; }
      }
      if (inM(a.discharge_date)) {
        const w = W[wardOfBed(bedOnDate(a, a.discharge_date, moves))];
        if (w) {
          w.discharges++; const o = a.outcome || 'Discharged'; w.outcomes[o] = (w.outcomes[o] || 0) + 1;
          if (full) w.lists.discharged.push(pt(a, a.discharge_date));
          const i = days.indexOf(a.discharge_date); if (i >= 0) w.dischByDay[i]++;
          if (a.admit_date) w.stays.push(Math.max(0, Math.round((new Date(a.discharge_date) - new Date(a.admit_date)) / 864e5)));
        }
      }
      if (full) days.forEach((d, i) => {
        if ((a.admit_date && a.admit_date > d) || (a.discharge_date && a.discharge_date <= d)) return;
        const w = W[wardOfBed(bedOnDate(a, d, moves))]; if (w) w.occupancy[i]++;
      });
    }
    // Operations: OT list entries this month that were not shifted or cancelled and have a scrub team.
    const lists = new Map(all('otlist').filter((l) => inM(l.date)).map((l) => [l.id, l]));
    const ot = { cases: 0, planned: 0, cancelled: 0, patients: 0, daycare: 0, daycareConverted: 0, byOt: {}, byConsultant: {}, perDay: days.map(() => 0), lists: { operated: [], cancelled: [], daycare: [], converted: [] } };
    const seen = new Set();
    for (const e of all('otentry')) {
      const l = lists.get(e.list_id);
      if (!l || e.cancelled) continue;
      ot.planned++;
      if (e.case_cancelled) { ot.cancelled++; if (full) ot.lists.cancelled.push(case_(e, l)); continue; }
      if (!(e.scrub || []).length) continue;
      ot.cases++; const c = full && case_(e, l); if (c) ot.lists.operated.push(c);
      seen.add((e.uhid || e.name || e.id).toLowerCase());
      ot.byOt['OT ' + l.ot] = (ot.byOt['OT ' + l.ot] || 0) + 1;
      for (const c of (e.consultant || l.surgeon || '—').split('/')) { const k = c.trim() || '—'; ot.byConsultant[k] = (ot.byConsultant[k] || 0) + 1; }
      const i = days.indexOf(l.date); if (i >= 0) ot.perDay[i]++;
      if (isDayCare(e.bed) || e.from_daycare) { ot.daycare++; if (c) ot.lists.daycare.push(c); if (e.from_daycare) { ot.daycareConverted++; if (c) ot.lists.converted.push(c); } }
      const a = e.admission_id && get(e.admission_id);
      const w = a && W[wardOfBed(bedOnDate(a, l.date, moves))]; if (w) { w.operated++; if (c) w.lists.operated.push(c); }
    }
    ot.patients = seen.size;
    for (const w of Object.values(W)) {
      w.avgStay = w.stays.length ? +(w.stays.reduce((x, y) => x + y, 0) / w.stays.length).toFixed(1) : null;
      w.avgOccupied = days.length && full ? +(w.occupancy.reduce((x, y) => x + y, 0) / days.length).toFixed(1) : null;
      w.occupancyPct = w.beds && w.avgOccupied != null ? Math.round((w.avgOccupied / w.beds) * 100) : null;
      delete w.stays;
    }
    return { month: m, days, wards: W, ot };
  }
  route('GET', '/api/monthly', ANY, ({ query }) => {
    const m = /^\d{4}-\d{2}$/.test(query.month || '') ? query.month : today().slice(0, 7);
    const out = censusMonth(m, true);
    return out;
  });

  // Logbook outcome: from the admission (Discharged / Death / Transferred / LAMA / Referred), "Admitted" while still in a bed.
  // Day care (MCH2/PAR) with no admission counts as Discharged; once admitted to a ward, that stay's outcome counts (Nidhi, 2026-11-10).
  function logOutcome(a, e) {
    if (a) {
      if (!a.discharge_date) return getIcuBeds().includes(a.bed) ? 'Admitted in ICU' : 'Admitted in ward';
      return { Expired: 'Death', 'Transferred to other unit': 'Transferred' }[a.outcome] || a.outcome || 'Discharged';
    }
    if (e && isDayCare(e.bed)) return 'Discharged';
    return '';
  }
  route('GET', '/api/otlog', ANY, ({ query }) => {
    const who = str(query.who, 60).toLowerCase();
    if (!who) return [];
    // Only admins can read other people's logbooks.
    if (currentUser.role !== 'admin' && currentUser.initials && who !== currentUser.initials.toLowerCase()) throw new HttpError(403, 'You can see only your own logbook');
    const rows = [];
    // From the scrub team on each OT list entry…
    for (const e of all('otentry')) {
      const i = e.cancelled || e.case_cancelled ? -1 : (e.scrub || []).findIndex((x) => x.toLowerCase() === who);
      const l = i >= 0 && get(e.list_id);
      if (!l) continue;
      const a = e.admission_id && get(e.admission_id);
      rows.push({ id: e.id, list_id: l.id, admission_id: a ? a.id : '', date: e.op_date || l.date, ot: l.ot, name: e.name, uhid: e.uhid, age: e.age, dob: a && a.dob, sex: e.sex, diagnosis: e.diagnosis, surgery: e.done || e.surgery, role: i + 1, team: e.scrub,
        cr_no: (a && (a.cr_no || (a.clinical && a.clinical.cr_no))) || e.cr_no || '', outcome: logOutcome(a, e) });
    }
    // …and any posted with findings from Rounds earlier.
    for (const o of all('ot')) {
      const i = (o.scrub || []).findIndex((x) => x.toLowerCase() === who);
      const a = i >= 0 && get(o.admission_id);
      if (!a) continue;
      rows.push({ id: o.id, admission_id: a.id, date: o.day || o.at.slice(0, 10), name: a.name, uhid: a.ip_no, age: a.age, dob: a.dob, sex: a.sex, diagnosis: a.diagnosis, surgery: o.surgery || a.procedure_done, role: i + 1, team: o.scrub,
        cr_no: a.cr_no || (a.clinical && a.clinical.cr_no) || '', outcome: logOutcome(a, null) });
    }
    return rows.sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
  });
  // Everyone who has scrubbed in so far, with how many operations each.
  route('GET', '/api/otpeople', ANY, () => {
    const n = {};
    for (const o of [...all('otentry').filter((e) => !e.cancelled && !e.case_cancelled), ...all('ot')]) for (const x of o.scrub || []) n[x] = (n[x] || 0) + 1;
    return n;
  });
  route('POST', '/api/otentries/:id/move', ANY, ({ body, params: p }) => {
    const e = getEntry(p.id);
    const list = otEntries(e.list_id).filter((x) => !x.cancelled);
    const i = list.findIndex((x) => x.id === e.id), j = i + (body.dir === 'up' ? -1 : 1);
    if (j < 0 || j >= list.length) return { ok: true };
    list.forEach((x, k) => { x.order = k + 1; });
    [list[i].order, list[j].order] = [list[j].order, list[i].order];
    for (const x of list) put(x.id, 'otentry', strip(x));
    touchOtList(e.list_id, `moved ${e.name} ${body.dir === 'up' ? 'up' : 'down'}`);
    return { ok: true };
  });
  route('DELETE', '/api/otentries/:id', ANY, ({ params: p }) => {
    const e = getEntry(p.id);
    put(e.id, 'otentry', null);
    touchOtList(e.list_id, `removed ${e.name}`);
    audit('remove from OT list', e.name);
    return { ok: true };
  });

  // Patients discharged more than a year ago, with their rounds, notes, OT findings and bed moves.
  // OT lists stay, so the OT Log keeps every operation.
  route('GET', '/api/archive/plan', ADMIN, () => {
    const cutoff = shiftDate(today(), -365);
    const old = all('admission').filter((a) => a.discharge_date && a.discharge_date < cutoff);
    const ids = new Set(old.map((a) => a.id));
    const related = [...all('round'), ...all('note'), ...all('ot'), ...all('move'), ...all('inv'), ...all('otnote'), ...all('pnote'), ...all('med'), ...all('dsum'), ...all('ix'), ...all('preop'), ...all('workup')].filter((r) => ids.has(r.admission_id)).map((r) => r.id);
    return { cutoff, patients: old.length, ids: [...ids, ...related] };
  });

  route('GET', '/api/audit', ADMIN, () => all('audit').sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 500).map((a) => ({ ...a, name: userName(a.user_id) })));

  // A full, unencrypted copy of the ward's data saved as a file on this device.
  route('POST', '/api/export-logged', ADMIN, () => { audit('export all data', 'JSON'); return { ok: true }; });
  route('GET', '/api/export', ADMIN, () => ({ exported_at: stamp(), records: [...R.values()].filter((r) => r.data).map(({ id, type, data, ts }) => ({ id, type, data, ts })) }));

  async function handle(method, url, body) {
    const u = new URL(url, 'http://local');
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = u.pathname.match(r.re);
      if (!m) continue;
      if (r.roles !== PUBLIC) {
        if (!currentUser) throw new HttpError(401, 'Please sign in');
        const fresh = get(currentUser.id);
        if (!fresh || !fresh.active) { currentUser = null; throw new HttpError(401, 'Your account has been turned off'); }
        currentUser.role = fresh.role;
        if (r.roles && !r.roles.includes(currentUser.role)) throw new HttpError(403, "Your role can't do this");
      }
      const p = {};
      r.keys.forEach((k, i) => (p[k] = decodeURIComponent(m[i + 1])));
      try {
        const out = await r.handler({ body: body || {}, params: p, query: Object.fromEntries(u.searchParams) });
        await commit();
        return out;
      } catch (e) { pending.length = 0; await load(); throw e; }
    }
    throw new HttpError(404, 'Not found');
  }

  return { upgrade, load, wipe, getMeta, setMeta, handle, restoreSession, applyRemote, dirtyRecords, markClean, dropLocal, allIds, onChange: (f) => listeners.add(f), HttpError };
})();
