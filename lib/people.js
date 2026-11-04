"use strict";

// 회사 사람 명부(people.json)와 회의 참석자(meta.json 의 participants).
//
// 명부는 동료 실명이라 저장소에 넣지 않는다(.gitignore). 형식은 people.example.json 참고.
// meta.json 에는 ID 가 아니라 **이름 문자열**을 그대로 남긴다 — 명부에서 사람을 지우거나
// 이름을 바꿔도 지난 회의 기록이 변하지 않고, meta.json 만 읽어도 뜻이 통한다.

const fs = require("fs");
const path = require("path");

const DEFAULT_FILE = path.join(__dirname, "..", "people.json");
const MAX_NAME = 40;
const MAX_PARTICIPANTS = 50;

function peopleFile() {
  return process.env.PEOPLE_FILE || DEFAULT_FILE;
}

function cleanName(v) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
}

// 사람이 손으로 고치는 파일이라 형식을 너그럽게 받는다.
//   { "people": [...] } 또는 [...] / 항목은 { name, aliases, team, inactive } 또는 "이름"
function normalizePerson(p) {
  if (typeof p === "string") p = { name: p };
  if (!p || typeof p !== "object") return null;
  const name = cleanName(p.name);
  if (!name) return null;
  const aliases = (Array.isArray(p.aliases) ? p.aliases : p.aliases ? [p.aliases] : [])
    .map(cleanName)
    .filter((a) => a && a.toLowerCase() !== name.toLowerCase());
  const out = { name, aliases: [...new Set(aliases)] };
  if (p.team) out.team = cleanName(p.team);
  if (p.inactive) out.inactive = true;
  return out;
}

function readRaw(file) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, "utf-8");
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${path.basename(file)} 형식 오류: ${err.message}`);
  }
}

function rawList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.people)) return raw.people;
  throw new Error(`people.json 에 "people" 배열이 없습니다`);
}

// 파일이 없으면 빈 명부. 깨진 JSON 은 던진다 — 손으로 고친 파일이 조용히 비어 보이면 안 된다.
function loadPeople(file = peopleFile()) {
  const seen = new Set();
  const out = [];
  for (const p of rawList(readRaw(file)).map(normalizePerson)) {
    if (!p || seen.has(p.name.toLowerCase())) continue;
    seen.add(p.name.toLowerCase());
    out.push(p);
  }
  return out;
}

// 요약·STT 프롬프트용. 명부가 깨져 있어도 회의록 생성은 막지 않는다.
function loadPeopleSafe(file = peopleFile()) {
  try { return loadPeople(file); } catch { return []; }
}

function findPerson(people, name) {
  const key = cleanName(name).toLowerCase();
  if (!key) return null;
  return people.find((p) => p.name.toLowerCase() === key)
    || people.find((p) => p.aliases.some((a) => a.toLowerCase() === key))
    || null;
}

// 명부에 한 명 추가. 이미 있으면(이름·별칭 일치) 그 사람을 돌려준다.
// 사용자가 쓴 다른 필드와 형식(배열/객체)은 그대로 두고 항목만 덧붙인다.
function addPerson(entry, file = peopleFile()) {
  const person = normalizePerson(entry);
  if (!person) throw new Error("이름이 비어 있습니다");

  const existing = findPerson(loadPeople(file), person.name);
  if (existing) return { person: existing, created: false };

  const raw = readRaw(file) || { people: [] };
  const list = rawList(raw);
  const stored = { name: person.name };
  if (person.aliases.length) stored.aliases = person.aliases;
  if (person.team) stored.team = person.team;
  list.push(stored);   // list 는 raw 안의 배열 그 자체다

  // Drive 동기화가 반쯤 쓴 파일을 올리지 않도록 임시 파일에 쓴 뒤 rename 한다.
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, file);
  return { person, created: true };
}

// API 입력 → meta.json 에 넣을 참석자 이름 목록
function cleanParticipants(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const v of input) {
    const name = cleanName(v);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
    if (out.length >= MAX_PARTICIPANTS) break;
  }
  return out;
}

// 회의록 프롬프트의 "참석자(입력값)" 한 줄. 별칭·팀은 STT 오인식 이름을 복원하는 단서다.
function describeParticipants(names, people) {
  if (!names || !names.length) return "";
  return names.map((n) => {
    const p = findPerson(people, n);
    if (!p) return n;
    const extra = [];
    if (p.aliases.length) extra.push(`별칭: ${p.aliases.join(", ")}`);
    if (p.team) extra.push(`팀: ${p.team}`);
    return extra.length ? `${n} (${extra.join(" · ")})` : n;
  }).join(", ");
}

// whisper 초기 프롬프트에 붙일 이름들. whisper 는 프롬프트가 길면 **앞쪽**을 버리므로
// 프롬프트 끝에 붙이고, 너무 길어지지 않게 개수를 자른다.
function participantTerms(names, people, max = 30) {
  const out = [];
  const seen = new Set();
  const push = (t) => {
    if (t && !seen.has(t.toLowerCase()) && out.length < max) { seen.add(t.toLowerCase()); out.push(t); }
  };
  for (const n of names || []) {
    push(n);
    const p = findPerson(people, n);
    if (p) p.aliases.forEach(push);
  }
  return out;
}

// 회의 폴더들의 meta.json 에서 참석 횟수·마지막 참석자를 센다. 따로 저장하지 않는다.
function participationStats(meetingsDir) {
  const counts = new Map();   // lower(name) → { count, last }
  let lastParticipants = [];
  if (!meetingsDir || !fs.existsSync(meetingsDir)) return { counts, lastParticipants };

  const dirs = fs.readdirSync(meetingsDir)
    .filter((d) => { try { return fs.statSync(path.join(meetingsDir, d)).isDirectory(); } catch { return false; } })
    .sort()
    .reverse();
  for (const d of dirs) {
    let meta;
    try { meta = JSON.parse(fs.readFileSync(path.join(meetingsDir, d, "meta.json"), "utf-8")); } catch { continue; }
    const names = cleanParticipants(meta.participants);
    if (!names.length) continue;
    if (!lastParticipants.length) lastParticipants = names;
    for (const n of names) {
      const key = n.toLowerCase();
      const c = counts.get(key) || { count: 0, last: d };
      c.count++;
      counts.set(key, c);
    }
  }
  return { counts, lastParticipants };
}

module.exports = {
  peopleFile,
  loadPeople,
  loadPeopleSafe,
  findPerson,
  addPerson,
  cleanParticipants,
  describeParticipants,
  participantTerms,
  participationStats,
  MAX_NAME,
};
