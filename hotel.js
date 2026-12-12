#!/usr/bin/env node
/*
  Hotel Runner - "Run the hotel for a day"
  Node.js 18 or newer (uses built-in fetch). No npm packages needed.

  Commands:
    node hotel.js                 start fresh (start the day on the web page first)
    node hotel.js resume          restart after a crash without replying twice
    node hotel.js peek            print raw API data, to check the field names
    node hotel.js aitest          check that your AI key works
    node hotel.js block 201 304   block rooms (guests moved, rooms cleaned)
    node hotel.js unblock         use all rooms again
    node hotel.js call METHOD PATH [key=value ...]   call the API by hand, e.g.
        node hotel.js call GET /rooms
        node hotel.js call POST /clean room=304
        node hotel.js call POST /assign booking_id=B12 room=101

  Live control while running: edit control.json (it is re-read every round)
    blocked_rooms : rooms not to use; guests in them are moved out
    cleaners      : how many cleaners are working (default 2)
    paused        : true = stop taking actions (still reads events)
*/
"use strict";
const fs = require("fs");
const path = require("path");

// ===================== 1. Settings =====================
loadDotEnv();
const BASE = process.env.HOTEL_BASE || "https://ai-interview.azzurrohotels.com:3007/api/hotel/v1";
const KEY = process.env.HOTEL_KEY || "";
const GEMINI_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const GEMINI_KEY_2 = process.env.GEMINI_API_KEY_2 || "";          // a second Gemini key (use a different project)
// Main AI: any OpenAI-style service (Grok, DeepSeek, OpenRouter, Groq, OpenAI...)
const AI_BASE_URL = (process.env.AI_BASE_URL || "").replace(/\/+$/, "");
const AI_KEY = process.env.AI_API_KEY || "";
const AI_MODEL = process.env.AI_MODEL || "";
// Order: the OpenAI-style service (e.g. Grok) first, then Gemini. If one fails, the next one is tried.
const PROVIDERS = [];
if (AI_BASE_URL && AI_KEY && AI_MODEL) PROVIDERS.push({ kind: "openai", name: `${AI_MODEL} (${AI_BASE_URL.replace(/^https?:\/\//, "").split("/")[0]})`, fails: 0, restUntil: 0 });
if (GEMINI_KEY) PROVIDERS.push({ kind: "gemini", name: GEMINI_MODEL, key: GEMINI_KEY, fails: 0, restUntil: 0 });
if (GEMINI_KEY_2) PROVIDERS.push({ kind: "gemini", name: GEMINI_MODEL + " (key 2)", key: GEMINI_KEY_2, fails: 0, restUntil: 0 });
const AI_ON = PROVIDERS.length > 0;
const AI_NAME = AI_ON ? PROVIDERS.map((x) => x.name).join(" -> backup ") : "off (keyword rules)";
const TICK_MS = 2000;        // real time between rounds
const LOOKAHEAD_MIN = 120;   // give rooms to guests arriving within 2 hotel hours
const FILES = {
  control: path.join(__dirname, "control.json"),
  state: path.join(__dirname, "state.json"),
  log: path.join(__dirname, "run-log.txt"),
  notices: path.join(__dirname, "notices.log"),
};
const TOPICS = ["room_problem", "noise", "late_arrival", "early_checkin", "refund", "lost_property", "safety", "question"];
const SIZE = { single: 1, double: 2, family: 3 };

// ===================== 2. What the program remembers =====================
let hotelTime = "";
let rooms = [];                    // latest GET /rooms
const bookings = new Map();        // booking_id (string) -> booking + our own flags
const dirtySince = new Map();      // room -> hotel minute first seen dirty
const cleaning = new Map();        // room -> hotel minute a cleaner was sent
const repairQueue = [];            // { room, safety, since }
let repairJob = null;              // { room, at }
let failedReplies = [];            // messages to try again
let handledMessages = new Set();
let eventCursor = 0;
const seenEvents = new Set();      // the old system can send the same event twice
let replaying = false;
let lastBookingsRefresh = -999;
let control = { blocked_rooms: [], cleaners: 2, paused: false };

