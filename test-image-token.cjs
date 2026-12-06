// Uji tanda tangan URL gambar (jalankan: node test-image-token.cjs).
process.env.IMAGE_URL_SECRET = "test-secret-uji";

const assert = require("node:assert");
const { signImagePath, verifyImageSignature } = require("./imageToken");

const path = "/komiku/image?url=https%3A%2F%2Fx%2F1.webp";
const signed = signImagePath(path, 60);

assert.ok(signed.includes("exp="), "URL harus memuat exp");
assert.ok(signed.includes("sig="), "URL harus memuat sig");
assert.equal(verifyImageSignature(signed), true, "tanda tangan valid harus lolos");

// URL diubah (gambar lain) -> tanda tangan tidak boleh lolos
const tampered = signed.replace(/url=[^&]+/, "url=https%3A%2F%2Fevil%2F1.webp");
assert.equal(verifyImageSignature(tampered), false, "URL diubah harus ditolak");

// Kedaluwarsa
const expired = signImagePath(path, -1);
assert.equal(verifyImageSignature(expired), false, "kedaluwarsa harus ditolak");

// Tanpa tanda tangan
assert.equal(verifyImageSignature(path), false, "tanpa exp/sig harus ditolak");

// Path lain tidak bisa memakai tanda tangan yang sama
const otherPath = signed.replace("/komiku/image", "/josei/image");
assert.equal(verifyImageSignature(otherPath), false, "path lain harus ditolak");

// Absolute URL (dipakai <img>) tetap terverifikasi
assert.equal(verifyImageSignature(`https://api.ryukomik.com${signed}`), true, "absolute URL harus lolos");

// Penandatanganan URL absolut harus menghasilkan URL absolut yang valid
const signedAbs = signImagePath("https://api.ryukomik.com/komiku/image?url=x", 60);
assert.ok(signedAbs.startsWith("https://api.ryukomik.com/komiku/image?"), "skema+host harus dipertahankan");
assert.equal(verifyImageSignature(signedAbs), true, "URL absolut hasil tanda tangan harus lolos");

console.log("OK semua uji lulus");
