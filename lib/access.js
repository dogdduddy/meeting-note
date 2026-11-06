"use strict";

// 접속자 식별 (원격 접속)
//
//   이 맥에서 직접 (loopback, 프록시 헤더 없음)       → owner
//   Cloudflare Access 를 거친 요청                    → JWT 를 검증해 이메일로 owner / member
//   Access 설정 없이 바깥에서 온 요청 (빠른 터널·LAN)  → guest
//
// Cf-Access-Authenticated-User-Email 헤더는 믿지 않는다. Cloudflare 가 서명한 JWT 만 믿는다.
// 서버를 127.0.0.1 에만 열어 두면 바깥 요청은 반드시 cloudflared 를 거친다.

const crypto = require("crypto");

// 이 헤더가 하나라도 있으면 프록시(cloudflared 등)를 거친 요청이다.
// cloudflared 도 loopback 으로 들어오므로 주소만 보고 owner 로 판정하면 안 된다.
const PROXY_HEADERS = [
  "cf-ray", "cf-connecting-ip", "cf-access-jwt-assertion", "cf-visitor",
  "x-forwarded-for", "x-forwarded-host", "x-real-ip", "forwarded",
];

function isLoopback(addr) {
  if (!addr) return false;
  const a = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return a === "::1" || /^127\./.test(a);
}

function cameViaProxy(headers) {
  return PROXY_HEADERS.some((h) => headers[h] !== undefined);
}

function teamOrigin(teamDomain) {
  if (!teamDomain) return null;
  const d = String(teamDomain).trim().replace(/\/+$/, "");
  return d.startsWith("https://") ? d : `https://${d}`;
}

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf-8"));
}

function createAccess(opts = {}) {
  const ownerEmail = (opts.ownerEmail || "").trim().toLowerCase() || null;
  const issuer = teamOrigin(opts.teamDomain);
  const aud = (opts.aud || "").trim() || null;
  const certsUrl = opts.certsUrl || (issuer ? `${issuer}/cdn-cgi/access/certs` : null);
  const fetchImpl = opts.fetch || globalThis.fetch;
  const log = opts.log || ((m) => console.warn(m));
  const accessConfigured = !!(issuer && aud);

  let keys = new Map();
  let keysFetchedAt = 0;
  let inflight = null;

  async function loadKeys(force) {
    const age = Date.now() - keysFetchedAt;
    if (keys.size && !force && age < 60 * 60 * 1000) return keys;
    // 모르는 kid 로 매 요청마다 certs 를 다시 받지 않는다
    if (keys.size && force && age < 30 * 1000) return keys;
    if (!inflight) {
      inflight = (async () => {
        const res = await fetchImpl(certsUrl);
        if (!res.ok) throw new Error(`Access 공개키를 받지 못했습니다 (HTTP ${res.status})`);
        const body = await res.json();
        const next = new Map();
        for (const jwk of body.keys || []) {
          if (jwk.kty !== "RSA" || !jwk.kid) continue;
          next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: "jwk" }));
        }
        if (!next.size) throw new Error("Access 공개키 목록이 비어 있습니다");
        keys = next;
        keysFetchedAt = Date.now();
        return keys;
      })().finally(() => { inflight = null; });
    }
    return inflight;
  }

  async function verifyToken(token) {
    const parts = String(token).split(".");
    if (parts.length !== 3) throw new Error("JWT 형식이 아닙니다");
    let header, payload;
    try {
      header = b64urlJson(parts[0]);
      payload = b64urlJson(parts[1]);
    } catch {
      throw new Error("JWT 를 해석할 수 없습니다");
    }
    if (header.alg !== "RS256") throw new Error(`지원하지 않는 서명 방식: ${header.alg}`);

    let key = (await loadKeys(false)).get(header.kid);
    if (!key) key = (await loadKeys(true)).get(header.kid);   // 키 교체 직후
    if (!key) throw new Error("서명 키를 찾을 수 없습니다");

    const ok = crypto.verify(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      key,
      Buffer.from(parts[2], "base64url"),
    );
    if (!ok) throw new Error("서명이 맞지 않습니다");

    const now = Date.now() / 1000;
    if (typeof payload.exp !== "number" || payload.exp < now - 30) throw new Error("만료된 토큰입니다");
    if (typeof payload.nbf === "number" && payload.nbf > now + 30) throw new Error("아직 유효하지 않은 토큰입니다");
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) throw new Error("다른 애플리케이션의 토큰입니다 (aud 불일치)");
    if (payload.iss !== issuer) throw new Error("발급자가 다릅니다 (iss 불일치)");
    // 서비스 토큰은 이메일이 없다. 사람만 들어온다.
    if (typeof payload.email !== "string" || !payload.email) throw new Error("이메일이 없는 토큰입니다");
    return { email: payload.email.trim().toLowerCase() };
  }

  function readToken(req) {
    const h = req.headers["cf-access-jwt-assertion"];
    if (h) return String(h);
    const m = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(req.headers.cookie || "");
    return m ? decodeURIComponent(m[1]) : null;
  }

  // 식별할 수 없으면 null (→ 401)
  async function identify(req) {
    const remote = req.socket && req.socket.remoteAddress;
    if (!cameViaProxy(req.headers) && isLoopback(remote)) {
      return { role: "owner", email: ownerEmail, via: "local" };
    }
    if (accessConfigured) {
      const token = readToken(req);
      if (!token) return null;
      try {
        const { email } = await verifyToken(token);
        return { role: ownerEmail && email === ownerEmail ? "owner" : "member", email, via: "access" };
      } catch (err) {
        log(`[Access] 토큰 거부: ${err.message}`);
        return null;
      }
    }
    return { role: "guest", email: null, via: "remote" };
  }

  return { identify, verifyToken, accessConfigured, ownerEmail, issuer };
}

// 개인 모드 회의는 owner 만 본다. meta 가 없는 회의도 owner 만 본다 (모드를 모르면 열지 않는다).
function canSee(identity, meta) {
  if (!identity) return false;
  if (identity.role === "owner") return true;
  return !!meta && meta.mode !== "personal";
}

module.exports = { createAccess, canSee, isLoopback, cameViaProxy };