// ===================== 3. Small helpers =====================
function loadDotEnv() {
  const f = path.join(__dirname, ".env");
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function log(...parts) {
  const line = `[${hotelTime || "--:--"}] ` + parts.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  console.log(line);
  fs.appendFileSync(FILES.log, line + "\n");
}
function toMin(t) {               // "14:30", "7:35pm", "11pm", "...T14:30:00" -> minutes since midnight
  if (t == null || t === "") return null;
  if (typeof t === "number") return t;
  const s = String(t).toLowerCase();
  let m = s.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/) || s.match(/(\d{1,2})()\s*(am|pm)/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  return h * 60 + min;
}
const nowMin = () => toMin(hotelTime) ?? 0;
const num = (x) => (x == null || x === "" ? null : Number(x));
const isTrue = (v) => v === true || v === 1 || /^(true|yes|1)$/i.test(String(v ?? ""));
const sizeOfType = (t) => SIZE[String(t || "").toLowerCase()] || 0;
const roomSize = (r) => sizeOfType(r.type) || [0, 1, 1, 2, 2, 3][r.room % 10] || 1;
const floorOf = (r) => num(r.floor) ?? Math.floor(r.room / 100);
const roomByNo = (n) => rooms.find((r) => r.room === Number(n));
const rawRoom = (n) => roomByNo(n)?._raw ?? n;
const isBlocked = (n) => (control.blocked_rooms || []).map(Number).includes(Number(n));
const getB = (id) => bookings.get(String(id));
const guestName = (b) => (b.guest && typeof b.guest === "object" ? b.guest.name : b.guest);
function occupantKey(r) {
  const o = r.occupied_by;
  if (o == null || o === "" || o === false) return null;
  return typeof o === "object" ? String(o.booking_id ?? o.guest ?? o.name ?? JSON.stringify(o)) : String(o);
}
function asList(res, key) {
  if (Array.isArray(res)) return res;
  if (res && Array.isArray(res[key])) return res[key];
  if (res && Array.isArray(res.data)) return res.data;
  return [];
}
function isGone(b) {
  return b.cancelled || b.checkedOut || /cancel|checked.?out|no.?show|departed/i.test(b.status || "");
}
function isStaying(b) {
  return !isGone(b) && (b.arrived || /^(arrived|in.?house|staying|checked.?in)$/i.test(b.status || ""));
}
function isFinished(st) {
  return st && (st.finished === true || st.day_finished === true || st.done === true ||
    /^(finished|ended|over|completed?)$/i.test(String(st.status || st.state || "")));
}

// ===================== 4. API: max 5 requests a second, gentle retries =====================
let lastCall = 0;
async function api(method, p, body) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const wait = lastCall + 250 - Date.now();      // 4 a second, safely under the limit
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    try {
      const res = await fetch(BASE + p, {
        method,
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch { data = { raw: text }; }
      if (data && data.hotel_time) hotelTime = data.hotel_time;
      if (res.ok) return data;
      if (res.status === 429 || res.status >= 500) { await sleep(1000 * attempt); continue; }
      log(`API ${method} ${p} failed (${res.status}):`, data);
      return { error: true, status: res.status, detail: data };
    } catch (e) {
      log(`API ${method} ${p} network problem (try ${attempt}): ${e.message}`);
      await sleep(1000 * attempt);
    }
  }
  return { error: true, status: 0 };
}

// ===================== 5. Optional AI (Gemini) =====================
function parseJSON(txt) {
  if (!txt) return null;
  try { return JSON.parse(txt); } catch {}
  const m = String(txt).match(/\{[\s\S]*\}/);          // AI sometimes wraps JSON in text or ```json fences
  try { return m ? JSON.parse(m[0]) : null; } catch { return null; }
}

async function callProvider(pv, prompt) {
  let txt;
  if (pv.kind === "openai") {
    const res = await fetch(`${AI_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AI_KEY}` },
      body: JSON.stringify({
        model: AI_MODEL,
        temperature: 0.2,
        messages: [
          { role: "system", content: "You answer with one JSON object only. No other text." },
          { role: "user", content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(j).slice(0, 200)}`);
    txt = j.choices?.[0]?.message?.content;
  } else {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": pv.key },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
      }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(j).slice(0, 200)}`);
    txt = j.candidates?.[0]?.content?.parts?.[0]?.text;
  }
  const out = parseJSON(txt);
  if (!out) throw new Error("answer was not JSON");
  return out;
}

// Try Grok (or other OpenAI-style service) first, then Gemini. A provider that fails 2 times in a row rests for 5 minutes.
async function askAI(prompt) {
  for (const pv of PROVIDERS) {
    if (Date.now() < pv.restUntil) continue;
    try {
      const out = await callProvider(pv, prompt);
      pv.fails = 0;
      return out;
    } catch (e) {
      pv.fails++;
      log(`AI ${pv.name} failed: ${e.message.slice(0, 120)}`);
      if (pv.fails >= 2) { pv.restUntil = Date.now() + 5 * 60 * 1000; log(`AI ${pv.name} rests for 5 minutes`); }
    }
  }
  return null;                                   // no AI worked: keyword rules are used
}

// ===================== 6. Rooms and bookings =====================
async function refreshRooms() {
  const list = asList(await api("GET", "/rooms"), "rooms");
  if (!list.length) return;
  rooms = list.map((r) => ({ ...r, _raw: r.room, room: Number(r.room) }));
  const t = nowMin();
  for (const r of rooms) {
    if (r.clean) { dirtySince.delete(r.room); if (!r.cleaner_inside) cleaning.delete(r.room); }
    else if (!dirtySince.has(r.room)) dirtySince.set(r.room, t);
  }
}

function addBooking(raw) {
  const nb = { ...raw, _rawId: raw.booking_id, booking_id: String(raw.booking_id), room: num(raw.room) };
  if (nb.arrival_time == null && nb.checkout_due != null) nb.arrived = true; // already in the hotel
  nb.prefsPending = true;
  bookings.set(nb.booking_id, nb);
  return nb;
}

async function refreshBookings() {   // report can be an hour old: only fill gaps. It comes in pages.
  let pages = 1;
  for (let p = 1; p <= pages && p <= 10; p++) {
    const res = await api("GET", p === 1 ? "/bookings" : `/bookings?page=${p}`);
    if (res.error || !Array.isArray(res.bookings)) break;
    if (p > 1 && res.page != null && Number(res.page) !== p) { log("Bookings: page parameter not accepted"); break; }
    pages = Number(res.pages) || 1;
    for (const b of res.bookings) {
      if (b.booking_id == null) continue;
      const old = getB(b.booking_id);
      if (!old) { addBooking(b); continue; }
      for (const [k, v] of Object.entries(b)) if (old[k] == null || old[k] === "") old[k] = k === "room" ? num(v) : v;
    }
  }
  lastBookingsRefresh = nowMin();
}

function findGuestRoom(b) {
  return rooms.find((r) => {
    const o = occupantKey(r);
    return o && (o === b.booking_id || o === String(b._rawId) || (guestName(b) && o === String(guestName(b))));
  });
}

// Comments: does the guest's comment change which room suits them?
const FLOOR_WORD = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4, top: 4 };
const floorNum = (w) => (/^\d$/.test(w) ? Number(w) : FLOOR_WORD[w] || null);

function commentRules(text, b) {
  const t = text.toLowerCase();
  const p = {};
  const booked = sizeOfType(b && b.room_type) || 1;
  if (/wheelchair|ground floor|lowest floor|floor 1\b|no stairs|can'?t (do|climb|manage|use) (the )?stairs|step.?free|mobility|crutch|walking frame|walker/.test(t)) p.floor = 1;
  if (/(high|top|upper|highest) floor|a view|street noise|noisy street/.test(t)) p.preferHigh = true;
  // "floor 3 or higher", "third floor or above"
  const fl = t.match(/floor\s*(\d)\s*(?:or|and)\s*(?:higher|above|up)/) || t.match(/(\d(?:st|nd|rd|th)?|first|second|third|fourth)\s*floor\s*(?:or|and)\s*(?:higher|above|up)/);
  if (fl) p.minFloor = floorNum(fl[1].replace(/(st|nd|rd|th)$/, "")) || floorNum(fl[1]);
  // "nothing above the second floor", "no higher than floor 2", "floor 2 or lower", "scared of heights"
  const mx = t.match(/(?:nothing|not|no(?:thing)?|nowhere)\s+(?:above|higher than|over)\s+(?:the\s+)?(?:floor\s*)?(\d|first|second|third|fourth)(?:st|nd|rd|th)?/) ||
    t.match(/(?:floor\s*)?(\d|first|second|third)(?:st|nd|rd|th)?(?:\s*floor)?\s*(?:or|and)\s*(?:lower|below|down)/) ||
    t.match(/(?:max(?:imum)?|at most|up to)\s+(?:the\s+)?(?:floor\s*)?(\d|first|second|third)(?:st|nd|rd|th)?/);
  if (mx && floorNum(mx[1])) p.maxFloor = floorNum(mx[1]);
  else if (/(scared|afraid|fear|terrified) of heights|vertigo|low floor|lower floor/.test(t)) p.maxFloor = 2;
  if (/family room|extra bed|three beds|3 beds/.test(t)) p.minSize = 3;
  else if (/double (bed|room)|two beds|twin beds/.test(t)) p.minSize = 2;
  if (/bigger (bed|room)|larger (bed|room)|more space|more room|joining me|(sister|brother|friend|wife|husband|partner|mother|mum|mom|father|dad|son|daughter|child|kid|baby|colleague)[^.]{0,25}(joining|coming|with me|too)|extra (person|guest)|two of us|three of us/.test(t)) {
    p.minSize = Math.max(p.minSize || 0, Math.min(3, booked + 1));   // one size up from what they booked
  }
  const want = t.match(/room\s*(\d{3})/);
  if (want) p.wantRoom = Number(want[1]);
  return p;
}

async function readComment(b) {
  b.prefsPending = false;
  b.prefs = {};
  const text = String(b.comment || "").trim();
  if (!text) return;
  let p = commentRules(text, b);
  const ai = await askAI(
`A hotel guest wrote this comment on their booking:
"""${text}"""
Booking: room_type=${b.room_type}, children=${b.children}, step_free=${b.step_free}.
Hotel: 20 rooms on floors 1-4 (room 304 is on floor 3). Rooms ending in 1-2 are single, 3-4 double, 5 family. Only floor 1 is step-free.
Return JSON only: {"min_room_type": "single"|"double"|"family"|null, "must_be_floor": 1|2|3|4|null, "min_floor": 1|2|3|4|null, "max_floor": 1|2|3|4|null, "prefer_high_floor": true|false, "wanted_room": number|null}
Set a value only if the comment really affects which room suits the guest. Anyone who cannot use stairs or uses a wheelchair must be on floor 1. If more people are coming or they need a bigger bed or room, set min_room_type to the next size up from what they booked (single -> double -> family). "Floor 3 or higher" means min_floor 3. "Nothing above the second floor" or "scared of heights" means max_floor 2 (or the floor they name).`);
  if (ai) {                                    // AI and keyword rules together: keep the stronger need
    const f = num(ai.must_be_floor), mf = num(ai.min_floor);
    // Sanity check: the AI can be wrong. A strict "must be on floor N" is only accepted when the comment
    // really says so (a mobility/stairs cue for floor 1, or the floor number itself for other floors).
    const lc = text.toLowerCase();
    const mobilityCue = /wheelchair|stairs|walk|mobility|disab|elderly|knee|hip|crutch|cane|step.?free|lift|elevator|ground|lowest|first floor|floor 1\b|can'?t (climb|manage)|unable/.test(lc);
    const floorNamed = f >= 2 && (new RegExp(`(floor\\s*${f}\\b|${f}(st|nd|rd|th)\\s*floor|${["", "first", "second", "third", "fourth"][f]}\\s*floor)`)).test(lc);
    if ((f === 1 && mobilityCue) || floorNamed) p.floor = f;
    else if (f >= 1 && f <= 4) log(`Ignored AI floor ${f} for ${b.booking_id}: the comment does not ask for it`);
    if (mf >= 1 && mf <= 4) p.minFloor = Math.max(p.minFloor || 0, mf);
    const xf = num(ai.max_floor);
    if (xf >= 1 && xf <= 4) p.maxFloor = p.maxFloor ? Math.min(p.maxFloor, xf) : xf;
    p.minSize = Math.max(p.minSize || 0, sizeOfType(ai.min_room_type));
    if (ai.prefer_high_floor) p.preferHigh = true;
    if (num(ai.wanted_room)) p.wantRoom = num(ai.wanted_room);
  }
  b.prefs = p;
  if (Object.values(p).some(Boolean)) log(`Comment on ${b.booking_id}: "${text}" ->`, p);
}

const neededSize = (b) => Math.max(sizeOfType(b.room_type) || 1, b.prefs?.minSize || 0);

// Notice rule (set in control.json): guests with children must stay on floors 1..children_max_floor (broken lift)
const childLimit = () => Number(control.children_max_floor) || 0;
const breaksChildRule = (b, r) => childLimit() > 0 && Number(b.children) > 0 && !!r && floorOf(r) > childLimit();

function suits(b, r) {                      // the hard rules
  if (isBlocked(r.room)) return false;
  if (breaksChildRule(b, r)) return false;
  if (roomSize(r) < neededSize(b)) return false;              // never a smaller room
  const p = b.prefs || {};
  if ((isTrue(b.step_free) || p.floor === 1) && floorOf(r) !== 1) return false;
  if (p.floor && floorOf(r) !== p.floor) return false;
  if (p.minFloor && !isTrue(b.step_free) && floorOf(r) < p.minFloor) return false;
  if (p.maxFloor && floorOf(r) > p.maxFloor) return false;
  return true;
}
const roomSuits = (b, n) => { const r = roomByNo(n); return r ? suits(b, r) : true; };

function roomScore(b, r) {                  // lower is better
  const p = b.prefs || {};
  let s = (roomSize(r) - neededSize(b)) * 10;                    // don't waste big rooms
  if (!r.clean) s += cleaning.has(r.room) || r.cleaner_inside ? 4 : 20;   // clean rooms first
  if (floorOf(r) === 1 && !isTrue(b.step_free) && p.floor !== 1) s += 3;  // save floor 1 for step-free
  if (p.preferHigh && !p.maxFloor) s += (4 - floorOf(r)) * 2;
  if (p.wantRoom === r.room) s -= 100;
  if (repairJob?.room === r.room || repairQueue.some((q) => q.room === r.room)) s += 15;
  return s;
}

function takenRooms(exceptId) {
  const s = new Set();
  const me = getB(exceptId);
  for (const r of rooms) {
    const o = occupantKey(r);
    if (o && !(me && (o === me.booking_id || o === String(me._rawId) || o === String(guestName(me))))) s.add(r.room);
  }
  for (const b of bookings.values()) if (b.booking_id !== exceptId && !isGone(b) && b.room) s.add(Number(b.room));
  return s;
}

// No suitable free room? Free one: find someone holding a room this guest needs, who would also fit in
// another free room (usually someone upgraded to a bigger room than they booked). Prefer guests who have
// not arrived yet (no move needed); a staying guest is only moved into a clean room.
async function freeUpRoomFor(b) {
  const arr = toMin(b.arrival_time);
  if (!(isStaying(b) || arr == null || arr - nowMin() <= 90)) return false;     // only when it is getting urgent
  const plans = [];
  for (const r of rooms.filter((x) => suits(b, x))) {
    const holder = [...bookings.values()].find((x) => x.booking_id !== b.booking_id && !isGone(x) && Number(x.room) === r.room);
    if (!holder) continue;
    const taken = takenRooms(holder.booking_id);
    taken.add(r.room);
    const alts = rooms.filter((a) => !taken.has(a.room) && suits(holder, a) && (!isStaying(holder) || a.clean));
    if (!alts.length) continue;
    alts.sort((x, y) => roomScore(holder, x) - roomScore(holder, y));
    plans.push({ r, holder, alt: alts[0], cost: (isStaying(holder) ? 10 : 0) + (r.clean ? 0 : 5) });
  }
  if (!plans.length) return false;
  plans.sort((x, y) => x.cost - y.cost);
  const { r, holder, alt } = plans[0];
  const res = await api("POST", "/assign", { booking_id: holder._rawId ?? holder.booking_id, room: alt._raw });
  if (res.error) return false;
  log(`${isStaying(holder) ? "MOVED" : "Re-assigned"} ${holder.booking_id} from ${r.room} to ${alt.room} to free a ${r.type} room for ${b.booking_id}`);
  holder.room = alt.room;
  saveState();
  return true;
}

async function assignRoom(b, triedFreeing) {
  if (isStaying(b) && !b.room) {
    const r = findGuestRoom(b);
    if (r) { b.room = r.room; if (suits(b, r)) return true; }
  }
  const taken = takenRooms(b.booking_id);
  let options = rooms.filter((r) => !taken.has(r.room) && suits(b, r));
  if (isStaying(b) && b.room) options = options.filter((r) => r.clean);     // never move a staying guest into a dirty room
  if (!options.length) {
    if (!triedFreeing && (await freeUpRoomFor(b))) return assignRoom(b, true);
    if (!b.noRoomWarned) log(`!! No suitable free room for ${b.booking_id} (${b.room_type}${isTrue(b.step_free) ? ", step-free" : ""}) - check by hand`);
    b.noRoomWarned = true;
    return false;
  }
  options.sort((x, y) => roomScore(b, x) - roomScore(b, y));
  const r = options[0];
  const res = await api("POST", "/assign", { booking_id: b._rawId ?? b.booking_id, room: r._raw });
  if (res.error) return false;
  const moved = isStaying(b) && b.room && b.room !== r.room;
  log(`${moved ? "MOVED" : "Assigned"} ${b.booking_id} -> room ${r.room} (${r.type}, floor ${floorOf(r)}${r.clean ? "" : ", needs cleaning first"})`);
  b.room = r.room;
  b.recheck = false;
  b.noRoomWarned = false;
  saveState();
  return true;
}

async function planAssignments() {
  const t = nowMin();
  const todo = [];
  for (const b of bookings.values()) {
    if (b.prefsPending) await readComment(b);
    if (isGone(b)) continue;
    if (isStaying(b)) {                     // in the hotel: only act if they have no room
      if (!b.room) { const r = findGuestRoom(b); if (r) b.room = r.room; else todo.push(b); }
      continue;
    }
    const arr = toMin(b.arrival_time);
    const soon = b.earlyRequested || arr == null || arr - t <= LOOKAHEAD_MIN;
    if (!soon) continue;
    if (!b.room || isBlocked(b.room) || breaksChildRule(b, roomByNo(b.room)) || (b.recheck && !roomSuits(b, b.room))) todo.push(b);
    else b.recheck = false;
  }
  const urgency = (b) => (isStaying(b) ? -9999 : toMin(b.arrival_time) ?? 0) * 10 - (isTrue(b.step_free) ? 5 : 0) - neededSize(b);
  todo.sort((a, c) => urgency(a) - urgency(c));   // soonest first; harder guests first on ties
  for (const b of todo) await assignRoom(b);
}

async function moveGuestsOutOfBlockedRooms() {    // a notice is a good reason to move
  for (const b of bookings.values()) {
    if (isGone(b) || !b.room) continue;
    const blocked = isBlocked(b.room), lift = breaksChildRule(b, roomByNo(b.room));
    if (!blocked && !lift) continue;
    log(lift ? `Lift rule: ${b.booking_id} has children but is on floor ${floorOf(roomByNo(b.room))} - finding a room on floors 1-${childLimit()}` : `Room ${b.room} is blocked in control.json - finding a new room for ${b.booking_id}`);
    await assignRoom(b);
  }
}

// ===================== 7. Cleaning =====================
async function planCleaning() {
  const t = nowMin();
  for (const [room, at] of cleaning) if (t - at > 60) cleaning.delete(room);   // safety net
  const working = new Set([...cleaning.keys(), ...rooms.filter((r) => r.cleaner_inside).map((r) => r.room)]);
  let free = (Number(control.cleaners) || 0) - working.size;
  if (free <= 0) return;
  const arrivingAt = new Map();               // rooms promised to guests who haven't arrived
  for (const b of bookings.values()) {
    if (!isGone(b) && !isStaying(b) && b.room) arrivingAt.set(Number(b.room), toMin(b.arrival_time) ?? t);
  }
  const stayingRooms = new Set([...bookings.values()].filter(isStaying).map((b) => Number(b.room)));
  const dirty = rooms.filter((r) => !r.clean && !occupantKey(r) && !stayingRooms.has(r.room) && !working.has(r.room));
  // Blocked rooms (the notice) first, then rooms for arriving guests (soonest first), then the room dirty the longest
  const key = (r) => (isBlocked(r.room) ? -200000 : arrivingAt.has(r.room) ? arrivingAt.get(r.room) - 100000 : dirtySince.get(r.room) ?? t);
  dirty.sort((a, c) => key(a) - key(c));
  for (const r of dirty) {
    if (free <= 0) break;
    const res = await api("POST", "/clean", { room: r._raw });
    if (res.error) continue;
    cleaning.set(r.room, t);
    free--;
    log(`Cleaner sent to ${r.room}${isBlocked(r.room) ? " (NOTICE room - must be clean)" : arrivingAt.has(r.room) ? " (guest arriving soon)" : ""}`);
  }
}

// ===================== 8. Repairs =====================
function queueRepair(room, safety) {
  room = Number(room);
  if (repairJob?.room === room || repairQueue.some((q) => q.room === room)) return;
  repairQueue.push({ room, safety, since: nowMin() });
  log(`Repair queued for room ${room}${safety ? " (SAFETY - first in line)" : ""}`);
}

async function planRepairs() {
  if (repairJob && nowMin() - repairJob.at > 90) {
    log(`No repair.finished for room ${repairJob.room} after 90 min - treating the repair person as free`);
    repairJob = null;
  }
  if (repairJob || !repairQueue.length) return;
  repairQueue.sort((a, b) => (b.safety - a.safety) || (a.since - b.since));
  const job = repairQueue[0];
  const res = await api("POST", "/repair", { room: rawRoom(job.room) });
  if (res.error) return;
  repairQueue.shift();
  repairJob = { room: job.room, at: nowMin() };
  log(`Repair person sent to room ${job.room} (waited ${nowMin() - job.since} min)`);
}

// ===================== 9. Guest messages =====================
function messageRules(text) {
  const t = text.toLowerCase();
  const has = (re) => re.test(t);
  const topics = [];
  const safety = has(/fire|smoke|burning|gas|spark|electric shock|shocked|exposed wire|bare wire|bleed|blood|injur|hurt|fell |fallen|slipped|broken glass|unconscious|ambulance|emergency|danger|unsafe|chest pain|can'?t breathe|burn|faint|flood/);
  const roomThing = has(/socket|plug|outlet|wire|cable|switch|light|lamp|heater|kettle|fridge|shower|toilet|sink|tap|ducha|window|door|lock|air ?con|\bac\b|tv|fan|bath/);
  const broken = has(/broken|not working|doesn'?t work|won'?t (work|turn|open|close|lock|flush)|stopped working|leak|drip|no hot water|blocked|clogged|stuck|faulty|cracked|smashed|damaged|flicker|no power|out of order|spark|exposed wire|no funciona|kaputt|ne marche|cass[eé]|rotto|non funziona/);
  const needsRepair = broken || (safety && roomThing);
  if (needsRepair || has(/dirty|stain|mould|mold|cockroach|insect|bed ?bug|no towels/)) topics.push("room_problem");
  if (has(/noise|noisy|loud|party|music|shouting|banging|can'?t sleep/)) topics.push("noise");
  if (has(/\blate\b|delayed|delay|missed (my|the|our) (flight|train|bus)|running behind|retras/)) topics.push("late_arrival");
  if (has(/\bearly\b|before (check.?in|noon|midday)|check.?in before|into the room [^.?]{0,30}before|get in (to the room )?before/)) topics.push("early_checkin");
  if (has(/refund|money back|reimburs|compensat|charged (me )?twice|discount|pay(ing)? back|my money|reembolso|devoluci/)) topics.push("refund");
  if (has(/\blost\b|left (my|behind)|forgot|missing|can'?t find/)) topics.push("lost_property");
  if (safety) topics.push("safety");
  // a real question asking for information (not just "can someone fix it?")
  if (has(/what time|when (is|does|do|will)|where (is|can|do)|how (much|long|far|do|can)|is there|are there|do you have|will someone be|is anyone|what is the/) && /\?/.test(text)) topics.push("question");
  if (!topics.length) topics.push("question");
  return { topics: [...new Set(topics)], needsRepair };
}

async function aiMessage(text, b) {
  const ai = await askAI(
`You help run a small hotel. A guest sent this message:
"""${text}"""
Guest booking: ${JSON.stringify({ room: b.room, room_type: b.room_type, children: b.children, step_free: b.step_free })}
Return JSON only: {"topics": [...], "needs_repair": true|false, "reply": "..."}
Rules:
- topics: every topic that applies, from: ${TOPICS.join(", ")}. The message may be in any language. Use "safety" whenever someone could get hurt (e.g. burning smell, sparks). Use "refund" whenever the guest wants money back or compensation. Use "early_checkin" if they want the room before normal check-in time. Add "question" whenever the guest asks for information (e.g. "what time is breakfast?", "will someone be there?"), also alongside other topics; a request for action like "can you fix it?" is not a question.
- needs_repair: true if something in the room is broken, not working or dangerous (e.g. a burning socket) and a repair person should go.
- reply: 1-3 short, warm sentences. NEVER promise a refund, money back, discount or compensation; say a manager will review the request. If someone could get hurt, say the duty manager is coming now. If a repair is needed, say our repair person is on the way. Do not invent prices or facts: never say the hotel has (or does not have) parking, breakfast times, prices or other facilities; say reception will confirm the details. The hotel day runs 06:00 to 22:00.`);
  if (!ai || !Array.isArray(ai.topics)) return null;
  const topics = [...new Set(ai.topics.filter((x) => TOPICS.includes(x)))];
  if (!topics.length) return null;
  return { topics, needsRepair: !!ai.needs_repair, reply: String(ai.reply || "") };
}

function promisesMoney(text) {
  return /(will|we'll|going to|happy to|can)\s+(give you\s+)?(a\s+)?(full\s+|partial\s+)?(refund|reimburse|compensat|money back|discount)/i.test(text) ||
    /you('ll| will) (get|receive) (a |your )?(refund|money|discount|compensation)/i.test(text);
}

function templateReply(topics, repairSent) {
  const s = [];
  if (topics.includes("safety")) s.push("Thank you for telling us straight away. Your safety comes first: our duty manager has been alerted and is coming to help you now. If anyone is in immediate danger, please call emergency services or go to reception.");
  if (topics.includes("room_problem")) s.push(repairSent ? "I'm sorry about the problem in your room. Our repair person is on the way to fix it." : "I'm sorry about the problem in your room. We are looking into it right away.");
  if (topics.includes("noise")) s.push("I'm sorry about the noise. We are dealing with it now.");
  if (topics.includes("late_arrival")) s.push("Thank you for letting us know. Your room will be kept for you, so please arrive whenever you can.");
  if (topics.includes("early_checkin")) s.push("We will do our best to have your room ready early and will let you know as soon as it is.");
  if (topics.includes("refund")) s.push("I understand. I have passed your request to our manager, who will review it and get back to you.");
  if (topics.includes("lost_property")) s.push("We will check with our housekeeping team and get back to you as soon as possible.");
  if (topics.includes("question")) s.push(topics.length > 1 ? "Our reception team will also send you the information you asked for shortly." : "Thank you for your question. Our reception team will get back to you with the details shortly.");
  return s.join(" ");
}

async function handleMessage(d) {
  const mid = String(d.message_id);
  if (d.message_id == null || handledMessages.has(mid)) return;
  const b = getB(d.booking_id) || { booking_id: String(d.booking_id) };
  const text = String(d.text || "");
  const rules = messageRules(text);
  let c = (await aiMessage(text, b)) || rules;
  if (rules.topics.includes("safety") && !c.topics.includes("safety")) c.topics.push("safety"); // belt and braces
  c.needsRepair = c.needsRepair || rules.needsRepair;
  const escalate = c.topics.includes("refund") || c.topics.includes("safety");
  let repairSent = false;
  if (c.needsRepair) {
    const room = b.room || findGuestRoom(b)?.room;
    if (room) { queueRepair(room, c.topics.includes("safety")); repairSent = true; }
    else log(`!! Repair needed for ${b.booking_id} but their room is unknown - check by hand`);
  }
  if (c.topics.includes("early_checkin")) b.earlyRequested = true;   // try to get their room ready now
  const reply = c.reply && !promisesMoney(c.reply) ? c.reply : templateReply(c.topics, repairSent);
  const res = await api("POST", "/reply", { message_id: d.message_id, text: reply, topics: c.topics, escalate });
  if (res.error && (res.status === 0 || res.status >= 500)) { failedReplies.push(d); return; } // try again later
  handledMessages.add(mid);
  saveState();
  log(`Message ${mid} from ${b.booking_id}: "${text}"\n      -> topics=${c.topics.join(",")} escalate=${escalate}${res.error ? " (REPLY REFUSED)" : ""}\n      -> reply: ${reply}`);
}

async function retryFailedReplies() {
  const list = failedReplies;
  failedReplies = [];
  for (const d of list) await handleMessage(d);
}

// ===================== 10. The notice (the mid-day surprise) =====================
function writeControl(next) {
  fs.writeFileSync(FILES.control, JSON.stringify(next, null, 2));
}

// Notices like "Rooms 201 and 304 must be empty and clean at 17:00 for one hour":
// block those rooms now (guests are moved, rooms cleaned first) and unblock them when the time is over.
function autoHandleNotice(text) {
  const t = text.toLowerCase();
  const roomsMentioned = [...new Set((text.match(/\b[1-4]0[1-5]\b/g) || []).map(Number))];
  if (!roomsMentioned.length) return false;
  if (!/empty|move|vacat|out of (use|service|order)|do not use|don'?t use|closed|unavailable|inspect|clear/.test(t)) return false;
  const times = (t.match(/\b\d{1,2}:\d{2}\s*(?:am|pm)?|\b\d{1,2}\s*(?:am|pm)\b/g) || []).map(toMin).filter((x) => x != null);
  let unblockAt = null;
  const until = t.match(/until\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/);
  if (until) unblockAt = toMin(until[1]);
  else if (times.length) {
    const d = t.match(/(one|an|1|two|2|three|3|four|4)\s+hours?/);
    const hours = d ? ({ one: 1, an: 1, two: 2, three: 3, four: 4 }[d[1]] || Number(d[1])) : null;
    if (hours) unblockAt = times[0] + hours * 60;
  }
  const blocked = [...new Set([...(control.blocked_rooms || []).map(Number), ...roomsMentioned])];
  const next = { ...control, blocked_rooms: blocked };
  if (unblockAt != null) next.unblock_at = `${String(Math.floor(unblockAt / 60)).padStart(2, "0")}:${String(unblockAt % 60).padStart(2, "0")}`;
  writeControl(next);
  loadControl();
  log(`AUTO from notice: blocked rooms ${roomsMentioned.join(", ")}${next.unblock_at ? ` until ${next.unblock_at}` : " (unblock by hand: node hotel.js unblock)"} - guests will be moved and the rooms cleaned first.`);
  return true;
}

async function handleNotice(text) {
  const bar = "!".repeat(70);
  const banner = `\n${bar}\nNOTICE at ${hotelTime}: ${text}\n${bar}\n`;
  process.stdout.write("\x07" + banner);
  fs.appendFileSync(FILES.notices, banner);
  fs.appendFileSync(FILES.log, banner);
  if (replaying) return;
  if (autoHandleNotice(text)) return;
  log("This notice was NOT handled automatically - read it and act: edit control.json or use node hotel.js call ...");
  const ai = await askAI(
`You help run a small 20-room hotel through an API (assign, clean, repair, reply). This notice just arrived:
"""${text}"""
Rooms now: ${JSON.stringify(rooms.map((r) => ({ room: r.room, occupied_by: r.occupied_by, clean: r.clean })))}
The operator can edit control.json (blocked_rooms, cleaners, paused) or call the API by hand.
Return JSON only: {"summary": "...", "deadline": "...", "steps": ["..."]}`);
  if (ai) log("AI suggestion for the notice:", ai);
}

// ===================== 11. Events =====================
async function handleEvent(ev) {
  const d = ev.data || {};
  const id = d.booking_id ?? d.booking?.booking_id;
  let b = id != null ? getB(id) : null;
  switch (ev.type) {
    case "booking.created":
      b = addBooking(d.booking || d);
      log(`New booking ${b.booking_id}: ${b.room_type}, step_free=${isTrue(b.step_free)}, arrives ${b.arrival_time ?? "-"}${b.comment ? `, comment: "${b.comment}"` : ""}`);
      break;
    case "booking.changed": {
      if (!b) b = addBooking({ booking_id: id });
      const ch = d.changes || d.changed || d;
      if (ch && typeof ch === "object" && !Array.isArray(ch)) {
        for (const [k, v] of Object.entries(ch)) if (k !== "booking_id") b[k] = k === "room" ? num(v) : v;
        if ("comment" in ch) b.prefsPending = true;
      }
      b.recheck = true;
      log(`Booking ${b.booking_id} changed:`, ch);
      break;
    }
    case "booking.cancelled":
      if (b) { b.cancelled = true; log(`Booking ${b.booking_id} cancelled; room ${b.room ?? "-"} is free again`); }
      break;
    case "guest.arrived":
      if (!b) b = addBooking({ booking_id: id });
      b.arrived = true;
      log(`Guest ${b.booking_id} arrived; room ${b.room ?? "NONE YET"}`);
      if (!replaying && (!b.room || !roomSuits(b, b.room))) await assignRoom(b);
      break;
    case "guest.checked_out": {
      if (b) b.checkedOut = true;
      const n = num(d.room) ?? b?.room;
      const r = roomByNo(n);
      if (r) { r.clean = false; r.occupied_by = null; if (!dirtySince.has(r.room)) dirtySince.set(r.room, nowMin()); }
      log(`Guest ${id} checked out of ${n}; room needs cleaning`);
      break;
    }
    case "message.received":
      await handleMessage(d);
      break;
    case "cleaning.finished": {
      const n = num(d.room);
      cleaning.delete(n);
      dirtySince.delete(n);
      const r = roomByNo(n);
      if (r) { r.clean = true; r.cleaner_inside = false; }
      log(`Room ${n} is clean`);
      break;
    }
    case "repair.finished":
      repairJob = null;
      log(`Repair finished in room ${d.room}`);
      break;
    case "notice":
      await handleNotice(d.text || JSON.stringify(d));
      break;
    default:
      log("Other event:", ev);
  }
}

async function pollEvents() {
  for (let page = 0; page < 20; page++) {
    const res = await api("GET", `/events?after=${eventCursor}`);
    if (res.error) return;
    const list = asList(res, "events");
    for (const ev of list) {
      if (seenEvents.has(ev.event_id)) { log(`Skipped repeated event ${ev.event_id} (${ev.type})`); continue; }
      seenEvents.add(ev.event_id);
      try { await handleEvent(ev); } catch (e) { log(`Problem handling ${ev.type}: ${e.message}`); }
    }
    const next = res.next ?? (list.length ? list[list.length - 1].event_id : null);
    if (next != null) eventCursor = next;
    if (list.length < 50) return;
  }
}

// ===================== 12. Saving progress and control.json =====================
function saveState() {
  const assigned = {};
  for (const b of bookings.values()) if (b.room) assigned[b.booking_id] = b.room;
  fs.writeFileSync(FILES.state, JSON.stringify({ handledMessages: [...handledMessages], assigned }, null, 1));
}

function loadControl() {
  try {
    if (!fs.existsSync(FILES.control)) writeControl(control);
    const merged = { blocked_rooms: [], cleaners: 2, paused: false, ...JSON.parse(fs.readFileSync(FILES.control, "utf8")) };
    if (merged.unblock_at && hotelTime && nowMin() >= toMin(merged.unblock_at)) {
      log(`Notice time is over (${merged.unblock_at}): rooms ${merged.blocked_rooms.join(", ")} can be used again`);
      merged.blocked_rooms = [];
      delete merged.unblock_at;
      writeControl(merged);
    }
    if (JSON.stringify(merged) !== JSON.stringify(control)) { control = merged; log("control.json loaded:", control); }
  } catch (e) {
    log(`control.json has a mistake, keeping old settings: ${e.message}`);
  }
}

// ===================== 13. Modes =====================
async function runHotel(resume) {
  let saved = { handledMessages: [], assigned: {} };
  if (resume && fs.existsSync(FILES.state)) saved = JSON.parse(fs.readFileSync(FILES.state, "utf8"));
  handledMessages = new Set((saved.handledMessages || []).map(String));
  loadControl();
  log(`=== ${resume ? "RESUMING" : "NEW RUN"} - AI: ${AI_NAME} ===`);

  for (;;) {   // wait until a day is running
    const st = await api("GET", "/status");
    if (!st.error && !isFinished(st)) break;
    log("No day running yet - start a day on the web page. Waiting...");
    await sleep(5000);
  }

  await refreshRooms();
  await refreshBookings();
  replaying = true;          // read everything that happened so far
  await pollEvents();
  replaying = false;
  for (const [id, room] of Object.entries(saved.assigned || {})) {
    const b = getB(id);
    if (b && !b.room) b.room = Number(room);
  }
  log(`Ready: ${rooms.length} rooms, ${bookings.size} bookings. Running the day.`);

  for (let tick = 1; ; tick++) {
    loadControl();
    if (tick % 5 === 0) {
      const st = await api("GET", "/status");
      if (isFinished(st)) { log("The day has finished. Check your score on the web page."); break; }
    }
    await pollEvents();
    await refreshRooms();
    if (nowMin() - lastBookingsRefresh >= 60) await refreshBookings();
    await retryFailedReplies();
    if (!control.paused) {
      await moveGuestsOutOfBlockedRooms();
      await planAssignments();
      await planCleaning();
      await planRepairs();
    }
    await sleep(TICK_MS);
  }
  saveState();
}

async function peek() {
  const show = (title, x) => console.log(`\n===== ${title} =====\n` + JSON.stringify(x, null, 2).slice(0, 2500));
  show("GET /status", await api("GET", "/status"));
  show("GET /rooms (start of answer)", await api("GET", "/rooms"));
  show("GET /bookings (start of answer)", await api("GET", "/bookings"));
  show("GET /events?after=0 (start of answer)", await api("GET", "/events?after=0"));
}

async function manualCall() {
  const [method = "GET", p = "/status", ...args] = process.argv.slice(3);
  let body;
  if (args.length && args[0].trim().startsWith("{")) body = JSON.parse(args.join(" "));
  else if (args.length) {
    body = {};
    for (const a of args) {
      const i = a.indexOf("=");
      const k = a.slice(0, i);
      let v = a.slice(i + 1);
      if (k === "topics") v = v.split(",").map((x) => x.trim()).filter(Boolean);
      else if (/^(true|false)$/.test(v)) v = v === "true";
      else if (/^\d+$/.test(v) && k === "room") v = Number(v);
      body[k] = v;
    }
  }
  const res = await api(method.toUpperCase(), p, body);
  log(`MANUAL ${method.toUpperCase()} ${p}`, body || "", "->", res);
}

async function main() {
  if (!KEY) { console.error("Put your key in a .env file: HOTEL_KEY=your_key"); process.exit(1); }
  const mode = (process.argv[2] || "run").toLowerCase();
  if (mode === "peek") return peek();
  if (mode === "call") return manualCall();
  if (mode === "aitest") {                              // node hotel.js aitest  -> checks each AI key
    if (!AI_ON) { console.log("AI is off: no AI key in .env"); return; }
    for (const pv of PROVIDERS) {
      try {
        const r = await callProvider(pv, 'A hotel guest wrote: "The shower is broken and what time is breakfast?" Return JSON only: {"topics": ["..."], "reply": "..."}');
        console.log(`${pv.name}: AI WORKS. Answer: ${JSON.stringify(r)}`);
      } catch (e) { console.log(`${pv.name}: AI FAILED: ${e.message}`); }
    }
    return;
  }
  if (mode === "block" || mode === "unblock") {        // node hotel.js block 201 304   /   node hotel.js unblock
    let cur = { blocked_rooms: [], cleaners: 2, paused: false };
    try { cur = { ...cur, ...JSON.parse(fs.readFileSync(FILES.control, "utf8")) }; } catch {}
    if (mode === "unblock") { cur.blocked_rooms = []; delete cur.unblock_at; }
    else cur.blocked_rooms = [...new Set([...cur.blocked_rooms, ...process.argv.slice(3).map(Number).filter(Boolean)])];
    writeControl(cur);
    console.log("control.json is now:", JSON.stringify(cur));
    return;
  }
  return runHotel(mode === "resume");
}

main().catch((e) => { log("Program stopped with an error:", e.stack || e.message); process.exit(1); });
