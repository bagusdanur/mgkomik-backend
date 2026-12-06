"use strict";

// Tanda tangan URL gambar.
//
// Kenapa: URL gambar kita dulu "capability tanpa batas" — siapa pun yang
// memegang `api.ryukomik.com/komiku/image?url=...` bisa menarik gambar selamanya
// tanpa sesi. Bot memanfaatkan itu (terukur 5.000+ gambar/hari dari satu IP).
// Sekarang setiap URL membawa `exp` (kedaluwarsa) + `sig` (HMAC-SHA256), jadi
// URL yang dibagikan/diambil massal pun mati setelah TTL.
//
// Catatan: tanda tangan menempel di query string, bukan header, karena gambar
// dimuat lewat <img> yang tidak bisa mengirim header kustom.

const crypto = require("node:crypto");

const DEFAULT_TTL_SECONDS = Number(process.env.IMAGE_URL_TTL_SECONDS || 3600);

function secret() {
  return process.env.IMAGE_URL_SECRET || "";
}

function hmac(base, exp) {
  return crypto.createHmac("sha256", secret()).update(`${base}|${exp}`).digest("base64url");
}

/** Tambahkan exp+sig ke sebuah path+query atau URL absolut. */
function signImagePath(pathAndQuery, ttlSeconds = DEFAULT_TTL_SECONDS) {
  if (!secret()) return pathAndQuery; // tanpa secret: biarkan apa adanya (mode warn)

  // Pemanggil bisa mengirim URL absolut (hasil baseUrl(req)) atau path saja.
  let prefix = "";
  let base = pathAndQuery;
  if (/^https?:\/\//i.test(pathAndQuery)) {
    const u = new URL(pathAndQuery);
    prefix = u.origin;
    base = `${u.pathname}${u.search}`;
  }

  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = hmac(base, exp);
  const sep = base.includes("?") ? "&" : "?";
  return `${prefix}${base}${sep}exp=${exp}&sig=${sig}`;
}

/** Verifikasi URL lengkap (boleh absolute). */
function verifyImageSignature(fullUrl) {
  const key = secret();
  if (!key) return false;
  try {
    const u = new URL(fullUrl, "http://localhost");
    const exp = Number(u.searchParams.get("exp"));
    const sig = String(u.searchParams.get("sig") || "");
    if (!Number.isFinite(exp) || exp <= 0 || !sig) return false;
    if (exp < Math.floor(Date.now() / 1000)) return false;

    u.searchParams.delete("exp");
    u.searchParams.delete("sig");
    const base = `${u.pathname}${u.search}`;
    const expect = hmac(base, exp);
    const a = Buffer.from(sig);
    const b = Buffer.from(expect);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

module.exports = { signImagePath, verifyImageSignature, DEFAULT_TTL_SECONDS };
