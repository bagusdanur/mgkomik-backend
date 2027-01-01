const axios = require("axios");
const cheerio = require("cheerio");
const express = require("express");
const https = require("https");
const http = require("http");
const cloudscraper = require("cloudscraper");
const cors = require("cors");

const app = express();
app.disable("x-powered-by");
const PORT = process.env.PORT || 3012;

app.use(
  cors({
    origin: "*",
  }),
);

// ── Tanda tangan URL gambar ──────────────────────────────────────────────
// URL gambar dulu capability tanpa batas: siapa pun yang memegang
// /<source>/image?url=... bisa menarik gambar selamanya tanpa sesi (bot
// terukur 5.000+ gambar/hari dari satu IP). Sekarang tiap URL membawa
// exp+sig. IMAGE_SIGNATURE_MODE=warn (default) hanya mencatat, =enforce
// menolak 403. Biarkan warn dulu 1 jam setelah deploy, lalu ubah ke enforce.
const { signImagePath, verifyImageSignature } = require("./imageToken");
const IMAGE_PATH_RE = /^\/[a-z0-9]+\/image$/;
const IMAGE_SIGNATURE_MODE = String(process.env.IMAGE_SIGNATURE_MODE || "warn").toLowerCase();
let lastUnsignedLog = 0;

app.use((req, res, next) => {
  if (!IMAGE_PATH_RE.test(req.path)) return next();
  if (verifyImageSignature(req.originalUrl)) return next();
  if (IMAGE_SIGNATURE_MODE !== "enforce") {
    const now = Date.now();
    if (now - lastUnsignedLog > 60000) {
      lastUnsignedLog = now;
      console.warn(`[ImageSig] permintaan tanpa tanda tangan (mode warn): ${req.path}`);
    }
    return next();
  }
  return res.status(403).send("Invalid image signature");
});

// Logging verbose (Cache Hit / success scrape) dibungkus supaya tidak membanjiri
// stdout+disk. Di produksi, log rame ini memakan CPU & I/O secara signifikan.
// Set VERBOSE_SCRAPE_LOG=1 untuk mengaktifkan kembali.
const VERBOSE_SCRAPE_LOG = process.env.VERBOSE_SCRAPE_LOG === "1";
function vlog(...args) {
  if (VERBOSE_SCRAPE_LOG) console.log(...args);
}

// ==========================================
// 🛠️ OPTIMIZATION UTILITIES: CACHING & AGENT
// ==========================================

const keepAliveAgentHttp = new http.Agent({
  keepAlive: true,
  maxSockets: 100,
  maxFreeSockets: 10,
  timeout: 60000,
});

const keepAliveAgentHttps = new https.Agent({
  keepAlive: true,
  maxSockets: 100,
  maxFreeSockets: 10,
  timeout: 60000,
});

// Konfigurasi Axios default menggunakan Keep-Alive Agent & Default Timeout
axios.defaults.httpAgent = keepAliveAgentHttp;
axios.defaults.httpsAgent = keepAliveAgentHttps;
axios.defaults.timeout = 15000; // Timeout default 15 detik untuk menghindari request gantung

// Map cache dalam memori
// LRU cache berbatas BYTES (bukan jumlah item). Map mempertahankan urutan
// insertion, jadi delete+set = MRU dan keys().next() = LRU sebenarnya.
const globalMemoryCache = new Map();
const CACHE_MAX_BYTES = Number(process.env.CACHE_MAX_BYTES || 64 * 1024 * 1024); // 64MB
const CACHE_MAX_ITEMS = Number(process.env.CACHE_MAX_ITEMS || 800);
let cacheBytes = 0;

// Perkiraan ukuran entry. PENTING: JANGAN JSON.stringify objek besar —
// itu membuat string sementara sebesar payload di OFF-HEAP (RssAnon) dan
// itulah penyebab utama RSS membengkak jauh di atas heap V8.
// Strategi: hitung rekursif murah; batasi kedalaman & jumlah property.
function estimateCacheSize(data, depth = 0, seen = null) {
  if (data == null) return 0;
  if (Buffer.isBuffer(data)) return data.length + 64;
  if (typeof data === 'string') return data.length * 2 + 64;
  if (typeof data === 'number') return 8;
  if (typeof data === 'boolean') return 4;
  if (typeof data === 'function') return 32;
  if (depth > 6) return 256; // jangan turun terlalu dalam

  // Guard terhadap struktur siklik
  if (seen === null) seen = new WeakSet();
  if (typeof data === 'object') {
    if (seen.has(data)) return 0;
    seen.add(data);
  }

  if (Array.isArray(data)) {
    // Count actual contents: large arrays can contain kilobytes per entry.
    // A fixed 64-byte estimate substantially undercounts retained strings.
    let total = 64;
    for (let i = 0; i < data.length; i++) {
      total += estimateCacheSize(data[i], depth + 1, seen);
    }
    return total;
  }

  let total = 64;
  let keys = 0;
  for (const k in data) {
    if (!Object.prototype.hasOwnProperty.call(data, k)) continue;
    if (++keys > 2000) break; // batasi properti
    total += (k.length * 2 + 32) + estimateCacheSize(data[k], depth + 1, seen);
  }
  return total;
}

function deleteCacheKey(key) {
  const item = globalMemoryCache.get(key);
  if (item) {
    cacheBytes -= item.size || 0;
    globalMemoryCache.delete(key);
  }
}

// Helper untuk membaca cache (tidak mengubah urutan agar tidak jadi MRU palsu;
// promosi MRU dilakukan saat set berikutnya)
function getCache(key) {
  const item = globalMemoryCache.get(key);
  if (!item) return null;
  if (Date.now() > item.expiry) {
    deleteCacheKey(key);
    return null;
  }
  return item.data;
}

// Helper untuk menyimpan cache dengan eviksi LRU berbatas bytes + item
function setCache(key, data, ttlInSeconds) {
  deleteCacheKey(key); // buang entry lama supaya urutan jadi MRU
  const size = estimateCacheSize(data);
  globalMemoryCache.set(key, {
    data,
    expiry: Date.now() + ttlInSeconds * 1000,
    size,
  });
  cacheBytes += size;

  // Eviksi dari yang paling lama tidak dipakai sampai muat
  while (
    (cacheBytes > CACHE_MAX_BYTES || globalMemoryCache.size > CACHE_MAX_ITEMS) &&
    globalMemoryCache.size > 0
  ) {
    const oldestKey = globalMemoryCache.keys().next().value;
    deleteCacheKey(oldestKey);
  }
}

// Routine pembersihan cache kadaluwarsa setiap 5 menit (mencegah memory leak)
setInterval(() => {
  const now = Date.now();
  for (const [key, item] of globalMemoryCache.entries()) {
    if (now > item.expiry) {
      deleteCacheKey(key);
    }
  }
}, 5 * 60 * 1000).unref();

// ==========================================
// 🖼️ IMAGE BUFFER LRU CACHE (50MB max)
// ==========================================
const imageCache = new Map();
let imageCacheSize = 0;
const IMAGE_CACHE_MAX_BYTES = Number(process.env.IMAGE_CACHE_MAX_BYTES || 32 * 1024 * 1024); // 32MB
const IMAGE_CACHE_TTL = 45 * 60 * 1000; // 45 menit (dulu 7 hari)

// ==========================================
// 💾 IMAGE DISK CACHE (L2) — bertahan restart
// RAM dibersihkan tiap restart PM2 → salinan di disk
// dipakai ulang supaya tidak ada gelombang ambil ulang.
// ==========================================
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const IMAGE_DISK_CACHE_DIR =
  process.env.IMAGE_DISK_CACHE_DIR || path.join(__dirname, "image-cache");
const IMAGE_DISK_CACHE_MAX_BYTES =
  Number(process.env.IMAGE_DISK_CACHE_MAX_MB || 512) * 1024 * 1024;
const IMAGE_DISK_CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 hari (tetap < TTL edge CF)

let diskCacheReady = false;
try {
  fs.mkdirSync(IMAGE_DISK_CACHE_DIR, { recursive: true });
  diskCacheReady = true;
} catch {
  diskCacheReady = false;
}

function diskCacheFileFor(url) {
  const hash = crypto.createHash("sha1").update(url).digest("hex");
  return path.join(IMAGE_DISK_CACHE_DIR, `${hash}.img`);
}

// Format file: [4 byte panjang meta][meta JSON][bytes gambar]
function readDiskImageCache(url) {
  if (!diskCacheReady) return null;
  try {
    const file = diskCacheFileFor(url);
    const data = fs.readFileSync(file);
    if (data.length < 8) return null;
    const metaLen = data.readUInt32BE(0);
    if (metaLen <= 0 || metaLen > 4096 || 4 + metaLen >= data.length) return null;
    const meta = JSON.parse(data.toString("utf8", 4, 4 + metaLen));
    const age = Date.now() - (meta.ts || 0);
    if (age > IMAGE_DISK_CACHE_TTL || age < 0) {
      fs.promises.unlink(file).catch(() => {});
      return null;
    }
    const buffer = data.subarray(4 + metaLen);
    if (buffer.length < 512) return null;
    return { buffer, contentType: meta.contentType || "image/jpeg" };
  } catch {
    return null;
  }
}

function writeDiskImageCache(url, buffer, contentType) {
  if (!diskCacheReady || !Buffer.isBuffer(buffer)) return;
  try {
    const file = diskCacheFileFor(url);
    const meta = Buffer.from(
      JSON.stringify({
        ts: Date.now(),
        contentType: contentType || "image/jpeg",
        size: buffer.length,
      }),
      "utf8"
    );
    const head = Buffer.alloc(4);
    head.writeUInt32BE(meta.length, 0);
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFile(tmp, Buffer.concat([head, meta, buffer]), (err) => {
      if (err) {
        fs.promises.unlink(tmp).catch(() => {});
        return;
      }
      fs.rename(tmp, file, (err2) => {
        if (err2) fs.promises.unlink(tmp).catch(() => {});
        else scheduleDiskCachePrune();
      });
    });
  } catch {
    /* cache saja, gagal tidak fatal */
  }
}

// Buang file kedaluwarsa / lama kalau melewati kuota disk (maks 10 menit sekali)
let lastDiskCachePrune = 0;
function scheduleDiskCachePrune() {
  const now = Date.now();
  if (now - lastDiskCachePrune < 10 * 60 * 1000) return;
  lastDiskCachePrune = now;
  setImmediate(async () => {
    try {
      const names = await fs.promises.readdir(IMAGE_DISK_CACHE_DIR);
      const entries = [];
      let total = 0;
      for (const name of names) {
        if (!name.endsWith(".img")) continue;
        const file = path.join(IMAGE_DISK_CACHE_DIR, name);
        try {
          const st = await fs.promises.stat(file);
          if (st.size < 600) {
            await fs.promises.unlink(file);
            continue;
          }
          entries.push({ file, mtime: st.mtimeMs, size: st.size });
          total += st.size;
        } catch {
          /* file hilang di tengah jalan */
        }
      }
      const cutoff = Date.now() - IMAGE_DISK_CACHE_TTL;
      for (const e of entries) {
        if (e.mtime <= cutoff) {
          await fs.promises.unlink(e.file).catch(() => {});
          total -= e.size;
          e.size = 0;
        }
      }
      if (total > IMAGE_DISK_CACHE_MAX_BYTES) {
        entries.sort((a, b) => a.mtime - b.mtime);
        for (const e of entries) {
          if (total <= IMAGE_DISK_CACHE_MAX_BYTES) break;
          if (!e.size) continue;
          await fs.promises.unlink(e.file).catch(() => {});
          total -= e.size;
        }
      }
    } catch {
      /* prune terbaik saja */
    }
  });
}

function estimateBufferSize(buf) {
  if (!buf || !Buffer.isBuffer(buf)) return 0;
  return buf.byteLength + 200;
}

function evictImageCache(neededBytes = 0) {
  const now = Date.now();
  for (const [k, v] of imageCache) {
    if (now - v.ts > IMAGE_CACHE_TTL) {
      imageCacheSize -= v.size;
      imageCache.delete(k);
    }
  }
  const entries = [...imageCache.entries()].sort((a, b) => a[1].ts - b[1].ts);
  for (const [k, v] of entries) {
    if (imageCacheSize + neededBytes <= IMAGE_CACHE_MAX_BYTES) break;
    imageCacheSize -= v.size;
    imageCache.delete(k);
  }
}

function getImageCache(url) {
  if (!url) return null;
  const item = imageCache.get(url);
  if (item) {
    if (Date.now() - item.ts > IMAGE_CACHE_TTL) {
      imageCacheSize -= item.size;
      imageCache.delete(url);
    } else {
      item.ts = Date.now();
      return { buffer: item.buffer, contentType: item.contentType };
    }
  }
  // L2: disk — inilah yang bikin cache bertahan saat proses di-restart
  const disk = readDiskImageCache(url);
  if (!disk) return null;
  const size = estimateBufferSize(disk.buffer);
  if (size <= IMAGE_CACHE_MAX_BYTES) {
    evictImageCache(size);
    imageCacheSize += size;
    imageCache.set(url, {
      buffer: disk.buffer,
      contentType: disk.contentType,
      ts: Date.now(),
      size,
    });
  }
  return { buffer: disk.buffer, contentType: disk.contentType };
}

function setImageCache(url, buffer, contentType) {
  if (!url || !Buffer.isBuffer(buffer) || buffer.length < 512) return;
  const size = estimateBufferSize(buffer);
  if (size > 5 * 1024 * 1024) return;
  const previous = imageCache.get(url);
  if (previous) {
    imageCacheSize -= previous.size;
    imageCache.delete(url);
  }
  evictImageCache(size);
  imageCacheSize += size;
  imageCache.set(url, { buffer, contentType: contentType || 'image/jpeg', ts: Date.now(), size });
  writeDiskImageCache(url, buffer, contentType || 'image/jpeg');
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of imageCache) {
    if (now - v.ts > IMAGE_CACHE_TTL) {
      imageCacheSize -= v.size;
      imageCache.delete(k);
    }
  }
}, 10 * 60 * 1000).unref();

// Map Request Coalescing untuk melacak scrape yang sedang berjalan
const activeScrapes = new Map();

async function coalescedScrape(urlKey, scrapeFn) {
  if (activeScrapes.has(urlKey)) {
    vlog(`🔗 [Coalescing] Reusing active scrape promise for: ${urlKey}`);
    return activeScrapes.get(urlKey);
  }

  const promise = (async () => {
    try {
      return await scrapeFn();
    } catch (err) {
      throw err;
    }
  })();

  activeScrapes.set(urlKey, promise);

  try {
    return await promise;
  } finally {
    activeScrapes.delete(urlKey);
  }
}


// v7.kiryuu.to sekarang 301 ke v8 dan redirect-nya MEMBUANG query string
// (admin-ajax tanpa parameter → balas "0"), jadi daftar chapter selalu kosong.
// Pakai v8 langsung; masih bisa ditimpa lewat env kalau host pindah lagi.
const KIRYUU_BASE_URL = process.env.KIRYUU_BASE_URL || "https://v8.kiryuu.to";
const KIRYUU_PROXY_URLS = Array.from(
  new Set(
    [
      process.env.KIRYUU_PROXY_URL || "https://proxy.akunncoc992.workers.dev/?url=",
      process.env.KIRYUU_PROXY_ALT_URL || "https://proxy.kopipaitboskuh.workers.dev/?url=",
    ].filter(Boolean)
  )
);
const KIRYUU_PROXY_URL = KIRYUU_PROXY_URLS[0];
const kiryuuProxyCooldown = new Map();
const KIRYUU_PROXY_COOLDOWN_MS = 15 * 60 * 1000;

function getOrderedKiryuuProxies() {
  const now = Date.now();
  const ready = [];
  const cooled = [];
  for (const base of KIRYUU_PROXY_URLS) {
    const until = kiryuuProxyCooldown.get(base) || 0;
    if (until > now) cooled.push(base);
    else ready.push(base);
  }
  return ready.length ? [...ready, ...cooled] : KIRYUU_PROXY_URLS;
}

function markKiryuuProxyRateLimited(base) {
  if (base) kiryuuProxyCooldown.set(base, Date.now() + KIRYUU_PROXY_COOLDOWN_MS);
}
const YUUCDN_PROXY_URL =
  process.env.YUUCDN_PROXY_URL || "https://cdn.kopipaitboskuh.workers.dev";

// Sumber "Novel" sekarang scrape web.mgnovel.id (server-rendered, tanpa
// Cloudflare). Kontrak route /meionovels/* dipertahankan supaya frontend,
// riwayat, dan bookmark tetap memakai source id yang sama.
const MEIO_BASE_URL = "https://web.mgnovel.id";
const MEIO_PROXY_URL =
  process.env.MEIO_PROXY_URL || "https://proxy.kopipaitboskuh.workers.dev/?url=";

function toKomikuWorkerImageUrl(imageUrl, req) {
  if (!imageUrl) return "";
  return signImagePath(`${getRequestBaseUrl(req)}/komiku/image?url=${encodeURIComponent(imageUrl)}`);
}

function kiryuuHeaders(referer = `${KIRYUU_BASE_URL}/`) {
  return {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "Accept-Language": "id-ID,id;q=0.9,en;q=0.8,en-US;q=0.7",
    "Accept-Encoding": "gzip, deflate, br",
    Referer: referer,
    "Sec-Fetch-Dest": "image",
    "Sec-Fetch-Mode": "no-cors",
    "Sec-Fetch-Site": "same-site",
    Connection: "keep-alive",
    "Cache-Control": "max-age=0",
  };
}

function kiryuuUrl(path = "/") {
  if (!path) return "";
  if (path.startsWith("//")) return `https:${path}`;
  return path.startsWith("http") ? path : `${KIRYUU_BASE_URL}${path}`;
}

function buildKiryuuProxyUrl(base, url, referer = `${KIRYUU_BASE_URL}/`) {
  if (!base) return "";
  const separator = base.includes("?") ? "" : "?url=";
  let target = `${base}${separator}${encodeURIComponent(url)}`;
  if (referer) {
    target += `&referer=${encodeURIComponent(referer)}`;
  }
  return target;
}

function kiryuuProxyUrl(url, referer = `${KIRYUU_BASE_URL}/`) {
  const active = getOrderedKiryuuProxies()[0];
  return buildKiryuuProxyUrl(active, url, referer);
}

function toKiryuuProxyUrl(url) {
  if (!url) return "";
  const targetUrl = kiryuuUrl(String(url).trim());
  return kiryuuProxyUrl(targetUrl) || targetUrl;
}

function getRequestBaseUrl(req) {
  // URL gambar di dalam payload IKUT DI-CACHE, jadi kalau diturunkan dari host
  // request, satu request lewat 127.0.0.1 (health check / tes lokal) akan
  // meracuni cache: publik dilayani URL "http://127.0.0.1:3012/..." dan gambar
  // mati untuk semua orang. Pakai base kanonik dari env bila tersedia.
  const canonical = String(process.env.PUBLIC_IMAGE_BASE || "").trim();
  if (canonical) return canonical.replace(/\/+$/, "");
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwardedProto)
    ? forwardedProto[0]
    : String(forwardedProto || req.protocol || "http").split(",")[0].trim();
  return `${proto}://${req.get("host")}`;
}

function getOriginalKiryuuImageUrl(url = "") {
  const value = String(url).trim();
  if (!value) return "";

  try {
    const parsed = new URL(value);
    const proxiedUrl = parsed.searchParams.get("url");
    if (proxiedUrl && parsed.hostname.includes("workers.dev")) {
      return proxiedUrl;
    }
  } catch {
    return kiryuuUrl(value);
  }

  return kiryuuUrl(value);
}

function isKiryuuImageHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "kiryuu.to" || host.endsWith(".kiryuu.to") || host === "kiryuu.org" || host.endsWith(".kiryuu.org") || host === "kiryuu.io" || host.endsWith(".kiryuu.io") || host === "kiryuu.id" || host.endsWith(".kiryuu.id");
  } catch { return false; }
}

function toKiryuuBackendImageUrl(url, req) {
  const originalUrl = getOriginalKiryuuImageUrl(url);
  if (!originalUrl) return "";
  // Cuma yuucdn.com yang perlu proxy di payload — lainnya direct.
  // Endpoint /kiryuu/image tetap menerima kiryuu.to sebagai kandidat cadangan
  // yang dibangun frontend (direct gagal -> proxy), supaya egress VPS hanya
  // terpakai saat benar-benar dibutuhkan.
  if (originalUrl.includes("yuucdn.com")) {
    return signImagePath(`${getRequestBaseUrl(req)}/kiryuu/image?url=${encodeURIComponent(originalUrl)}`);
  }
  return originalUrl;
}

/**
 * Cek cepat apakah gambar pertama chapter masih hidup di CDN sumber.
 * Dipakai untuk menandai chapter lama Kiryuu yang asetnya sudah 403.
 * Hanya satu permintaan HEAD (fallback GET 1 byte) per chapter, hasilnya
 * ikut tersimpan di cache chapter 30 menit.
 */
async function probeKiryuuChapterImages(chapter) {
  const images = Array.isArray(chapter?.images) ? chapter.images : [];
  const target = images.find((img) => typeof img === "string" && /^https?:\/\//i.test(img));
  if (!target) return { status: 0, broken: false };

  const referer = KIRYUU_BASE_URL + "/";
  try {
    let response = await axios({
      method: "HEAD",
      url: target,
      headers: kiryuuHeaders(referer),
      timeout: 8000,
      validateStatus: () => true,
    });
    if (response.status === 405 || response.status === 501) {
      response = await axios({
        method: "GET",
        url: target,
        headers: { ...kiryuuHeaders(referer), Range: "bytes=0-1023" },
        timeout: 8000,
        responseType: "arraybuffer",
        validateStatus: () => true,
      });
    }
    return { status: response.status, broken: response.status >= 400 };
  } catch {
    // Jaringan bermasalah: jangan salah tuduh sumber rusak.
    return { status: 0, broken: false };
  }
}

function rewriteKiryuuImages(payload, req) {
  if (Array.isArray(payload)) {
    return payload.map((item) => rewriteKiryuuImages(item, req));
  }

  if (!payload || typeof payload !== "object") return payload;

  const rewritten = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "images" && Array.isArray(value)) {
      rewritten[key] = value.map((img) => typeof img === "string" ? toKiryuuBackendImageUrl(img, req) : img);
      continue;
    }

    if ((key === "image" || key === "thumbnail") && typeof value === "string") {
      rewritten[key] = toKiryuuBackendImageUrl(value, req);
      continue;
    }

    if (value && typeof value === "object") {
      rewritten[key] = rewriteKiryuuImages(value, req);
      continue;
    }

    rewritten[key] = value;
  }

  return rewritten;
}

function toDoujindesuBackendImageUrl(url, req) {
  if (!url) return "";
  let targetUrl = url;
  if (targetUrl.includes("desu.photos/uploads/")) {
    targetUrl = targetUrl.replace("desu.photos/uploads/", "desu.photos/storage/uploads/");
  }
  return signImagePath(`${getRequestBaseUrl(req)}/doujindesu/image?url=${encodeURIComponent(targetUrl)}`);
}

function rewriteDoujindesuImages(payload, req) {
  if (Array.isArray(payload)) {
    return payload.map((item) => {
      if (typeof item === "string" && (item.includes("desu.photos") || item.includes("doujin.desu.xxx"))) {
        return toDoujindesuBackendImageUrl(item, req);
      }
      return rewriteDoujindesuImages(item, req);
    });
  }

  if (!payload || typeof payload !== "object") {
    if (typeof payload === "string" && (payload.includes("desu.photos") || payload.includes("doujin.desu.xxx"))) {
      return toDoujindesuBackendImageUrl(payload, req);
    }
    return payload;
  }

  const rewritten = {};
  for (const [key, value] of Object.entries(payload)) {
    if ((key === "image" || key === "thumbnail" || key === "cover") && typeof value === "string") {
      rewritten[key] = toDoujindesuBackendImageUrl(value, req);
      continue;
    }

    if (key === "images" && Array.isArray(value)) {
      rewritten[key] = value.map(img => typeof img === "string" ? toDoujindesuBackendImageUrl(img, req) : img);
      continue;
    }

    if (value && typeof value === "object") {
      rewritten[key] = rewriteDoujindesuImages(value, req);
      continue;
    }

    rewritten[key] = value;
  }

  return rewritten;
}

function isCloudflareChallenge(html = "") {
  return /Just a moment|cf_chl|challenge-platform|Enable JavaScript and cookies/i.test(
    String(html),
  );
}

// Pangkas pesan error supaya log tidak dibanjiri body HTML/Buffer mentah.
// Axios menempelkan seluruh response body ke err.message pada error HTTP,
// sehingga satu kegagalan Cloudflare bisa menulis ratusan KB ke log.
const LOG_ERR_MAX = Number(process.env.LOG_ERR_MAX || 180);
function shortErr(err) {
  if (err == null) return "unknown";
  let msg;
  if (typeof err === "string") msg = err;
  else msg = err.response?.status || err.statusCode || err.code || err.message || String(err);
  msg = String(msg).replace(/\s+/g, " ").trim();
  return msg.length > LOG_ERR_MAX ? msg.slice(0, LOG_ERR_MAX) + "…" : msg;
}

// === meionovels.com ===
// Sumber ini kena Cloudflare Managed Challenge. Urutan strategi:
//   proxy worker (tembus) -> direct axios -> cloudscraper.
// HTML Madara hasil proxy = konten asli, jadi selektor lama tetap valid.
const MEIO_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
  Referer: `${MEIO_BASE_URL}/`,
};

function meioProxyUrl(url, referer = `${MEIO_BASE_URL}/`) {
  if (!MEIO_PROXY_URL) return "";
  const separator = MEIO_PROXY_URL.includes("?") ? "" : "?url=";
  return `${MEIO_PROXY_URL}${separator}${encodeURIComponent(url)}&referer=${encodeURIComponent(referer)}`;
}

async function meioFetch(url, options = {}) {
  const perAttemptTimeout = options.timeout || 20000;
  // Anggaran total supaya request gagal tidak menahan event loop sampai 60s.
  const totalBudget = options.totalTimeout || 30000;
  const method = (options.method || "GET").toUpperCase();
  const headers = { ...MEIO_HEADERS, ...(options.headers || {}) };
  const body = options.data;

  const attempts = [];
  attempts.push({
    label: "direct",
    run: async (timeout) => {
      const { data } = await axios.request({
        url,
        method,
        data: body,
        headers,
        timeout,
        maxRedirects: 5,
      });
      return data;
    },
  });

  const proxiedUrl = meioProxyUrl(url);
  if (proxiedUrl) {
    attempts.push({
      label: "proxy",
      run: async (timeout) => {
        const { data } = await axios.request({
          url: proxiedUrl,
          method,
          data: body,
          headers,
          timeout,
        });
        return data;
      },
    });
  }

  attempts.push({
    label: "cloudscraper",
    run: async (timeout) => {
      // cloudscraper 4.x tidak punya `.request()` lagi (API-nya hanya .get/.post
      // dan mengembalikan HTML sebagai string). Memanggil .request() selalu
      // melempar "cloudscraper.request is not a function" sehingga jalur
      // terakhir ini tidak pernah dipakai — biang error Komiku/meionovels.
      const verb = String(method || "GET").toUpperCase();
      const options = { headers, timeout };
      let result;
      if (verb === "POST") {
        // `request` di balik cloudscraper hanya menerima string/Buffer untuk
        // body. Objek apa adanya memicu ERR_INVALID_ARG_TYPE.
        const payload =
          body == null
            ? undefined
            : typeof body === "string" || Buffer.isBuffer(body)
              ? body
              : JSON.stringify(body);
        result = await cloudscraper.post(url, { ...options, body: payload });
      } else {
        result = await cloudscraper.get(url, options);
      }
      if (typeof result === "string") return result;
      return (result && typeof result.body === "string" && result.body) || "";
    },
  });

  const errors = [];
  const startedAt = Date.now();
  for (const attempt of attempts) {
    const elapsed = Date.now() - startedAt;
    if (elapsed >= totalBudget) {
      errors.push(`${attempt.label}:skipped-budget-exceeded`);
      continue;
    }
    const attemptTimeout = Math.min(perAttemptTimeout, totalBudget - elapsed);
    try {
      const html = await attempt.run(attemptTimeout);
      if (typeof html === "string" && html.trim() && !isCloudflareChallenge(html)) {
        return html;
      }
      errors.push(`${attempt.label}:cloudflare-challenge`);
    } catch (err) {
      errors.push(`${attempt.label}:${shortErr(err)}`);
    }
  }

  throw new Error(`Meionovels fetch gagal (${url}): ${errors.join(" -> ")}`);
}

// Thumbnail meionovels.com juga kena Cloudflare (403 kalau diakses langsung),
// jadi URL-nya dibelokkan lewat proxy image backend ini.
function meioImageUrl(imageUrl, req) {
  if (!imageUrl) return "";
  const target = String(imageUrl).trim();
  if (!target.includes("meionovels.com")) return target;
  return signImagePath(`${getRequestBaseUrl(req)}/meionovels/image?url=${encodeURIComponent(target)}`);
}

// Rewrite thumbnail harus jalan di SETIAP response (termasuk cache-hit),
// karena URL proxy bergantung host pemanggil. Data di cache selalu mentah.
function rewriteMeioListPayload(payload, req) {
  if (!payload || !Array.isArray(payload.data)) return payload;
  return {
    ...payload,
    data: payload.data.map((item) => ({
      ...item,
      image: meioImageUrl(item.image, req),
    })),
  };
}

function rewriteMeioDetailPayload(payload, req) {
  if (!payload || !payload.success || !payload.data) return payload;
  return {
    ...payload,
    data: { ...payload.data, image: meioImageUrl(payload.data.image, req) },
  };
}

async function kiryuuFetch(url, options = {}) {
  const targetUrl = kiryuuUrl(url);
  const referer = options.referer || `${KIRYUU_BASE_URL}/`;
  const headers = {
    ...kiryuuHeaders(referer),
    ...(options.headers || {}),
  };
  const attempts = [];

  const perAttemptTimeout = options.timeout || 20000;
  // Anggaran waktu total untuk SEMUA strategi. Mencegah satu request yang gagal
  // menahan event loop sampai 60s (3 strategi x 20s) yang membuat CPU 100%.
  const totalBudget = options.totalTimeout || 25000;

  const proxyBases = getOrderedKiryuuProxies();
  proxyBases.forEach((base, idx) => {
    const proxiedUrl = buildKiryuuProxyUrl(base, targetUrl, referer);
    if (!proxiedUrl) return;
    attempts.push({
      label: idx === 0 ? "proxy" : `proxy-${idx + 1}`,
      run: async (timeout) => {
        try {
          const { data } = await axios.get(proxiedUrl, {
            headers,
            timeout: timeout || perAttemptTimeout,
          });
          if (typeof data === "string" && /error code:\s*1027/i.test(data)) {
            markKiryuuProxyRateLimited(base);
            throw new Error("worker-quota-1027");
          }
          return data;
        } catch (err) {
          if (err?.response?.status === 429) {
            markKiryuuProxyRateLimited(base);
          }
          throw err;
        }
      },
    });
  });

  attempts.push({
    label: "direct",
    run: async () => {
      const { data } = await axios.get(targetUrl, {
        headers,
        timeout: perAttemptTimeout,
        maxRedirects: 5,
      });
      return data;
    },
  });

  attempts.push({
    label: "cloudscraper",
    run: async () =>
      cloudscraper.get(targetUrl, {
        headers,
        timeout: perAttemptTimeout,
      }),
  });

  const errors = [];
  const startedAt = Date.now();
  for (const attempt of attempts) {
    const elapsed = Date.now() - startedAt;
    if (elapsed >= totalBudget) {
      errors.push(`${attempt.label}:skipped-budget-exceeded`);
      continue;
    }
    // Sisa anggaran: strategi terakhir tidak boleh melebihi totalBudget.
    const attemptTimeout = Math.min(perAttemptTimeout, totalBudget - elapsed);
    try {
      const html = await attempt.run(attemptTimeout);
      if (typeof html === "string" && html.trim() && !isCloudflareChallenge(html)) {
        return html;
      }
      errors.push(`${attempt.label}:cloudflare-challenge`);
    } catch (err) {
      errors.push(`${attempt.label}:${shortErr(err)}`);
    }
  }

  throw new Error(`Kiryuu fetch gagal (${targetUrl}): ${errors.join(" -> ")}`);
}




function convertTimeToID(text) {
  return text
    .replace(/seconds? ago/i, "detik lalu")
    .replace(/minutes? ago/i, "menit lalu")
    .replace(/hours? ago/i, "jam lalu")
    .replace(/days? ago/i, "hari lalu")
    .replace(/weeks? ago/i, "minggu lalu")
    .replace(/months? ago/i, "bulan lalu")
    .replace(/years? ago/i, "tahun lalu");
}

// Konversi ISO timestamp (dari REST "modified") -> "X menit lalu"
function isoToRelativeID(iso) {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (isNaN(then)) return "";
  const diff = Math.max(0, Date.now() - then);
  const min = Math.floor(diff / 60000);
  if (min < 1) return "Baru saja";
  if (min < 60) return `${min} menit lalu`;
  const jam = Math.floor(min / 60);
  if (jam < 24) return `${jam} jam lalu`;
  const hari = Math.floor(jam / 24);
  if (hari < 30) return `${hari} hari lalu`;
  const bulan = Math.floor(hari / 30);
  if (bulan < 12) return `${bulan} bulan lalu`;
  return `${Math.floor(bulan / 12)} tahun lalu`;
}

// =====================================================
// 🎛️ KIRYUU FILTER via WP REST API
// Kiryuu React/JS-rendered; GET/ajax HTML filter tidak jalan.
// WP REST API terbuka: /wp-json/wp/v2/{manga,genre,manga-status,manga-type}
// =====================================================
async function fetchKiryuuJson(path, { timeout = 15000 } = {}) {
  const url = `${KIRYUU_BASE_URL}${path}`;
  const raw = await kiryuuFetch(url, { timeout });
  return JSON.parse(String(raw));
}

async function scrapeKiryuuFilters() {
  try {
    const toOptions = (terms) =>
      (Array.isArray(terms) ? terms : [])
        .filter((t) => t && t.slug && t.name)
        .map((t) => ({ value: t.slug, label: String(t.name).replace(/&amp;/g, "&") }));

    const [genreRaw, statusRaw, typeRaw] = await Promise.all([
      fetchKiryuuJson("/wp-json/wp/v2/genre?per_page=100&orderby=name&order=asc&_fields=id,slug,name"),
      fetchKiryuuJson("/wp-json/wp/v2/manga-status?per_page=50&_fields=id,slug,name").catch(() => []),
      fetchKiryuuJson("/wp-json/wp/v2/manga-type?per_page=50&_fields=id,slug,name").catch(() => []),
    ]);

    const genre = toOptions(genreRaw);
    const status = toOptions(statusRaw).filter((o) => o.value);
    const tipe = toOptions(typeRaw).filter((o) => o.value);

    return {
      tipe: [{ value: "", label: "Tipe" }, ...tipe],
      status: [{ value: "", label: "Status" }, ...status],
      genre: [{ value: "", label: "Genre 1" }, ...genre],
      genre2: [{ value: "", label: "Genre 2" }, ...genre],
      orderby: [
        { value: "", label: "Default" },
        { value: "modified", label: "Update" },
        { value: "date", label: "Ditambahkan" },
        { value: "title", label: "A-Z" },
      ],
    };
  } catch (err) {
    console.error("❌ Kiryuu filter scrape error:", err.message);
    return {};
  }
}

// Cache slug->id genre map (dipakai buat translate filter genre[] frontend)
let kiryuuTermCache = { at: 0, genre: {}, status: {}, type: {} };
async function getKiryuuTermMaps() {
  if (Date.now() - kiryuuTermCache.at < 43200000 && Object.keys(kiryuuTermCache.genre).length) {
    return kiryuuTermCache;
  }
  const build = (terms) => {
    const m = {};
    (Array.isArray(terms) ? terms : []).forEach((t) => {
      if (t && t.slug) m[t.slug] = t.id;
    });
    return m;
  };
  const [g, s, t] = await Promise.all([
    fetchKiryuuJson("/wp-json/wp/v2/genre?per_page=100&_fields=id,slug").catch(() => []),
    fetchKiryuuJson("/wp-json/wp/v2/manga-status?per_page=50&_fields=id,slug").catch(() => []),
    fetchKiryuuJson("/wp-json/wp/v2/manga-type?per_page=50&_fields=id,slug").catch(() => []),
  ]);
  kiryuuTermCache = { at: Date.now(), genre: build(g), status: build(s), type: build(t) };
  return kiryuuTermCache;
}

async function scrapeKiryuuPustakaFilter({ orderby, tipe, genre, genre2, status, page = 1 } = {}) {
  try {
    const maps = await getKiryuuTermMaps();

    const params = new URLSearchParams();
    params.append("per_page", "24");
    params.append("page", String(Math.max(1, page)));
    params.append("_fields", "id,slug,link,title,modified,yoast_head_json,manga-status");

    // genre[]: frontend kirim slug -> REST butuh term id
    const genreIds = [];
    [genre, genre2].forEach((g) => {
      if (g && maps.genre[g]) genreIds.push(maps.genre[g]);
    });
    if (genreIds.length) params.append("genre", genreIds.join(","));

    if (status && maps.status[status]) params.append("manga-status", maps.status[status]);
    if (tipe && maps.type[tipe]) params.append("manga-type", maps.type[tipe]);

    // orderby: default frontend "modified"/kosong -> modified (komik terbaru)
    const ob = !orderby || orderby === "modified" ? "modified" : orderby;
    params.append("orderby", ob);
    params.append("order", "desc");

    const arr = await fetchKiryuuJson(`/wp-json/wp/v2/manga?${params.toString()}`, { timeout: 15000 });
    const items = Array.isArray(arr) ? arr : [];

    const results = items.map((m) => {
      const title = String(m?.title?.rendered || "").replace(/&#0?38;|&amp;/g, "&").trim();
      const link = m?.link || `${KIRYUU_BASE_URL}/manga/${m?.slug}/`;
      const og = m?.yoast_head_json?.og_image;
      const image = Array.isArray(og) && og[0]?.url ? og[0].url : "";
      return {
        source: "kiryuu",
        title,
        slug: m?.slug || "",
        image,
        detail_link: link,
        info: isoToRelativeID(m?.modified),
        chapter_terbaru: "",
      };
    }).filter((x) => x.title && x.slug);

    // hasMore: kalau balik penuh 24 item, kemungkinan ada halaman berikutnya
    const hasMore = items.length >= 24;

    return { data: results, hasMore };
  } catch (err) {
    console.error("❌ Kiryuu pustaka-filter error:", err.message);
    return { data: [], hasMore: false };
  }
}

async function scrapeKiryuuPustaka({ page = 1 } = {}) {
  try {
    const url = page === 1 ? "/latest/" : `/latest/?the_page=${page}`;

    vlog("Kiryuu terbaru URL:", kiryuuUrl(url));

    const data = await kiryuuFetch(url, { timeout: 20000 });

    const $ = cheerio.load(data);
    const results = [];

    $("#search-results > div").each((_, el) => {
      const title = $(el).find("h1").first().text().trim();

      const link = $(el).find("a[href*='/manga/']").first().attr("href");

      const image = toKiryuuProxyUrl($(el).find("img").first().attr("src") || "");

      // ambil slug
      const slug = link?.split("/manga/")[1]?.split("?")[0]?.replace(/\/$/, "");

      const typeGenre =
        $(el).find("span img").attr("alt") ||
        $(el)
          .find("img[alt='manga'], img[alt='manhwa'], img[alt='manhua']")
          .attr("alt") ||
        "";
      // ================= CHAPTER =================
      const chapters = [];

      $(el)
        .find("a.link-self")
        .each((i, ch) => {
          const chTitle = $(ch).find("p").text().trim();
          const chLink = $(ch).attr("href");

          const rawTime = $(ch).find("time").text().trim();
          const timeText = convertTimeToID(rawTime);
          const timeISO = $(ch).find("time").attr("datetime") || "";

          chapters.push({
            title: chTitle,

            link: chLink,
            time: timeText,
            time_iso: timeISO,
          });
        });

      // ambil terbaru
      const latest = chapters[0] || {};
      const oldest = chapters[chapters.length - 1] || {};

      if (!title || !link) return;

      results.push({
        source: "kiryuu",
        title,
        slug,
        image,
        detail_link: link,

        description: "",
        type_genre: typeGenre,

        info: latest.time || "", // 🔥 INI TIME UPDATE

        chapter_awal: oldest.title || "",
        chapter_terbaru: latest.title || "",

        chapters,
      });
    });

    // ================= PAGINATION =================
    let totalPages = 1;

    const pages = [];
    $(".flex.items-center.gap-2 a").each((_, el) => {
      const text = $(el).text().trim();
      if (/^\d+$/.test(text)) {
        pages.push(parseInt(text));
      }
    });

    if (pages.length) {
      totalPages = Math.max(...pages);
    }

    return {
      success: true,
      meta: {
        currentPage: page,
        totalPages,
        totalItems: results.length,
      },
      data: results,
    };
  } catch (err) {
    console.error("Kiryuu terbaru error:", err.message);

    return {
      success: false,
      meta: {
        currentPage: page,
        totalPages: 1,
        totalItems: 0,
      },
      data: [],
    };
  }
}

async function scrapeKiryuuDetail(url) {
  try {
    const data = await kiryuuFetch(url, { timeout: 20000 });

    const $ = cheerio.load(data);

    const title = $("h1").first().text().trim();

    const thumbnail = toKiryuuProxyUrl($("img.wp-post-image").attr("src") || "");

    // ================= INFO =================
    const getInfo = (label) => {
      return $(`h4:contains("${label}")`)
        .parent()
        .find("p")
        .first()
        .text()
        .trim();
    };

    const type = getInfo("Type");
    const release = getInfo("Released");
    const lastUpdate = getInfo("Last Updates");

    const rating = $('[itemprop="ratingValue"]').attr("content") || "";

    // ================= GENRES =================
    const genres = $('[itemprop="genre"] span')
      .map((i, el) => $(el).text().trim())
      .get();

    // ================= SYNOPSIS =================
    const synopsis =
      $('[itemprop="description"]').first().text().trim() ||
      "Tidak ada sinopsis.";

    // ================= CHAPTER =================
    // ================= CHAPTER =================
    const chapters = [];
    let kiryuuMangaId = null;

    try {
      const bodyClass = $("body").attr("class") || "";
      const matchId = bodyClass.match(/postid-(\d+)/);

      const manga_id = matchId ? matchId[1] : null;
      kiryuuMangaId = manga_id;

      if (manga_id) {
        const ajaxUrl = `${KIRYUU_BASE_URL}/wp-admin/admin-ajax.php?manga_id=${manga_id}&page=1&action=chapter_list`;

        const chapterHTML = await kiryuuFetch(ajaxUrl, {
          referer: url,
          timeout: 20000,
          headers: {
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "X-Requested-With": "XMLHttpRequest",
          },
        });

        const $$ = cheerio.load(chapterHTML);

        $$("#chapter-list > div").each((i, el) => {
          const chapter = $$(el);

          const title = chapter.find("span").first().text().trim();
          const link = chapter.find("a").attr("href") || "";
          const rawDate = chapter.find("time").text().trim();
          const date = convertTimeToID(rawDate);


          // ambil link download dari button onclick
          const onclick = chapter.find("button").attr("onclick") || "";
          const download = onclick.match(/location\.href='(.*?)'/)?.[1] || "";
          const slug = link?.split("/manga/")[1]?.replace(/\/$/, "");
          chapters.push({
            title,
            slug,
            link,
            date,
          });
        });
      }
    } catch (err) {
      console.log("Gagal ambil daftar chapter Kiryuu:", err.message);
    }

    // chapters.reverse();
    return {
      success: true,
      data: {
        title: title || "",
        thumbnail: thumbnail || "",
        type: type || "",
        status: "-", // kiryuu ga ada status

        // ⚠️ tetap samakan field
        Pengarang: "-",
        Umur: rating || "-",
        Konsep: release || "-",

        genres: genres || [],
        synopsis: synopsis || "",

        info: lastUpdate || "", // 🔥 ini TIME UPDATE

        total_chapter: chapters.length, // ✅ isi otomatis
        manga_id: kiryuuMangaId,
        chapters: chapters,
      },
    };
  } catch (err) {
    console.error("Kiryuu detail error:", err.message);

    return {
      success: false,
      message: "Gagal scrape detail.",
    };
  }
}

async function scrapeKiryuuChapter(url) {
  try {
    const data = await kiryuuFetch(url, { timeout: 20000 });

    const $ = cheerio.load(data);

    // ================= CLEAN IMAGE =================
    const cleanImageUrl = (url) => {
      return url.replace(/\s+/g, "").trim();
    };

    // ================= IMAGES =================
    const images = [];

    $("section[data-image-data='1'] img").each((i, el) => {
      let src = $(el).attr("src") || "";

      src = cleanImageUrl(src);

      if (src.startsWith("//")) {
        src = "https:" + src;
      }

      if (src) images.push(kiryuuUrl(src));
    });

    // ================= TITLE =================
    const title = $("h1").first().text().trim();

    // ================= NAVIGATION =================
    const cleanLink = (link) => {
      if (!link) return null;

      link = link.trim();

      // ❌ buang link palsu
      if (
        link === "#" ||
        link.startsWith("#") ||
        link.startsWith("javascript")
      ) {
        return null;
      }

      return link.replace(/^https?:\/\/[^/]+\/manga\//, "").replace(/\/$/, "");
    };

    const prev = cleanLink($("a[aria-label='Prev']").attr("href"));
    const next = cleanLink($("a[aria-label='Next']").attr("href"));

    // ================= MANGA ID =================
    const parts = url.split("/").filter(Boolean);
    const mangaId = parts[parts.indexOf("manga") + 1];

    // ================= SLUG =================
    const chapterSlug = url
      .replace(/^https?:\/\/[^/]+\/manga\//, "")
      .replace(/\/$/, "");

    return {
      success: true,
      mangaId,
      chapterSlug,
      currentChapter: title,
      prev,
      next,
      back_to_detail: `${KIRYUU_BASE_URL}/manga/${mangaId}/`,
      totalImages: images.length,
      images,
    };
  } catch (err) {
    console.error("Kiryuu chapter error:", err.message);
    return {
      success: false,
      message: err.message,
    };
  }
}

// =======================================================
// 📖 SCRAPER: TERBARU KOMIK - KOMIKU
// =======================================================

// komiku.org dilindungi Cloudflare "Attention Required" yang memblokir IP
// datacenter (axios & cloudscraper sama-sama 403). Pola sama seperti meio:
//   proxy worker (tembus) -> direct axios -> cloudscraper.
const KOMIKU_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
  Referer: "https://komiku.org/",
};

function komikuProxyUrl(url) {
  if (!MEIO_PROXY_URL) return "";
  const separator = MEIO_PROXY_URL.includes("?") ? "" : "?url=";
  return `${MEIO_PROXY_URL}${separator}${encodeURIComponent(url)}&referer=${encodeURIComponent("https://komiku.org/")}`;
}

async function komikuFetch(url, options = {}) {
  const perAttemptTimeout = options.timeout || 20000;
  const totalBudget = options.totalTimeout || 30000;
  const headers = { ...KOMIKU_HEADERS, ...(options.headers || {}) };

  const attempts = [];
  const proxiedUrl = komikuProxyUrl(url);
  if (proxiedUrl) {
    attempts.push({
      label: "proxy",
      run: async (timeout) => {
        const { data } = await axios.get(proxiedUrl, { headers, timeout });
        return data;
      },
    });
  }
  attempts.push({
    label: "direct",
    run: async (timeout) => {
      const { data } = await axios.get(url, { headers, timeout, maxRedirects: 5 });
      return data;
    },
  });
  attempts.push({
    label: "cloudscraper",
    // cloudscraper 4.x tidak punya `.request()`; pakai method-specific call.
    run: async (timeout) => cloudscraper.get({ uri: url, headers, timeout }),
  });

  const errors = [];
  const startedAt = Date.now();
  for (const attempt of attempts) {
    const elapsed = Date.now() - startedAt;
    if (elapsed >= totalBudget) {
      errors.push(`${attempt.label}:skipped-budget-exceeded`);
      continue;
    }
    const attemptTimeout = Math.min(perAttemptTimeout, totalBudget - elapsed);
    try {
      const html = await attempt.run(attemptTimeout);
      if (typeof html === "string" && html.length > 500 && !/Attention Required|Just a moment/i.test(html.slice(0, 2000))) {
        return html;
      }
      errors.push(`${attempt.label}:blocked-or-empty`);
    } catch (err) {
      errors.push(`${attempt.label}:${String(err.message).slice(0, 80)}`);
    }
  }
  throw new Error(`Komiku fetch gagal (${errors.join("; ")})`);
}

async function scrapeKomikuTerbaru() {
  try {
    const url = "https://komiku.org/";
    vlog(`🕷️ Mengambil data dari ${url}...`);

    const data = await komikuFetch(url);

    const $ = cheerio.load(data);
    const results = [];

    $("#Terbaru .ls2-wrap article.ls2").each((_, el) => {
      const element = $(el);

      // Link & image
      const link = element.find(".ls2v a").attr("href") || "";
      const imgEl = element.find(".ls2v img");
      const image =
        imgEl.attr("data-src") ||
        imgEl.attr("data-lazy-src") ||
        imgEl.attr("src") ||
        "";

      // Title
      const title = element.find(".ls2j h3 a").text().trim();

      // Genre & waktu — dari .ls2t, contoh: "Romantis · 49 detik lalu"
      const ls2tRaw = element.find(".ls2t").text().trim();
      const ls2tParts = ls2tRaw.split("·").map((s) => s.trim());
      const genre = ls2tParts[0] || "";
      const waktu = ls2tParts[1] || "";

      // Chapter
      const chapterEl = element.find(".ls2j a.ls2l");
      const chapterTitle = chapterEl.text().trim();
      const chapterLink = chapterEl.attr("href") || "";

      // Up badge
      const up = element.find(".ls2v .up").text().trim() || "";

      // Flag / origin (jp, kr, cn)
      const flagSrc = element.find(".ls2v img.flag").attr("src") || "";
      const flagMatch = flagSrc.match(/\/([a-z]{2})\.png$/);
      const origin = flagMatch ? flagMatch[1].toUpperCase() : "";

      const fullLink = link.startsWith("http")
        ? link
        : `https://komiku.org${link}`;

      const slug = fullLink
        .replace("https://komiku.org/manga/", "")
        .replace(/\//g, "");

      const fullChapterLink = chapterLink.startsWith("http")
        ? chapterLink
        : `https://komiku.org${chapterLink}`;

      results.push({
        title,
        slug,
        link: fullLink,
        image: image.startsWith("http") ? image : `https://komiku.org${image}`,
        genre,
        waktu,
        origin,
        chapter_terbaru: chapterTitle,
        chapter_link: fullChapterLink,
        up,
      });
    });

    vlog(`✅ Berhasil ambil ${results.length} komik terbaru`);
    return results;
  } catch (error) {
    console.error("❌ Gagal scraping Komiku:", error.message);
    return [];
  }
}

async function scrapeKomikuPopuler(tipe = "semua") {
  try {
    const url = "https://komiku.org/";
    const data = await komikuFetch(url);

    const $ = cheerio.load(data);
    const results = [];

    // Semua artikel ada di satu container (#ls12-baru), difilter lewat data-tipe
    // Catatan: komiku.org tidak lagi punya #Komik_Populer; section populer/rekomendasi
    // sekarang ada di #ls12-baru (di dalam #Rekomendasi_Komik).
    const selector =
      tipe === "semua"
        ? "#ls12-baru article.ls2"
        : `#ls12-baru article.ls2[data-tipe="${tipe}"]`;

    $(selector).each((_, el) => {
      const element = $(el);
      const link = element.find(".ls2v a").attr("href") || "";
      const imgEl = element.find(".ls2v img");
      const image =
        imgEl.attr("data-src") ||
        imgEl.attr("data-lazy-src") ||
        imgEl.attr("src") ||
        "";

      const title = element.find(".ls2j h3 a").text().trim();

      // Format di #ls12-baru hanya genre, contoh: "Fantasi" (tanpa views).
      // Halaman komiku.org tidak lagi mengekspos jumlah views di section ini,
      // jadi nilai kosong lebih jujur daripada string palsu.
      const ls2tRaw = element.find(".ls2t").text().trim();
      const ls2tParts = ls2tRaw.split("·").map((s) => s.trim());
      const genre = ls2tParts[0] || "";
      const views = ls2tParts[1] || "";
      const chapterEl = element.find(".ls2j a.ls2l");
      const chapterTitle = chapterEl.text().trim();
      const chapterLink = chapterEl.attr("href") || "";

      const dataTipe = element.attr("data-tipe") || "";

      const flagSrc = element.find(".ls2v img.flag").attr("src") || "";
      const flagMatch = flagSrc.match(/\/([a-z]{2})\.png$/);
      const origin = flagMatch ? flagMatch[1].toUpperCase() : "";

      results.push({
        title,
        link: link.startsWith("http") ? link : `https://komiku.org${link}`,
        image: image.startsWith("http") ? image : `https://komiku.org${image}`,
        genre,
        views,
        tipe: dataTipe,
        origin,
        chapter_terbaru: chapterTitle,
        chapter_link: chapterLink.startsWith("http")
          ? chapterLink
          : `https://komiku.org${chapterLink}`,
      });
    });

    return results;
  } catch (err) {
    console.error("Gagal scrape populer:", err.message);
    return [];
  }
}

// =======================================================
// 📖 SCRAPER: DETAIL KOMIK
// =======================================================
async function scrapeKomikuDetail(url) {
  try {
    const data = await komikuFetch(url);

    const $ = cheerio.load(data);

    const title = $("h1").first().text().trim();
    const thumbnail = $(".ims img").attr("src") || "";
    const info = {};

    $(".inftable tr").each((_, el) => {
      const key = $(el).find("td").first().text().replace(":", "").trim();
      const value = $(el).find("td").last().text().trim();

      if (key && value) {
        info[key.toLowerCase()] = value;
      }
    });
    const status =
      $(".inftable td:contains('Status')").next().text().trim() || "";
    const synopsis =
      $("#Sinopsis").next("p").text().trim() ||
      $(".desc").text().trim() ||
      "Tidak ada sinopsis.";

    const genres = $("ul.genre li.genre a span")
      .map((i, el) => $(el).text().trim())
      .get();

    const type = info["tipe"] || "";

    const Pengarang = info["author"] || "";
    const Umur = info["rating"] || "";
    const Konsep = info["tema"] || "";

    const chapters = [];
    $("#daftarChapter tr").each((i, el) => {
      const chapterLink = $(el).find("a").attr("href");
      const chapterTitle = $(el).find("span").text().trim();
      const date = $(el).find(".tanggalseries").text().trim();

      if (chapterLink && chapterTitle) {
        chapters.push({
          title: chapterTitle,
          link: chapterLink.startsWith("http")
            ? chapterLink
            : "https://komiku.org" + chapterLink,
          slug: chapterLink
            .replace("https://komiku.org/", "")
            .replace(/\//g, ""),
          date,
        });
      }
    });

    chapters.reverse();

    return {
      success: true,
      data: {
        title: title || "Tidak ada judul",
        thumbnail: thumbnail || "",
        type: type || "Tidak diketahui",
        status: status || "Tidak diketahui",
        Pengarang: Pengarang || "Tidak diketahui",
        Umur: Umur || "Tidak diketahui",
        Konsep: Konsep || "Tidak diketahui",
        genres: genres || [],
        synopsis: synopsis || "Tidak ada sinopsis.",
        total_chapter: chapters.length || 0,
        chapters: chapters || [],
      },
    };
  } catch (err) {
    console.error("Gagal scrape detail komik:", err.message);
    return {
      success: false,
      message: "Gagal mengambil data detail komik.",
    };
  }
}

// =======================================================
// 📜 SCRAPER: CHAPTER KOMIK (placeholder)
// =======================================================
async function scrapeKomikuChapter(url) {
  try {
    const data = await komikuFetch(url);

    const $ = cheerio.load(data);
    const normalizeKomikuSlug = (value = "") =>
      value
        .replace(/\\\//g, "/")
        .replace(/^https?:\/\/(?:www\.)?komiku\.org\/?/i, "")
        .replace(/^\/+|\/+$/g, "");

    // Ambil images
    const images = [];
    $("#Baca_Komik img").each((i, el) => {
      let src = $(el).attr("data-src") || $(el).attr("src");
      if (!src) return;
      if (!src.startsWith("http")) src = "https:" + src;
      // Halaman chapter menyisipkan banner iklan (mis. /asset/img/opening.webp)
      // di kontainer yang sama; jangan pernah dianggap halaman komik.
      if (/\/asset\/img\//i.test(src)) return;
      images.push(src);
    });

    // Ambil slug chapter dari URL
    const chapterSlug = url
      .replace("https://komiku.org/", "")
      .replace(/\//g, "");

    // Ambil mangaId dari halaman chapter. Beberapa komik punya slug detail
    // yang beda dari prefix chapter, contoh: solo-leveling -> solo-leveling-id.
    const chapterDataMatch = data.match(/link_series\s*:\s*["']([^"']+)["']/);
    const detailLink =
      chapterDataMatch?.[1] ||
      $("a[rel='tag'][href*='/manga/']").first().attr("href") ||
      $("a[href*='/manga/']").first().attr("href") ||
      "";
    const mangaId =
      normalizeKomikuSlug(detailLink).replace(/^manga\//, "") ||
      chapterSlug.split("-chapter")[0];

    // Ambil daftar chapter
    const detail = await scrapeKomikuDetail(
      `https://komiku.org/manga/${mangaId}/`,
    );
    const chapters = detail.success ? detail.data?.chapters || [] : [];

    const pagePrev = normalizeKomikuSlug(
      $(".toolbar a[aria-label='Prev']").first().attr("href") ||
      $(".nxpr a").first().attr("href") ||
      "",
    );
    const pageNext = normalizeKomikuSlug(
      $(".toolbar a[aria-label='Next']").first().attr("href") ||
      $(".pagination a.next").first().attr("href") ||
      $(".nextch").attr("data") ||
      "",
    );

    // Cari index chapter saat ini
    const index = chapters.findIndex((c) => c.slug === chapterSlug);

    return {
      success: true,
      mangaId,
      chapterSlug,
      currentChapter: chapters[index]?.title || "",
      prev: index > 0 ? chapters[index - 1].slug : pagePrev || null,
      next:
        index >= 0 && index < chapters.length - 1
          ? chapters[index + 1].slug
          : pageNext || null,
      back_to_detail: mangaId,
      images,
    };
  } catch (err) {
    return { success: false, message: err.message };
  }
}

// =======================================================
// 📚 SCRAPER: DAFTAR KOMIK (https://komiku.org/daftar-komik/)
// =======================================================
async function scrapeKomikuList({ page = 1, huruf = null, tipe = null } = {}) {
  const params = new URLSearchParams();
  if (page > 1) params.set("halaman", page);
  if (huruf) params.set("huruf", huruf);
  if (tipe) params.set("tipe", tipe);

  const url =
    "https://komiku.org/daftar-komik/" +
    (params.toString() ? "?" + params.toString() : "");

  const data = await komikuFetch(url);

  const $ = cheerio.load(data);

  /* ================= META ================= */
  const totalKomik =
    $("#manga-list .page-info").first().text().match(/\d+/g)?.join("") || "0";

  const pageInfo = $("#manga-list .page-info")
    .last()
    .text()
    .match(/Halaman\s+(\d+)\s+dari\s+(\d+)/i);

  const currentPage = pageInfo ? Number(pageInfo[1]) : page;
  const totalPages = pageInfo ? Number(pageInfo[2]) : 1;

  /* ================= FILTER TIPE ================= */
  const types = [];
  $("section.filter-tabs a").each((_, el) => {
    types.push({
      label: $(el).text().trim(),
      active: $(el).hasClass("active"),
      url: $(el).attr("href"),
    });
  });

  /* ================= FILTER HURUF ================= */
  const alphabet = [];
  $("nav.alphabet-nav a").each((_, el) => {
    const letter = $(el).clone().children().remove().end().text().trim();

    alphabet.push({
      letter,
      count: $(el).find(".count").text() || null,
      active: $(el).hasClass("active"),
      url: $(el).attr("href"),
    });
  });

  /* ================= LIST KOMIK ================= */
  const list = [];

  $("#manga-list .manga-grid article.manga-card").each((_, el) => {
    const a = $(el).find("a").first();
    const img = a.find("img");

    const title = $(el).find("h4 a").text().trim();
    const link = "https://komiku.org" + a.attr("href");

    const image = img.attr("data-src") || img.attr("src") || "";

    const metaText = $(el).find("p.meta").text().replace(/\s+/g, " ").trim();

    let type = "";
    let genre = "";
    let status = "";

    if (metaText.includes("Status:")) {
      const [meta, st] = metaText.split("Status:");
      status = st.trim();

      const parts = meta.split("•").map((v) => v.trim());
      type = parts[0] || "";
      genre = parts[1] || "";
    }

    list.push({
      title,
      type,
      genre,
      status,
      image,
      link,
    });
  });

  return {
    meta: {
      totalKomik: Number(totalKomik),
      currentPage,
      totalPages,
    },
    filters: {
      types,
      alphabet,
    },
    data: list,
  };
}

// ==========================================
// 📚 SCRAPER GENRE KOMIKU
// ==========================================
async function scrapeGenreKomiku(genre, page = 1) {
  try {
    const url =
      page == 1
        ? `https://api.komiku.org/genre/${genre}/`
        : `https://api.komiku.org/genre/${genre}/page/${page}/`;

    const data = await komikuFetch(url);

    const $ = cheerio.load(data);
    const results = [];

    $(".bge").each((_, el) => {
      const link = $(el).find(".bgei a").attr("href") || "";
      const title = $(el).find(".kan h3").text().trim();
      const desc = $(el).find(".kan p").text().trim();

      let image =
        $(el).find(".bgei img").attr("data-src") ||
        $(el).find(".bgei img").attr("src") ||
        "";
      if (image && !image.startsWith("http")) {
        image = "https://komiku.org" + image;
      }

      const chapterStart = $(el).find(".new1").first().text().trim();
      const chapterLast = $(el).find(".new1").last().text().trim();

      const typeGenre = $(el).find(".tpe1_inf").text().trim(); // Manga Fantasi, dll

      results.push({
        title,
        description: desc,
        link: link.startsWith("http") ? link : "https://komiku.org" + link,
        image,
        typeGenre,
        chapterStart,
        chapterLast,
      });
    });

    return results;
  } catch (err) {
    console.error("❌ Error scrape genre:", err.message);
    return [];
  }
}

async function scrapeKomikuPustaka(page = 1) {
  try {
    const url =
      page === 1
        ? "https://api.komiku.org/manga/"
        : `https://api.komiku.org/manga/page/${page}/`;

    const data = await komikuFetch(url);

    const $ = cheerio.load(data);
    const results = [];

    $(".bge").each((_, el) => {
      const title = $(el).find(".kan h3").text().trim();
      const link = $(el).find(".bgei a").attr("href");
      const img = $(el).find(".bgei img").attr("src");

      const description = $(el).find(".kan p").text().trim();
      const typeGenre = $(el).find(".tpe1_inf").text().trim();
      const readerInfo = $(el).find(".judul2").text().trim();

      const chapterAwal = $(el)
        .find(".new1")
        .first()
        .find("span")
        .last()
        .text()
        .trim();

      const chapterTerbaru = $(el)
        .find(".new1")
        .last()
        .find("span")
        .last()
        .text()
        .trim();

      let extractedTime = readerInfo;
      const infoParts = readerInfo.split("|").map(s => s.trim());
      const timePart = infoParts.find(p => /lalu|detik|menit|jam|hari|minggu|bulan/i.test(p));
      if (timePart) {
        extractedTime = timePart;
      } else if (infoParts.length > 1) {
        extractedTime = infoParts[1];
      }

      if (!title || !link) return;

      results.push({
        title,
        slug: link.replace("https://komiku.org/manga/", "").replace(/\//g, ""),
        image: img,
        detail_link: link,
        description,
        type_genre: typeGenre,
        info: extractedTime,
        chapter_awal: chapterAwal,
        chapter_terbaru: chapterTerbaru,
      });
    });

    return results;
  } catch (err) {
    console.error("❌ Gagal scrape pustaka:", err.message);
    return [];
  }
}

async function scrapeKomikuFilters() {
  try {
    const url = "https://komiku.org/pustaka/";

    const data = await komikuFetch(url);

    const $ = cheerio.load(data);

    const filters = {
      orderby: [],
      tipe: [],
      genre: [],
      genre2: [],
      status: [],
    };

    // helper ambil option
    function getOptions(name) {
      return $(`select[name="${name}"] option`)
        .map((_, el) => ({
          value: $(el).attr("value") || "",
          label: $(el).text().trim(),
        }))
        .get();
    }

    filters.orderby = getOptions("orderby");
    filters.tipe = getOptions("tipe");
    filters.genre = getOptions("genre");
    filters.genre2 = getOptions("genre2");
    filters.status = getOptions("status");

    return filters;
  } catch (err) {
    console.error("❌ Gagal scrape filter:", err.message);
    return {};
  }
}
const pustakaFilterCache = {};

async function scrapeKomikuPustakaFilter({
  orderby = "modified",
  tipe = "",
  genre = "",
  genre2 = "",
  status = "",
  page = 1,
} = {}) {
  try {
    const params = new URLSearchParams();

    params.set("orderby", orderby || "");
    params.set("tipe", tipe || "");
    params.set("genre", genre || "");
    params.set("genre2", genre2 || "");
    params.set("status", status || "");

    const base =
      page === 1
        ? "https://api.komiku.org/manga/"
        : `https://api.komiku.org/manga/page/${page}/`;

    const url = `${base}?${params.toString()}`;

    vlog("🔥 URL:", url);

    const data = await komikuFetch(url);

    const $ = cheerio.load(data);
    const results = [];

    // ================= LIST =================
    $(".bge").each((_, el) => {
      const title = $(el).find(".kan h3").text().trim();
      const link = $(el).find(".bgei a").attr("href");

      const image =
        $(el).find(".bgei img").attr("data-src") ||
        $(el).find(".bgei img").attr("src") ||
        "";

      const description = $(el).find(".kan p").text().trim();
      const typeGenre = $(el).find(".tpe1_inf").text().trim();
      const rawInfo = $(el).find(".judul2").text().trim();
      let info = rawInfo;
      const infoParts = rawInfo.split("|").map(s => s.trim());
      const timePart = infoParts.find(p => /lalu|detik|menit|jam|hari|minggu|bulan/i.test(p));
      if (timePart) {
        info = timePart;
      } else if (infoParts.length > 1) {
        info = infoParts[1];
      }

      const chapterAwal = $(el)
        .find(".new1")
        .first()
        .find("span")
        .last()
        .text()
        .trim();

      const chapterTerbaru = $(el)
        .find(".new1")
        .last()
        .find("span")
        .last()
        .text()
        .trim();

      if (!title || !link) return;

      results.push({
        source: "komiku",
        title,
        slug: link.replace("https://komiku.org/manga/", "").replace(/\//g, ""),
        image,
        detail_link: link,
        description,
        type_genre: typeGenre,
        info, // ✅ penting (biar frontend ga error)
        chapter_awal: chapterAwal,
        chapter_terbaru: chapterTerbaru,
      });
    });

    // ================= PAGINATION =================
    let totalPages = 1;

    const lastPage = $(".pagination a")
      .map((_, el) => $(el).text().trim())
      .get()
      .filter((t) => /^\d+$/.test(t))
      .map(Number);

    if (lastPage.length) {
      totalPages = Math.max(...lastPage);
    }

    return {
      success: true,
      meta: {
        currentPage: page,
        totalPages,
        totalItems: results.length,
      },
      data: results,
    };
  } catch (err) {
    console.error("❌ Gagal filter pustaka:", err.message);
    return {
      success: false,
      meta: {
        currentPage: page,
        totalPages: 1,
        totalItems: 0,
      },
      data: [],
    };
  }
}

async function scrapeMangakuPustaka({ page = 1 } = {}) {
  try {
    const url =
      page === 1
        ? "https://mangaku.onl/komik/?order=update"
        : `https://mangaku.onl/komik/?page=${page}&order=update`;

    vlog("🔥 Mangaku URL:", url);

    const { data } = await axios.get(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Referer: "https://mangaku.onl/",
      },
      timeout: 15000,
    });

    const $ = cheerio.load(data);
    const results = [];

    $(".listupd .bs").each((_, el) => {
      const link = $(el).find("a").attr("href");
      const title = $(el).find(".tt").text().trim();

      const image =
        $(el).find("img").attr("src") ||
        $(el).find("img").attr("data-src") ||
        "";

      const chapterTerbaru = $(el).find(".epxs").text().trim();

      const rating = $(el).find(".numscore").text().trim();

      const typeClass = $(el).find(".type").attr("class") || "";

      // hasil: "type Manga 18+"
      const typeGenre = typeClass
        .replace("type", "")
        .trim();


      if (!title || !link) return;

      results.push({
        source: "mangaku",
        title,
        slug: link.split("/").filter(Boolean).pop(),
        image,
        detail_link: link,
        description: "",
        type_genre: typeGenre || "", // Mangaku gak ada label jelas
        info: "",
        chapter_awal: "",
        chapter_terbaru: chapterTerbaru,
      });
    });

    // ================= PAGINATION =================
    let totalPages = page;

    const pagination = $(".hpage a")
      .map((_, el) => $(el).text().trim())
      .get()
      .filter((t) => /^\d+$/.test(t))
      .map(Number);

    if (pagination.length) {
      totalPages = Math.max(...pagination);
    }

    return {
      success: true,
      meta: {
        currentPage: page,
        totalPages,
        totalItems: results.length,
      },
      data: results,
    };
  } catch (err) {
    console.error("❌ Mangaku error:", err.message);
    return {
      success: false,
      meta: {
        currentPage: page,
        totalPages: 1,
        totalItems: 0,
      },
      data: [],
    };
  }
}

const DOUJINDESU_BASE_URL = "https://doujin.desu.xxx";
const DOUJINDESU_PROXY_URL = "https://proxy.kopipaitboskuh.workers.dev/?url=";
const DOUJINDESU_CF_IP = "104.26.8.62";
const DOUJINDESU_IMAGE_PROBE_BATCH_SIZE = 16;
const DOUJINDESU_IMAGE_CACHE_TTL = 1000 * 60 * 30;
const doujindesuImageCache = new Map();
const DOUJINDESU_IMAGE_HOSTS = new Set([
  "desu.photos",
  "desu.pics",
  "pic.desu.xxx",
  "doujin.desu.xxx",
  // CDN thumbnail baru: cdn-static.desu.xxx (2026-12). Tanpa "desu.xxx"
  // seluruh thumbnail & halaman dari host ini ditolak 400 "tidak valid".
  "desu.xxx",
]);

function isAllowedDoujindesuImageUrl(value) {
  try {
    const parsed = new URL(String(value || ""));
    if (parsed.protocol !== "https:") return false;
    const hostname = parsed.hostname.toLowerCase();
    return [...DOUJINDESU_IMAGE_HOSTS].some(
      (allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`),
    );
  } catch {
    return false;
  }
}

// Helper to format ISO date strings to Indonesian relative time
function timeAgo(dateStr) {
  if (!dateStr) return "";
  const date = new Date(dateStr);
  const now = new Date();
  const seconds = Math.floor((now - date) / 1000);
  if (seconds < 60) return "baru saja";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} menit lalu`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} jam lalu`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} hari lalu`;
  const weeks = Math.floor(days / 7);
  if (weeks < 4) return `${weeks} minggu lalu`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} bulan lalu`;
  const years = Math.floor(days / 365);
  return `${years} tahun lalu`;
}

// Cryptographic helpers for decrypting responses from doujin.desu.xxx API
const DOUJINDESU_SALT = "doujindesu-scrapers-cannot-read-this-super-secret-salt-2026-v2";
const DOUJINDESU_TTL_MS = 36e5; // 1 hour

function doujindesuHashSeed(seed) {
  const salted = DOUJINDESU_SALT + "_" + seed;
  let hash = 0;
  for (let i = 0; i < salted.length; i++) {
    hash = (hash << 5) - hash + salted.charCodeAt(i);
    hash |= 0;
  }
  let result = "";
  let l = Math.abs(hash) || 123456789;
  for (let i = 0; i < 32; i++) {
    l = (l * 1664525 + 1013904223) % 4294967296;
    result += String.fromCharCode(33 + (l % 93));
  }
  return result;
}

function getDoujindesuKeys() {
  const now = Date.now();
  const seed = Math.floor(now / DOUJINDESU_TTL_MS);
  return [
    doujindesuHashSeed(seed),
    doujindesuHashSeed(seed - 1),
    doujindesuHashSeed(seed + 1)
  ];
}

function decryptDoujindesuResponse(hexData, key) {
  const bytes = [];
  for (let i = 0; i < hexData.length; i += 2) {
    const segment = hexData.substring(i, i + 2);
    if (!segment) break;
    bytes.push(parseInt(segment, 16));
  }
  const chars = [];
  const keyLen = key.length;
  let d = 42;
  for (let i = 0; i < bytes.length; i++) {
    const p = bytes[i];
    const f = key.charCodeAt(i % keyLen);
    const decryptedChar = p ^ f ^ (i * 13) ^ d;
    chars.push(String.fromCharCode(decryptedChar & 255));
    d = (d + p) % 256;
  }
  const decoded = decodeURIComponent(chars.join(""));
  return JSON.parse(decoded);
}

async function doujindesuApiGet(path, params = {}) {
  const url = `${DOUJINDESU_BASE_URL}${path}`;
  const response = await axios.get(url, {
    params,
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "X-App-Secret": "dfdf72051dbfdc7d76889ebd31324e74",
      Referer: DOUJINDESU_BASE_URL,
    },
    timeout: 20000,
  });

  const responseData = response.data;
  if (responseData && responseData._enc_resp_) {
    const keys = getDoujindesuKeys();
    for (const key of keys) {
      try {
        const decrypted = decryptDoujindesuResponse(responseData._enc_resp_, key);
        return { data: decrypted, headers: response.headers };
      } catch (err) {
        // try next key
      }
    }
    throw new Error("Gagal mendekripsi respons API Doujindesu");
  }
  return { data: responseData, headers: response.headers };
}

// Beberapa CDN gambar punya cert yang tidak match hostname (server salah konfigurasi).
// Proxy ini hanya mengambil gambar publik read-only -> verifikasi hostname dilonggarkan
// HANYA untuk host yang terdaftar di bawah.
function agentForImageUrl(imageUrl) {
  try {
    const host = new URL(imageUrl).hostname;
    return TLS_BROKEN_HOSTS.has(host) ? lenientTlsAgent : undefined;
  } catch {
    return undefined;
  }
}

const TLS_BROKEN_HOSTS = new Set([
  "img2.komiku.org",
  "uploadcdn.lonedev.my.id",
  "storage1.is.cc",
  "storage2.is.cc",
  "storage3.is.cc",
]);

const lenientTlsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 24,
  maxFreeSockets: 6,
  timeout: 30000,
  rejectUnauthorized: false,
});

const doujindesuCloudflareAgent = new https.Agent({
  lookup: (hostname, options, callback) => {
    if (hostname === "doujin.desu.xxx") {
      if (options?.all) {
        return callback(null, [{ address: DOUJINDESU_CF_IP, family: 4 }]);
      }

      return callback(null, DOUJINDESU_CF_IP, 4);
    }

    return require("dns").lookup(hostname, options, callback);
  },
});

function doujindesuUrl(path = "/") {
  if (!path) return "";
  return path.startsWith("http") ? path : `${DOUJINDESU_BASE_URL}${path}`;
}

function doujindesuSlug(url, marker = "/manga/") {
  const fullUrl = doujindesuUrl(url);
  return fullUrl.split(marker)[1]?.split("?")[0]?.replace(/\/$/, "") || "";
}

function doujindesuPathSlug(url) {
  try {
    return new URL(doujindesuUrl(url)).pathname.split("/").filter(Boolean).pop() || "";
  } catch {
    return "";
  }
}

function doujindesuNormalizeImageUrl(url = "") {
  const value = String(url).trim();
  if (!value || value.startsWith("data:")) return "";

  try {
    const imageUrl = new URL(value, DOUJINDESU_BASE_URL);
    imageUrl.pathname = imageUrl.pathname
      .split("/")
      .map((segment) => encodeURIComponent(decodeURIComponent(segment)))
      .join("/");

    return imageUrl.href;
  } catch {
    return doujindesuUrl(value);
  }
}

function doujindesuChapterRange(number, size = 10) {
  const chapterNumber = parseInt(number, 10);
  if (!chapterNumber) return "";

  const start = Math.floor((chapterNumber - 1) / size) * size + 1;
  return `${start}-${start + size - 1}`;
}

async function doujindesuFetch(url) {
  const targetUrl = doujindesuUrl(url);
  const proxyUrl = `${DOUJINDESU_PROXY_URL}${encodeURIComponent(targetUrl)}`;

  const { data } = await axios.get(proxyUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
      Referer: DOUJINDESU_BASE_URL,
    },
    timeout: 20000,
  });

  return data;
}

async function doujindesuPost(url, payload = {}, referer = DOUJINDESU_BASE_URL) {
  const targetUrl = doujindesuUrl(url);
  const params = new URLSearchParams();

  Object.entries(payload).forEach(([key, value]) => {
    params.append(key, value);
  });

  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
    Accept: "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    "X-Requested-With": "XMLHttpRequest",
    Origin: DOUJINDESU_BASE_URL,
    Referer: referer || DOUJINDESU_BASE_URL,
  };

  try {
    const pageRes = await axios.get(referer, {
      headers: {
        "User-Agent": headers["User-Agent"],
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": headers["Accept-Language"],
        Referer: DOUJINDESU_BASE_URL,
      },
      httpsAgent: doujindesuCloudflareAgent,
      timeout: 20000,
    });
    const cookies = pageRes.headers["set-cookie"] || [];
    const { data } = await axios.post(targetUrl, params, {
      headers: {
        ...headers,
        Cookie: cookies.map((cookie) => cookie.split(";")[0]).join("; "),
      },
      httpsAgent: doujindesuCloudflareAgent,
      timeout: 20000,
    });

    return data;
  } catch (err) {
    const proxyUrl =
      `${DOUJINDESU_PROXY_URL}${encodeURIComponent(targetUrl)}` +
      `&referer=${encodeURIComponent(referer || DOUJINDESU_BASE_URL)}`;
    const { data } = await axios.post(proxyUrl, params, {
      headers,
      timeout: 20000,
    });

    return data;
  }
}

async function doujindesuImageExists(image) {
  try {
    const response = await axios.get(image, {
      headers: {
        Range: "bytes=0-0",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
        Referer: DOUJINDESU_BASE_URL,
      },
      responseType: "arraybuffer",
      timeout: 8000,
      validateStatus: () => true,
    });

    return response.status >= 200 && response.status < 400;
  } catch {
    return false;
  }
}

function doujindesuTitleCandidates(...titles) {
  const candidates = [];
  const pushCandidate = (value) => {
    const title = value
      .replace(/\s+/g, " ")
      .replace(/[.\u3002]+$/g, "")
      .trim();

    if (title && !candidates.includes(title)) candidates.push(title);
  };

  titles.filter(Boolean).forEach((title) => {
    pushCandidate(title);
    pushCandidate(title.split(" - ")[0]);
    pushCandidate(title.split("...")[0]);
    pushCandidate(title.split("\u2026")[0]);
  });

  return candidates.slice(0, 8);
}

async function collectDoujindesuImages(basePath, filePrefix) {
  const images = [];
  const maxProbe = 300;

  const buildImage = (page) =>
    `https://desu.photos/storage/uploads/${basePath}/` +
    encodeURIComponent(`${filePrefix} (${page}).webp`);

  for (let start = 1; start <= maxProbe; start += DOUJINDESU_IMAGE_PROBE_BATCH_SIZE) {
    const pages = Array.from(
      { length: Math.min(DOUJINDESU_IMAGE_PROBE_BATCH_SIZE, maxProbe - start + 1) },
      (_, index) => start + index,
    );
    const results = await Promise.all(
      pages.map(async (page) => {
        const image = buildImage(page);
        return {
          page,
          image,
          exists: await doujindesuImageExists(image),
        };
      }),
    );
    const hits = results
      .filter((result) => result.exists)
      .sort((a, b) => a.page - b.page);

    if (!hits.length) break;

    images.push(...hits.map((result) => result.image));

    if (hits[hits.length - 1].page < pages[pages.length - 1]) break;
  }

  return images;
}

async function probeDoujindesuDoujinshiImages(seriesTitle, chapterTitle) {
  const titleCandidates = doujindesuTitleCandidates(seriesTitle, chapterTitle);

  for (const title of titleCandidates) {
    const encodedTitle = encodeURIComponent(title);
    const numbers = Array.from({ length: 30 }, (_, index) => index + 1);
    const firstImageResults = await Promise.all(
      numbers.map(async (number) => {
        const firstImage =
          `https://desu.photos/storage/uploads/DOUJINSHI/${encodedTitle}/` +
          encodeURIComponent(`${number} (1).webp`);

        return {
          number,
          exists: await doujindesuImageExists(firstImage),
        };
      }),
    );
    const match = firstImageResults.find((result) => result.exists);

    if (match) {
      return collectDoujindesuImages(`DOUJINSHI/${encodedTitle}`, match.number);
    }
  }

  return [];
}

async function probeDoujindesuChapterImages(seriesTitle, chapterTitle) {
  const cacheKey = `${seriesTitle}::${chapterTitle}`;
  const cached = doujindesuImageCache.get(cacheKey);

  if (cached && Date.now() - cached.createdAt < DOUJINDESU_IMAGE_CACHE_TTL) {
    return [...cached.images];
  }

  const chapterNumber = chapterTitle.match(/chapter\s*0*(\d+)/i)?.[1];
  let images;

  if (seriesTitle && chapterNumber) {
    const encodedTitle = encodeURIComponent(seriesTitle);
    const range = doujindesuChapterRange(chapterNumber);
    const basePaths = [
      `MANHWA/${encodedTitle}/${chapterNumber}`,
      range ? `MANHWA/${encodedTitle}/${range}/${chapterNumber}` : "",
    ].filter(Boolean);

    for (const basePath of basePaths) {
      images = await collectDoujindesuImages(basePath, chapterNumber);
      if (images.length) break;
    }
  } else {
    images = await probeDoujindesuDoujinshiImages(seriesTitle, chapterTitle);
  }

  doujindesuImageCache.set(cacheKey, {
    createdAt: Date.now(),
    images,
  });

  if (doujindesuImageCache.size > 200) {
    const oldestKey = doujindesuImageCache.keys().next().value;
    doujindesuImageCache.delete(oldestKey);
  }

  return [...images];
}

const SEKTE_BASE_URL = "https://sektedoujin.cc";
const SEKTE_PROXY_URL = process.env.SEKTE_PROXY_URL || "https://proxy.kopipaitboskuh.workers.dev/?url=";
const SEKTE_PROXY_ALT_URL = "https://proxy.akunncoc992.workers.dev/?url=";

function sekteUrl(path = "/") {
  if (!path) return "";
  if (path.startsWith("//")) return `https:${path}`;
  return path.startsWith("http") ? path : `${SEKTE_BASE_URL}${path}`;
}

function sektePathSlug(url) {
  try {
    return new URL(sekteUrl(url)).pathname.split("/").filter(Boolean).pop() || "";
  } catch {
    return "";
  }
}

function sekteDetailSlug(url) {
  try {
    return new URL(sekteUrl(url)).pathname.split("/").filter(Boolean).pop() || "";
  } catch {
    return "";
  }
}

function sekteMangaSlug(url) {
  try {
    return new URL(sekteUrl(url)).pathname.split("/manga/")[1]?.split("/")[0] || "";
  } catch {
    return "";
  }
}

function sekteSlugify(text = "") {
  return String(text)
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function sekteChapterSlugFromTitle(mangaSlug, chapterTitle) {
  const chapterSlug = sekteSlugify(chapterTitle);
  if (!mangaSlug || !chapterSlug) return "";

  return chapterSlug.startsWith(mangaSlug)
    ? chapterSlug
    : `${mangaSlug}-${chapterSlug}`;
}

function sekteNormalizeImageUrl(url = "") {
  const value = String(url).trim();
  if (!value || value.startsWith("data:")) return "";

  try {
    const imageUrl = new URL(value, SEKTE_BASE_URL);
    if (imageUrl.pathname.includes("/assets/img/readerarea.svg")) return "";

    // r2.uqni.net sudah mati (DNS tidak resolve) tapi path yang sama masih
    // dilayani cdn.uqni.net. Tanpa rewrite ini, chapter lama tampil sebagai
    // gambar rusak (502) padahal gambarnya ada.
    if (/^r2\.uqni\.net$/i.test(imageUrl.hostname)) {
      imageUrl.hostname = "cdn.uqni.net";
    }

    // Situs pembaca berjalan di HTTPS: gambar http:// diblokir browser sebagai
    // mixed content, jadi seluruh chapter tampak rusak. CDN Sekte (cdnkomikindo)
    // melayani HTTPS, jadi naikkan skemanya.
    if (imageUrl.protocol === "http:") imageUrl.protocol = "https:";

    imageUrl.pathname = imageUrl.pathname
      .split("/")
      .map((segment) => encodeURIComponent(decodeURIComponent(segment)))
      .join("/");

    return imageUrl.href;
  } catch {
    return sekteUrl(value);
  }
}

function parseSekteReaderData(html = "") {
  const match = String(html).match(/ts_reader\.run\((\{[\s\S]*?\})\);/);
  if (!match) return {};

  try {
    return JSON.parse(match[1]);
  } catch {
    return {};
  }
}

function isSekteChallenge(html) {
  if (typeof html !== "string" || html.length < 500) return true;
  return (
    html.includes("<title>Just a moment") ||
    html.includes("_cf_chl_opt") ||
    html.includes("Enable JavaScript and cookies to continue")
  );
}

async function sekteFetch(url) {
  const targetUrl = sekteUrl(url);
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
    Referer: SEKTE_BASE_URL,
  };

  const candidates = [
    { label: "direct", url: targetUrl },
    { label: "worker", url: `${SEKTE_PROXY_URL}${encodeURIComponent(targetUrl)}` },
    { label: "worker-alt", url: `${SEKTE_PROXY_ALT_URL}${encodeURIComponent(targetUrl)}` },
  ];

  let lastError = null;
  for (const candidate of candidates) {
    try {
      const { data } = await axios.get(candidate.url, {
        headers,
        timeout: 8000,
      });
      if (!isSekteChallenge(data)) {
        return data;
      }
      lastError = new Error(`Sekte ${candidate.label} blocked/challenge`);
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("Sekte fetch gagal");
}

function parseSekteListItems($) {
  const results = [];

  $(".listupd .bs").each((_, el) => {
    const item = $(el);
    const anchor = item.find(".bsx > a[href*='/manga/']").first();
    const detailPath = anchor.attr("href") || "";
    const detailLink = sekteUrl(detailPath);
    const title =
      item.find(".tt").first().text().replace(/\s+/g, " ").trim() ||
      anchor.attr("title")?.trim() ||
      item.find("img").first().attr("title")?.trim() ||
      "";
    const image = sekteNormalizeImageUrl(
      item.find(".limit img").first().attr("data-src") ||
      item.find(".limit img").first().attr("src") ||
      "",
    );
    const mangaSlug = sekteMangaSlug(detailPath);
    const typeGenre =
      (item.find(".limit .type").first().attr("class") || "")
        .split(/\s+/)
        .find((className) => className && className !== "type") ||
      item.find(".limit .type").first().text().trim();
    const chapterTitle = item.find(".epxs").first().text().replace(/\s+/g, " ").trim();
    const chapterSlug = sekteChapterSlugFromTitle(mangaSlug, chapterTitle);
    const status = item.find(".limit .status").first().text().replace(/\s+/g, " ").trim();
    const score = item.find(".numscore").first().text().replace(/\s+/g, " ").trim();
    const ratingStyle = item.find(".rtb span").first().attr("style") || "";
    const ratingPercent = ratingStyle.match(/width\s*:\s*([^;]+)/i)?.[1] || "";

    if (!title || !detailPath) return;

    results.push({
      source: "sektedoujin",
      title,
      slug: mangaSlug,
      image,
      detail_link: detailLink,
      description: "",
      type_genre: typeGenre || "",
      genres: [],
      info: status || typeGenre || chapterTitle || "",
      update: chapterTitle,
      chapter_terbaru: chapterTitle,
      chapter_slug: chapterSlug,
      chapter_link: chapterSlug ? sekteUrl(`/${chapterSlug}/`) : "",
      status,
      score,
      rating: score,
      rating_percent: ratingPercent,
      is_colored: item.find(".colored").length > 0,
      is_hot: item.find(".hotx").length > 0,
    });
  });

  return results;
}

function parseSekteFilters($) {
  const readCheckboxOptions = (name) => {
    const options = [];
    $(`input[name='${name}'], input[name='${name}[]']`).each((_, el) => {
      const input = $(el);
      const value = String(input.attr("value") || "").trim();
      const id = input.attr("id");
      const label = (id ? $(`label[for='${id}']`).first().text() : "")
        .replace(/\s+/g, " ")
        .trim();
      if (value && label && !options.some((option) => option.value === value)) {
        options.push({ value, label });
      }
    });
    return options;
  };

  const genre = readCheckboxOptions("genre");
  const tipe = readCheckboxOptions("type");
  const status = readCheckboxOptions("status");

  return {
    tipe: [{ value: "", label: "Tipe" }, ...tipe],
    status: [{ value: "", label: "Status" }, ...status],
    genre: [{ value: "", label: "Genre" }, ...genre],
    genre2: [{ value: "", label: "Genre 2" }, ...genre],
  };
}

async function sekteApiFetch(apiPath) {
  const targetUrl = sekteUrl(apiPath);
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
    Referer: `${SEKTE_BASE_URL}/`,
    Origin: SEKTE_BASE_URL,
  };

  const candidates = [
    { label: "direct", url: targetUrl },
    { label: "worker", url: `${SEKTE_PROXY_URL}${encodeURIComponent(targetUrl)}` },
    { label: "worker-alt", url: `${SEKTE_PROXY_ALT_URL}${encodeURIComponent(targetUrl)}` },
  ];

  let lastError = null;
  for (const candidate of candidates) {
    try {
      const { data } = await axios.get(candidate.url, {
        headers,
        timeout: 9000,
        responseType: "text",
        transformResponse: [(raw) => raw],
      });
      // Situs Sekte sekarang SPA: endpoint tidak dikenal membalas HTML, bukan JSON.
      // JSON.parse gagal -> otomatis coba kandidat berikutnya (worker).
      const payload = typeof data === "string" ? JSON.parse(data) : data;
      if (payload && typeof payload === "object") return payload;
      lastError = new Error(`Sekte ${candidate.label} bukan JSON`);
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("Sekte API gagal");
}

function sekteCoverUrl(value) {
  const cover = String(value || "").trim();
  if (!cover) return "";
  if (/^https?:\/\//i.test(cover)) return cover;
  return `${SEKTE_BASE_URL}${cover.startsWith("/") ? "" : "/"}${cover}`;
}

const SEKTE_MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];

function sekteFormatDate(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return text;
  return `${parsed.getDate()} ${SEKTE_MONTHS[parsed.getMonth()]} ${parsed.getFullYear()}`;
}

function sekteSeriesSlug(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) {
    try {
      const path = new URL(value).pathname;
      const afterManga = path.split("/manga/")[1] || path;
      return afterManga.split("/").filter(Boolean).pop() || "";
    } catch {
      return "";
    }
  }
  return (
    value
      .split("?")[0]
      .replace(/^\/+|\/+$/g, "")
      .replace(/^manga\//, "")
      .split("/")
      .filter(Boolean)
      .pop() || ""
  );
}

function sekteChapterTarget(raw) {
  const value = String(raw || "").trim();
  let cleaned = value;
  if (/^https?:\/\//i.test(value)) {
    try {
      cleaned = new URL(value).pathname;
    } catch {
      cleaned = value;
    }
  }
  // Slug bisa datang ter-encode ("...chapter-4%20End") atau membawa suffix
  // seperti "-end". Nomor chapter di API Sekte juga menyimpan suffix itu
  // ("4 End" / "96 End"), jadi suffix TIDAK boleh dibuang — kalau dibuang,
  // permintaan mengarah ke chapter yang tidak ada dan berakhir 404.
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    /* biarkan apa adanya kalau bukan URI valid */
  }
  const segments = cleaned.split("?")[0].replace(/\/+$/, "").split("/").filter(Boolean);

  const normalizePart = (part) => String(part).toLowerCase().replace(/\s+/g, "-");

  if (segments.length >= 2) {
    return {
      seriesSlug: segments.slice(0, -1).join("/"),
      chapterPart: normalizePart(segments[segments.length - 1]),
    };
  }

  const single = normalizePart(segments[0] || cleaned);
  const marker = single.lastIndexOf("-chapter-");
  if (marker > 0) {
    return {
      seriesSlug: single.slice(0, marker),
      chapterPart: `chapter-${single.slice(marker + "-chapter-".length)}`,
    };
  }

  return { seriesSlug: "", chapterPart: single };
}

function sekteMapListItem(item = {}) {
  const slug = String(item.slug || "");
  const latest = Array.isArray(item.latest_chapters) && item.latest_chapters.length
    ? item.latest_chapters[0]
    : null;
  const chapterNumber = latest && latest.chapter_number != null ? String(latest.chapter_number) : "";
  const chapterTitle =
    (latest && String(latest.title || "").trim()) ||
    (chapterNumber ? `Chapter ${chapterNumber}` : "");
  const chapterSlug = latest && latest.slug ? String(latest.slug) : "";
  const rating = item.rating != null && item.rating !== "" ? String(item.rating) : "";
  const numericRating = Number.parseFloat(rating);

  return {
    source: "sektedoujin",
    title: String(item.title || "").trim(),
    slug,
    image: sekteCoverUrl(item.cover_image),
    detail_link: sekteUrl(`/manga/${slug}/`),
    description: "",
    type_genre: String(item.type || ""),
    genres: String(item.genres || "")
      .split(",")
      .map((genre) => genre.trim())
      .filter(Boolean),
    info: String(item.status || ""),
    update: chapterTitle,
    chapter_terbaru: chapterTitle,
    chapter_slug: chapterSlug,
    chapter_link: chapterSlug ? sekteUrl(`/${chapterSlug}/`) : "",
    status: String(item.status || ""),
    score: rating,
    rating,
    rating_percent: Number.isFinite(numericRating)
      ? `${Math.max(0, Math.min(100, Math.round((numericRating / 10) * 100)))}%`
      : "",
    is_colored: false,
    is_hot: false,
    total_chapters: item.total_chapters ?? null,
    latest_release: item.latest_chapter_at || item.updated_at || "",
  };
}

function sekteMapChapter(chapter = {}) {
  const number = chapter.chapter_number != null ? String(chapter.chapter_number) : "";
  const slug = chapter.slug ? String(chapter.slug) : "";
  return {
    title: String(chapter.title || "").trim() || (number ? `Chapter ${number}` : ""),
    chapter: number,
    slug,
    link: slug ? sekteUrl(`/${slug}/`) : "",
    date: sekteFormatDate(chapter.published_at),
    is_new: false,
    download_link: chapter.has_download ? sekteUrl(`/api/dl/${encodeURIComponent(slug)}`) : "",
  };
}

async function scrapeSekteFilters() {
  try {
    const payload = await sekteApiFetch("/api/bootstrap");
    const genreSource = Array.isArray(payload.genres) ? payload.genres : [];
    const genre = genreSource
      .map((entry) => (typeof entry === "string" ? entry : entry && entry.name))
      .filter(Boolean)
      .map((name) => String(name).trim())
      .filter((name, index, list) => name && list.indexOf(name) === index)
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ value: name, label: name }));

    return {
      tipe: [
        { value: "", label: "Tipe" },
        { value: "Manhwa", label: "Manhwa" },
        { value: "Manga", label: "Manga" },
        { value: "Manhua", label: "Manhua" },
        { value: "Doujinshi", label: "Doujinshi" },
      ],
      status: [
        { value: "", label: "Status" },
        { value: "Ongoing", label: "Ongoing" },
        { value: "Completed", label: "Completed" },
        { value: "Hiatus", label: "Hiatus" },
      ],
      genre: [{ value: "", label: "Genre" }, ...genre],
      genre2: [{ value: "", label: "Genre 2" }, ...genre],
    };
  } catch (err) {
    console.error("Sekte filters error:", err.message);
    return {
      tipe: [{ value: "", label: "Tipe" }],
      status: [{ value: "", label: "Status" }],
      genre: [{ value: "", label: "Genre" }],
      genre2: [{ value: "", label: "Genre 2" }],
    };
  }
}

async function scrapeSekteTerbaru({ page = 1, orderby = "update", tipe = "", genre = "", genre2 = "", status = "" } = {}) {
  try {
    const params = new URLSearchParams();
    params.set("page", String(Math.max(1, Number(page) || 1)));
    params.set("limit", "24");
    if (orderby && orderby !== "update" && orderby !== "modified") {
      params.set("order", orderby);
    }
    if (tipe) params.set("type", tipe);
    if (status) params.set("status", status);
    // API hanya menerima satu genre; genre gabungan dibalas 0 item.
    const selectedGenre = [genre, genre2].filter(Boolean)[0];
    if (selectedGenre) params.set("genre", selectedGenre);

    const payload = await sekteApiFetch(`/api/latest?${params.toString()}`);
    const items = Array.isArray(payload.items) ? payload.items : [];
    const results = items
      .map(sekteMapListItem)
      .filter((item) => item.title && item.slug);

    const totalPages = Number(payload.totalPages);
    return {
      success: true,
      source: "sektedoujin.cc",
      page: Number(payload.page) || page,
      totalPages: Number.isFinite(totalPages) && totalPages > 0 ? totalPages : page,
      total: results.length,
      data: results,
    };
  } catch (err) {
    console.error("Sekte terbaru error:", err.message);
    return {
      success: false,
      source: "sektedoujin.cc",
      page,
      total: 0,
      data: [],
      message: "Gagal scrape halaman",
      error: err.message,
    };
  }
}

async function scrapeSekteSearch(query, page = 1) {
  try {
    const payload = await sekteApiFetch(`/api/search?q=${encodeURIComponent(query)}`);
    const items = Array.isArray(payload.items) ? payload.items : [];
    const results = items
      .map(sekteMapListItem)
      .filter((item) => item.title && item.slug)
      .map((item) => ({
        source: item.source,
        title: item.title,
        image: item.image,
        detail_link: item.detail_link,
        update: item.update,
        slug: item.slug,
        type_genre: item.type_genre,
        status: item.status,
        score: item.score,
        genres: item.genres,
      }));

    return {
      success: true,
      total: results.length,
      query,
      page: 1,
      totalPages: 1,
      data: results,
    };
  } catch (err) {
    console.error("Sekte search error:", err.message);
    return {
      success: false,
      total: 0,
      query,
      page,
      data: [],
      message: "Gagal mengambil data pencarian",
      error: err.message,
    };
  }
}

async function scrapeSekteDetail(slug) {
  try {
    const seriesSlug = sekteSeriesSlug(slug);
    if (!seriesSlug) throw new Error("Slug komik tidak valid");

    const payload = await sekteApiFetch(`/api/series/${encodeURIComponent(seriesSlug)}`);
    const series = payload.series || {};
    if (!series.slug) throw new Error("Komik tidak ditemukan");

    const detailLink = sekteUrl(`/manga/${series.slug}/`);
    const chapters = (Array.isArray(payload.chapters) ? payload.chapters : [])
      .map(sekteMapChapter)
      .filter((chapter) => chapter.title || chapter.slug);

    const latestChapter = chapters[0] || null;
    const firstChapter = chapters[chapters.length - 1] || null;
    const orderedChapters = [...chapters].reverse();

    return {
      success: true,
      data: {
        source: "sektedoujin",
        title: String(series.title || "").trim(),
        slug: String(series.slug),
        thumbnail: sekteCoverUrl(series.cover_image),
        image: sekteCoverUrl(series.cover_image),
        banner: sekteCoverUrl(series.banner_image),
        detail_link: detailLink,
        alternative_title: String(series.alt_title || "").trim(),
        type: String(series.type || ""),
        type_genre: String(series.type || ""),
        status: String(series.status || ""),
        Pengarang: String(series.author || ""),
        Umur: "",
        Konsep: "",
        series: String(series.title || "").trim(),
        author: String(series.author || ""),
        artist: String(series.artist || ""),
        posted_by: "",
        posted_on: sekteFormatDate(series.created_at),
        updated_on: sekteFormatDate(series.updated_at),
        views: series.views != null ? String(series.views) : "",
        rating: series.rating != null ? String(series.rating) : "",
        rating_count: "",
        rating_percent: series.rating != null
          ? `${Math.max(0, Math.min(100, Math.round((Number(series.rating) / 10) * 100)))}%`
          : "",
        is_colored: false,
        genres: String(series.genres || "")
          .split(",")
          .map((genre) => genre.trim())
          .filter(Boolean),
        synopsis: String(series.synopsis || "").trim(),
        warning: "",
        info: latestChapter?.date || sekteFormatDate(series.updated_at) || "",
        chapter_awal: firstChapter?.title || "",
        chapter_terbaru: latestChapter?.title || "",
        total_chapter: orderedChapters.length,
        total_chapters: orderedChapters.length,
        chapters: orderedChapters,
      },
    };
  } catch (err) {
    console.error("Sekte detail error:", err.message);
    return {
      success: false,
      source: "sektedoujin",
      message: "Gagal scrape detail",
      error: err.message,
    };
  }
}

async function scrapeSekteChapter(slug) {
  try {
    const target = sekteChapterTarget(slug);
    if (!target.seriesSlug || !target.chapterPart) throw new Error("Slug chapter tidak valid");

    // Nomor chapter di API tidak selalu sama dengan yang dipakai pembaca:
    // pembaca sering memakai nol di depan ("chapter-08") sedangkan API
    // menyimpan tanpa nol ("chapter-8"). Coba bentuk apa adanya dulu, lalu
    // varian tanpa nol, baru menyerah.
    const candidates = [target.chapterPart];
    const unpadded = target.chapterPart.replace(/^chapter-0+(\d)/, "chapter-$1");
    if (unpadded !== target.chapterPart) candidates.push(unpadded);

    let payload = null;
    let lastError = null;
    for (const part of candidates) {
      try {
        payload = await sekteApiFetch(
          `/api/read/${encodeURIComponent(target.seriesSlug)}/${encodeURIComponent(part)}`,
        );
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!payload) throw lastError || new Error("Chapter tidak ditemukan");

    const series = payload.series || {};
    const chapter = payload.chapter || {};
    if (!chapter.id && !chapter.title) throw new Error("Chapter tidak ditemukan");

    const imageSet = new Set();
    (Array.isArray(chapter.images) ? chapter.images : [])
      .map(sekteNormalizeImageUrl)
      .filter(Boolean)
      .forEach((image) => imageSet.add(image));
    const images = [...imageSet];

    const seriesSlug = String(series.slug || target.seriesSlug);
    const seriesTitle = String(series.title || "").trim();
    const seriesLink = sekteUrl(`/manga/${seriesSlug}/`);
    const chapterNumber = chapter.chapter_number != null ? String(chapter.chapter_number) : "";
    const chapterSlug = chapterNumber ? `${seriesSlug}-chapter-${chapterNumber}` : target.chapterPart;
    const title = String(chapter.title || "").trim() || (chapterNumber ? `Chapter ${chapterNumber}` : chapterSlug);

    const prevNumber = payload.prevChapter != null ? String(payload.prevChapter) : "";
    const nextNumber = payload.nextChapter != null ? String(payload.nextChapter) : "";
    const prevSlug = prevNumber ? `${seriesSlug}-chapter-${prevNumber}` : "";
    const nextSlug = nextNumber ? `${seriesSlug}-chapter-${nextNumber}` : "";

    return {
      success: true,
      source: "sektedoujin",
      mangaId: seriesSlug,
      chapterSlug,
      currentChapter: title,
      title,
      slug: chapterSlug,
      chapter_id: chapter.id != null ? String(chapter.id) : "",
      total_pages: images.length,
      image_count: images.length,
      totalImages: images.length,
      chapter_link: sekteUrl(`/${chapterSlug}/`),
      series: {
        title: seriesTitle,
        slug: seriesSlug,
        link: seriesLink,
      },
      date: sekteFormatDate(chapter.published_at),
      description: "",
      prev: prevSlug,
      prev_link: prevSlug ? sekteUrl(`/${prevSlug}/`) : "",
      next: nextSlug,
      next_link: nextSlug ? sekteUrl(`/${nextSlug}/`) : "",
      back_to_detail: seriesSlug,
      detail_link: seriesLink,
      download_link: chapter.has_download
        ? sekteUrl(`/api/dl/${encodeURIComponent(chapterSlug)}`)
        : "",
      images,
    };
  } catch (err) {
    console.error("Sekte chapter error:", err.message);
    return {
      success: false,
      source: "sektedoujin",
      message: "Gagal scrape chapter",
      error: err.message,
    };
  }
}

async function scrapeDoujindesuFilters() {
  const response = await doujindesuApiGet("/api/genres", {});
  const items = Array.isArray(response.data) ? response.data : Object.values(response.data || {});
  const genre = items
    .filter((item) => item?.slug && item?.name)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((item) => ({ value: String(item.slug), label: String(item.name) }));

  return {
    tipe: [
      { value: "", label: "Tipe" },
      { value: "doujinshi,manga,manhwa", label: "Semua" },
      { value: "doujinshi", label: "Doujinshi" },
      { value: "manga", label: "Manga" },
      { value: "manhwa", label: "Manhwa" },
    ],
    status: [
      { value: "", label: "Status" },
      { value: "completed", label: "Completed" },
      { value: "publishing", label: "Publishing" },
      { value: "ongoing", label: "Ongoing" },
    ],
    genre: [{ value: "", label: "Genre" }, ...genre],
    genre2: [{ value: "", label: "Genre 2" }, ...genre],
  };
}

async function scrapeDoujindesuTerbaru({ page = 1, type = "doujinshi,manga,manhwa", status = "", genre = "", genre2 = "" } = {}) {
  try {
    const limit = 12;
    const offset = (page - 1) * limit;

    const params = {
      limit,
      offset,
      type
    };
    if (status) params.status = status;
    const selectedGenres = [genre, genre2].filter(Boolean);
    if (selectedGenres.length) params.genre = selectedGenres.join(",");

    const response = await doujindesuApiGet("/api/manga", params);

    const items = response.data;
    const totalCount = parseInt(response.headers["x-total-count"] || "0", 10);
    const totalPages = Math.ceil(totalCount / limit) || 1;

    const results = [];
    const itemValues = Array.isArray(items) ? items : Object.values(items || {});

    for (const item of itemValues) {
      if (!item.title || !item.slug) continue;

      const detailLink = `${DOUJINDESU_BASE_URL}/manga/${item.slug}`;
      const image = item.cover_url || "";
      const typeGenre = item.type || "Manga";

      const latestChapter = item.chapters && item.chapters[0];
      const chapterTitle = latestChapter ? `Chapter ${latestChapter.chapter_number}` : "";
      const chapterSlug = latestChapter ? `${item.slug}-chapter-${latestChapter.chapter_number}` : "";
      const chapterLink = latestChapter ? `${DOUJINDESU_BASE_URL}/chapters/${latestChapter.id}` : "";
      const info = latestChapter ? timeAgo(latestChapter.created_at) : (item.updated_at ? timeAgo(item.updated_at) : "");

      results.push({
        source: "doujindesu",
        title: item.title,
        slug: item.slug,
        image,
        detail_link: detailLink,
        description: item.description || "",
        type_genre: typeGenre,
        genres: (item.manga_genres || []).map((relation) => relation?.genres?.name).filter(Boolean),
        info,
        update: chapterTitle,
        chapter_terbaru: chapterTitle,
        chapter_slug: chapterSlug,
        chapter_link: chapterLink,
      });
    }

    return {
      success: true,
      source: "doujin.desu.xxx",
      page,
      totalPages,
      total: totalCount,
      data: results,
    };
  } catch (err) {
    console.error("Doujindesu terbaru error:", err.message);
    return {
      success: false,
      source: "doujin.desu.xxx",
      page,
      total: 0,
      data: [],
      message: "Gagal scrape halaman",
      error: err.message,
    };
  }
}

async function scrapeDoujindesuSearch(query, page = 1) {
  try {
    const limit = 12;
    const offset = (page - 1) * limit;

    const response = await doujindesuApiGet("/api/manga", {
      search: query,
      limit,
      offset
    });

    const items = response.data;
    const totalCount = parseInt(response.headers["x-total-count"] || "0", 10);
    const totalPages = Math.ceil(totalCount / limit) || 1;

    const results = [];
    const itemValues = Array.isArray(items) ? items : Object.values(items || {});

    for (const item of itemValues) {
      if (!item.title || !item.slug) continue;

      const detailLink = `${DOUJINDESU_BASE_URL}/manga/${item.slug}`;
      const image = item.cover_url || "";

      const genres = (item.terms || "")
        .split(",")
        .map(term => {
          const parts = term.split(":");
          return parts[1] === "genre" ? parts[0] : null;
        })
        .filter(Boolean);

      results.push({
        source: "doujindesu",
        title: item.title,
        image,
        detail_link: detailLink,
        update: item.status || "",
        slug: item.slug,
        type_genre: item.type || "Manga",
        status: item.status || "",
        score: String(item.rating || ""),
        genres,
      });
    }

    return {
      success: true,
      total: totalCount,
      query,
      page,
      totalPages,
      data: results,
    };
  } catch (err) {
    console.error("Doujindesu search error:", err.message);
    return {
      success: false,
      total: 0,
      query,
      page,
      data: [],
      message: "Gagal mengambil data pencarian",
      error: err.message,
    };
  }
}

async function scrapeDoujindesuDetail(slug) {
  try {
    // Normalize slug to exclude prefix paths if any
    const cleanSlug = slug.replace(/^.*\/manga\//, "").replace(/\/$/, "");
    const response = await doujindesuApiGet(`/api/manga/${cleanSlug}`);
    const item = response.data;
    if (!item || !item.title) {
      throw new Error("Manga tidak ditemukan");
    }

    const detailLink = `${DOUJINDESU_BASE_URL}/manga/${item.slug}`;
    const image = item.cover_url || "";

    const genres = [];
    const authors = [];
    let series = "";
    const groups = [];
    const characters = [];

    if (item.term_list) {
      item.term_list.split("|").forEach(term => {
        const parts = term.split(":");
        if (parts.length >= 3) {
          const name = parts[0];
          const type = parts[1];
          if (type === "genre") genres.push(name);
          else if (type === "author") authors.push(name);
          else if (type === "series") series = name;
          else if (type === "group") groups.push(name);
          else if (type === "character") characters.push(name);
        }
      });
    }

    const chapters = [];
    if (Array.isArray(item.chapters)) {
      item.chapters.forEach(ch => {
        const chTitle = ch.title || `Chapter ${ch.chapter_number}`;
        const chLink = `${DOUJINDESU_BASE_URL}/chapters/${ch.id}`;
        chapters.push({
          title: chTitle,
          chapter: String(ch.chapter_number),
          slug: ch.id,
          link: chLink,
          date: timeAgo(ch.created_at),
          is_new: (Date.now() - new Date(ch.created_at).getTime()) < 864e5,
          download_link: ch.download_link || "",
        });
      });
    }

    const latestChapter = chapters[0] || null;
    const firstChapter = chapters[chapters.length - 1] || null;

    // Ryukomik expects chapters ordered oldest to newest
    chapters.reverse();

    let synopsis = item.description || "";
    synopsis = synopsis
      .replace(/^(&lt;|<)p(&gt;|>)(&lt;|<)strong(&gt;|>)Sinopsis:(&lt;|<)\/strong(&gt;|>)(&lt;|<)br\s*\/(&gt;|>)/i, "")
      .replace(/^(&lt;|<)p(&gt;|>)(&lt;|<)strong(&gt;|>)Synopsis:(&lt;|<)\/strong(&gt;|>)(&lt;|<)br\s*\/(&gt;|>)/i, "")
      .replace(/^(&lt;|<)p(&gt;|>)/i, "")
      .replace(/(&lt;|<)\/p(&gt;|>)$/i, "")
      .trim();

    return {
      success: true,
      data: {
        source: "doujindesu",
        title: item.title,
        slug: item.slug,
        thumbnail: image,
        image,
        detail_link: detailLink,
        alternative_title: item.alt_titles || "",
        type: item.type || "",
        type_genre: item.type || "",
        status: item.status || "",
        Pengarang: authors.join(", ") || "",
        Umur: String(item.rating || ""),
        Konsep: item.serialization || series || "",
        series: series || "",
        author: authors.join(", ") || "",
        serialization: item.serialization || "",
        rating: String(item.rating || ""),
        created_date: item.created_at ? timeAgo(item.created_at) : "",
        genres,
        synopsis,
        info: latestChapter ? latestChapter.date : (item.updated_at ? timeAgo(item.updated_at) : ""),
        chapter_awal: firstChapter ? firstChapter.title : "",
        chapter_terbaru: latestChapter ? latestChapter.title : "",
        total_chapter: chapters.length,
        total_chapters: chapters.length,
        chapters,
      },
    };
  } catch (err) {
    console.error("Doujindesu detail error:", err.message);
    return {
      success: false,
      source: "doujindesu",
      message: "Gagal scrape detail",
      error: err.message,
    };
  }
}

async function scrapeDoujindesuChapter(slug) {
  try {
    // Normalize slug to exclude prefix paths if any
    const cleanSlug = slug.replace(/^.*\/chapters\//, "").replace(/\/$/, "");
    const response = await doujindesuApiGet(`/api/chapters/${cleanSlug}`);
    const item = response.data;
    if (!item || !item.title) {
      throw new Error("Chapter tidak ditemukan");
    }

    const mangaSlug = item.manga_slug || (item.manga && item.manga.slug) || "";
    const mangaTitle = item.manga_title || (item.manga && item.manga.title) || "";

    const chapterLink = `${DOUJINDESU_BASE_URL}/chapters/${item.id}`;
    const seriesLink = `${DOUJINDESU_BASE_URL}/manga/${mangaSlug}`;

    const images = Array.isArray(item.content_urls) ? item.content_urls : [];

    const prevPath = item.prev_id ? String(item.prev_id) : "";
    const nextPath = item.next_id ? String(item.next_id) : "";

    return {
      success: true,
      source: "doujindesu",
      mangaId: mangaSlug,
      chapterSlug: item.id,
      currentChapter: item.title,
      title: item.title,
      slug: item.id,
      chapter_id: item.id,
      total_pages: images.length,
      image_count: images.length,
      totalImages: images.length,
      chapter_link: chapterLink,
      series: {
        title: mangaTitle,
        slug: mangaSlug,
        link: seriesLink,
      },
      date: timeAgo(item.created_at),
      description: "",
      prev: prevPath,
      prev_link: prevPath ? `${DOUJINDESU_BASE_URL}/chapters/${prevPath}` : "",
      next: nextPath,
      next_link: nextPath ? `${DOUJINDESU_BASE_URL}/chapters/${nextPath}` : "",
      back_to_detail: mangaSlug,
      detail_link: seriesLink,
      download_link: item.download_link || "",
      images,
    };
  } catch (err) {
    console.error("Doujindesu chapter error:", err.message);
    return {
      success: false,
      source: "doujindesu",
      message: "Gagal scrape chapter",
      error: err.message,
    };
  }
}


async function scrapeMangakuDetail(url) {
  try {
    const { data } = await axios.get(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Referer: "https://mangaku.onl/",
      },
      timeout: 15000,
    });

    const $ = cheerio.load(data);

    // ================= BASIC =================
    const title = $("h1.entry-title").first().text().trim();

    const thumbnail =
      $(".thumb img").attr("src") ||
      $(".thumb img").attr("data-src") ||
      "";

    const rating = $(".rating .num").text().trim();

    // ================= INFO =================
    let status = "-";
    let type = "-";
    let author = "-";
    let views = "-";
    let updated = "-";

    $(".tsinfo .imptdt").each((_, el) => {
      const text = $(el).text();

      if (text.includes("Status"))
        status = $(el).find("i").text().trim();

      if (text.includes("Type"))
        type = $(el).find("a").text().trim();

      if (text.includes("Author"))
        author = $(el).find("i").text().trim();

      if (text.includes("Views"))
        views = $(el).find("span").text().trim();

      if (text.includes("Updated On"))
        updated = $(el).find("time").text().trim();
    });

    // ================= GENRES =================
    // Mangaku kadang gak punya genre jelas → fallback kosong
    const genres = [];

    // ================= SYNOPSIS =================
    const synopsis =
      $(".entry-content[itemprop='description']").text().trim() ||
      "Tidak ada sinopsis.";

    // ================= CHAPTER =================
    const chapters = [];

    $("#chapterlist li").each((_, el) => {
      const link = $(el).find("a").attr("href");
      const name = $(el).find(".chapternum").text().trim();
      const date = $(el).find(".chapterdate").text().trim();

      if (!link) return;

      const slug = link.split("/").filter(Boolean).pop();

      chapters.push({
        title: name,
        slug,
        link,
        date,
      });
    });
    chapters.reverse();

    return {
      success: true,
      data: {
        title: title || "",
        thumbnail: thumbnail || "",
        type: type || "-",
        status: status || "-",

        // ✅ SAMAKAN FIELD
        Pengarang: author || "-",
        Umur: rating || "-", // rating jadi "umur" biar FE sama
        Konsep: views || "-", // bisa lu ganti nanti kalau mau

        genres: genres,
        synopsis: synopsis || "",

        info: updated || "-", // 🔥 last update

        total_chapter: chapters.length,
        chapters: chapters,
      },
    };
  } catch (err) {
    console.error("Error Mangaku:", err.message);

    return {
      success: false,
      message: "Gagal scrape detail.",
    };
  }
}


function getSlug(url) {
  return url.split("/").filter(Boolean).pop();
}

async function scrapeMangakuChapter(fullUrl) {
  try {
    const { data } = await axios.get(fullUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        Referer: "https://mangaku.onl/",
      },
      timeout: 15000,
    });

    const $ = cheerio.load(data);

    const title = $("h1.entry-title").text().trim();

    const mangaLink = $(".allc a").attr("href") || "";
    const mangaId = mangaLink
      .split("/komik/")
      .pop()
      ?.replace(/\/$/, "") || "";

    const currentSlug = new URL(fullUrl).pathname
      .split("/")
      .filter(Boolean)
      .pop();

    // ================= AMBIL CHAPTER LIST =================
    const detailRes = await axios.get(
      `https://mangaku.onl/komik/${mangaId}/`
    );

    const $$ = cheerio.load(detailRes.data);

    const chapterList = [];

    $$("#chapterlist li").each((_, el) => {
      const link = $$(el).find("a").attr("href");
      if (!link) return;

      chapterList.push({
        slug: getSlug(link),
        link,
      });
    });

    // biasanya urutan dari terbaru → lama
    const reversed = chapterList.reverse();

    // ================= CARI INDEX =================
    const index = reversed.findIndex(c => c.slug === currentSlug);

    let prev = null;
    let next = null;

    if (index !== -1) {
      prev = reversed[index - 1]?.slug || null;
      next = reversed[index + 1]?.slug || null;
    }

    // ================= IMAGES =================
    const images = [];

    $("#readerarea img").each((_, el) => {
      let src =
        $(el).attr("src") ||
        $(el).attr("data-src") ||
        $(el).attr("data-lazy-src") ||
        "";

      if (src.startsWith("//")) {
        src = "https:" + src;
      }

      if (src) images.push(src.trim());
    });

    return {
      success: true,
      mangaId,
      currentChapter: title,

      // 🔥 ini fix
      prev,
      next,

      back_to_detail: `https://mangaku.onl/komik/${mangaId}/`,
      images,
      totalImages: images.length,
    };
  } catch (err) {
    return {
      success: false,
      message: err.message,
    };
  }
}


// ── Scraper web.mgnovel.id (source id tetap "meionovels") ─────────────────
// Situs PHP server-rendered: kartu novel = <a class="novel-card" href="slug/">
// dengan <img class="novel-cover" alt="Judul" src="uploads/covers/....">.
function mgnAbs(value, base = MEIO_BASE_URL) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (raw.startsWith("//")) return `https:${raw}`;
  try {
    return new URL(raw, `${base}/`).toString();
  } catch {
    return raw;
  }
}

function mgnSlugFromHref(href) {
  try {
    const u = new URL(href, `${MEIO_BASE_URL}/`);
    const seg = u.pathname.split("/").filter(Boolean).pop() || "";
    if (!seg || /\.php$/.test(seg) || seg === "dashboard") return "";
    if (u.pathname.includes("search.php") || u.pathname.includes("/dashboard")) return "";
    return seg;
  } catch {
    return "";
  }
}

function parseMgnCards($) {
  const results = [];
  const seen = new Set();
  $("a.novel-card").each((_, el) => {
    const anchor = $(el);
    const href = String(anchor.attr("href") || "").trim();
    if (!href) return;
    const slug = mgnSlugFromHref(href);
    if (!slug || seen.has(slug)) return;
    const img = anchor.find("img").first();
    const title = String(img.attr("alt") || anchor.find(".novel-title").text() || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!title) return;
    const stats = anchor.find(".card-stats .stat span").map((i, e) => $(e).text().trim()).get();
    const chapterInfo = stats.length >= 2 ? stats[1] : "";
    const typeBadge = anchor.find(".badge-type").first().text().trim();
    seen.add(slug);
    results.push({
      source: "meionovels",
      title,
      slug,
      detail_link: `${MEIO_BASE_URL}/${slug}/`,
      image: mgnAbs(img.attr("src") || ""),
      info: typeBadge,
      chapter_terbaru: chapterInfo,
      chapter_slug: "",
      chapter_link: "",
    });
  });
  return results;
}

async function scrapeMeionovelsList(page = 1) {
  const url = page <= 1 ? `${MEIO_BASE_URL}/` : `${MEIO_BASE_URL}/?page=${page}`;
  const data = await meioFetch(url);
  const $ = cheerio.load(data);
  return parseMgnCards($);
}

async function scrapeMeionovelsDetail(url) {
  try {
    const data = await meioFetch(url);
    const $ = cheerio.load(data);
    const slugMatch = url.match(/mgnovel\.id\/([^/]+)\/?$/);
    const slug = slugMatch ? slugMatch[1] : "";

    const title =
      $(".novel-title").first().text().trim() ||
      $(".novel-title-full").first().text().trim() ||
      ($("title").text().match(/^(.*?)\s*-\s*MGNovel/) || [])[1] ||
      "";
    const imageRaw =
      $(".novel-cover-large").first().attr("src") || $(".novel-cover").first().attr("src") || "";
    const authorRaw = $(".novel-author").first().text().replace(/^\s*by\s*/i, "").trim();
    const type = $(".badge-type").first().text().trim();
    const metaItems = $(".novel-meta .meta-item")
      .map((i, e) => $(e).text().trim())
      .get();
    const status = metaItems.length >= 3 ? metaItems[metaItems.length - 1] : "";
    const genres = $(".genre-tag, .category-badge")
      .map((i, e) => $(e).text().trim())
      .get()
      .filter(Boolean);
    let synopsis = $(".novel-description p").text().trim();
    if (!synopsis) {
      synopsis = $(".novel-description").text().replace(/^\s*Synopsis\s*/i, "").trim();
    }

    // Daftar chapter ada di halaman detail (bisa ribuan); ambil lewat regex
    // supaya tidak perlu menelusuri seluruh DOM 4 MB.
    const chapters = [];
    const seen = new Set();
    const esc = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`href="(?:https?:\\/\\/web\\.mgnovel\\.id)?\\/${esc}\\/(\\d+)\\/"`, "g");
    let m;
    while ((m = re.exec(data))) {
      const n = m[1];
      if (seen.has(n)) continue;
      seen.add(n);
      chapters.push({
        title: `Chapter ${n}`,
        url: `${MEIO_BASE_URL}/${slug}/${n}/`,
        date: "",
        number: Number(n),
      });
    }
    chapters.sort((a, b) => a.number - b.number);
    for (const c of chapters) delete c.number;

    return {
      success: true,
      data: {
        source: "meionovels",
        title,
        image: mgnAbs(imageRaw),
        synopsis,
        alternative: "",
        author: authorRaw ? [authorRaw] : [],
        artist: [],
        genres,
        type,
        status,
        chapters,
      },
    };
  } catch (err) {
    return { success: false, message: err.message };
  }
}

async function scrapeMeioChapter(url) {
  try {
    const data = await meioFetch(url);
    const $ = cheerio.load(data);

    const chapterTitle =
      $(".chapter-title-section h1").first().text().trim() ||
      $(".chapter-number").first().text().trim() ||
      $("title").text().replace(/\s*-\s*$/, "").trim();

    $("#chapterContent script").remove();
    let contentHtml = $("#chapterContent").html() || "";
    if (!contentHtml) {
      contentHtml = $("div.chapter-content").first().html() || "";
    }

    const slugParam = url.replace(`${MEIO_BASE_URL}/`, "").replace(/\/+$/, "");
    const series = slugParam.split("/")[0] || "";

    const chapterSlugFromHref = (href) => {
      if (!href) return null;
      try {
        const u = new URL(href, `${MEIO_BASE_URL}/`);
        const seg = u.pathname.split("/").filter(Boolean);
        if (seg.length < 2) return null;
        return `${seg[0]}/${seg[1]}`;
      } catch {
        return null;
      }
    };
    let prevChapter = null;
    let nextChapter = null;
    $(".chapter-nav a").each((_, el) => {
      const a = $(el);
      const cls = String(a.attr("class") || "");
      if (cls.includes("chapters-btn")) return;
      const label = a.text().trim().toLowerCase();
      const target = chapterSlugFromHref(a.attr("href"));
      if (!target) return;
      if (label.includes("prev")) prevChapter = target;
      else if (label.includes("next")) nextChapter = target;
    });

    return {
      success: true,
      source: "meionovels",
      title: chapterTitle,
      prev: prevChapter,
      next: nextChapter,
      contentHtml,
      series,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}


app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "API Komatoon aktif!",
    endpoints: [
      "/komiku/terbaru",
      "/komiku/detail/:slug",
      "/komiku/chapter/:slug",
      "/doujindesu/terbaru",
      "/doujindesu/manhwa/terbaru",
      "/doujindesu/detail/:slug",
      "/doujindesu/chapter/:slug",
      "/doujindesu/search?q=",
    ],
  });
});

// APK home compatibility: use the existing Kiryuu latest scraper.
// Popular rankings are left empty until an actual ranking source is available.
app.get("/kiryuu/home", async (req, res) => {
  const key = "kiryuu:app-home";
  const cached = getCache(key);
  if (cached) return res.json(cached);
  try {
    const response = await coalescedScrape(key, async () => {
      const result = await scrapeKiryuuPustaka({ page: 1 });
      if (!result.data?.length) throw new Error("Kiryuu latest data unavailable");
      return { success: true, data: {
        terbaru: rewriteKiryuuImages(result.data, req),
        populer_manga: [], populer_manhwa: [], populer_manhua: []
      }};
    });
    setCache(key, response, 60);
    res.json(response);
  } catch (error) {
    res.status(502).json({ success: false, message: "Gagal mengambil beranda Kiryuu" });
  }
});

// === Normalisasi thumbnail Komiku ===
// Host yang hidup berganti-ganti: dulu .to mati dan .org (Cloudflare) hidup,
// sekarang kebalikannya — thumbnail.komiku.org NXDOMAIN, sedangkan
// thumbnail.komiku.to (Cloudflare) melayani path yang sama persis.
// HTML sumber komiku selalu menulis .to, jadi semua varian disatukan ke .to.
// Semua response JSON di bawah /komiku (termasuk yang datang dari cache)
// dinormalisasi di satu titik ini.
function fixKomikuThumb(value) {
  if (typeof value === "string") {
    return value.replace(/:\/\/thumbnail\.komiku\.(?:org|to|id|co\.id)\//g, "://thumbnail.komiku.to/");
  }
  if (Array.isArray(value)) return value.map(fixKomikuThumb);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = fixKomikuThumb(v);
    return out;
  }
  return value;
}

app.use("/komiku", (_req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (payload) => originalJson(fixKomikuThumb(payload));
  next();
});

const komikuV2 = require("./komiku_v2");

// === Route: Komiku Terbaru ===
app.get("/komiku/terbaru", async (req, res) => {
  const cacheKey = "komiku:terbaru";
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const data = await coalescedScrape(cacheKey, () => komikuV2.scrapeKomikuTerbaru());
    if (data.length === 0) {
      return res
        .status(500)
        .json({ success: false, message: "Gagal mengambil data terbaru." });
    }

    const responseData = { success: true, total: data.length, data };
    setCache(cacheKey, responseData, 60); // 1 menit (60 detik)
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// === Home (Gabungan semua data: Terbaru + Populer Manga/Manhwa/Manhua) ===
app.get("/komiku/home", async (_, res) => {
  const cacheKey = "komiku:home";
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const [terbaru, populerManga, populerManhwa, populerManhua] =
        await Promise.all([
          komikuV2.scrapeKomikuTerbaru(),
          komikuV2.scrapeKomikuPopuler("Manga"),
          komikuV2.scrapeKomikuPopuler("Manhwa"),
          komikuV2.scrapeKomikuPopuler("Manhua"),
        ]);

      return {
        success: true,
        message: "Gabungan semua data komik",
        data: {
          terbaru,
          populer_manga: populerManga,
          populer_manhwa: populerManhwa,
          populer_manhua: populerManhua,
        },
      };
    });

    // Guard: kalau semua seksi kosong, jangan simpan/balas sebagai sukses.
    // Mencegah perubahan struktur situs lolos diam-diam (pernah terjadi:
    // #Komik_Populer hilang -> populer_* kosong tapi tetap 200 OK).
    const d = responseData.data;
    const totalItems =
      (d.terbaru?.length || 0) +
      (d.populer_manga?.length || 0) +
      (d.populer_manhwa?.length || 0) +
      (d.populer_manhua?.length || 0);

    if (totalItems === 0) {
      console.error("❌ [Home] Semua seksi kosong - selector mungkin sudah usang");
      return res.status(502).json({
        success: false,
        message: "Gagal mengambil data home (semua sumber kosong)",
      });
    }

    if ((d.populer_manga?.length || 0) === 0) {
      console.warn("⚠️ [Home] populer_manga kosong - cek selector scrapeKomikuPopuler");
    }

    setCache(cacheKey, responseData, 60); // 1 menit (60 detik)
    res.json(responseData);
  } catch (err) {
    console.error("Gagal ambil data home:", err.message);
    res.status(500).json({
      success: false,
      message: "Gagal mengambil data home",
      error: err.message,
    });
  }
});

// === Route: Detail Komik ===
app.get("/komiku/detail/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) {
    return res
      .status(400)
      .json({ success: false, message: "Slug tidak diberikan!" });
  }

  const cacheKey = `komiku:detail:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, () => {
      const fullUrl = `https://komiku.to/manga/${slug}/`;
      return komikuV2.scrapeKomikuDetail(fullUrl);
    });

    if (result && result.success) {
      setCache(cacheKey, result, 900); // 15 menit (900 detik)
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// === Route: Chapter ===
// ── Fallback Komiku via komiku.online ────────────────
// komiku.org diblokir Cloudflare untuk IP server ini, tapi komiku.online
// menyajikan katalog yang sama dengan URL /baca/<slug>/ dan gambar di
// manga.gogoanime.fit. Dipakai sebelum fallback ke Komikid.
async function scrapeKomikuOnlineChapter(slug) {
  const url = `https://www.komiku.online/baca/${encodeURIComponent(slug)}/`;
  try {
    const { data } = await axios.get(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
      },
      timeout: 20000,
      maxContentLength: 25 * 1024 * 1024,
    });
    if (typeof data !== "string" || data.length < 5000) return null;
    if (/Halaman tidak ditemukan/i.test(data)) return null;

    const seen = new Set();
    const images = [];
    const matches = data.match(/https:\/\/[^"'\s\\]+\.(?:jpg|jpeg|png|webp)/gi) || [];
    for (const raw of matches) {
      const image = raw.replace(/&amp;/g, "&");
      if (seen.has(image)) continue;
      // Hanya gambar chapter (…/<chapter>/001.jpg), bukan poster/ads.
      if (!/\/\d+\.(?:jpg|jpeg|png|webp)$/i.test(image)) continue;
      if (/thumbnail|poster|ads|logo|favicon/i.test(image)) continue;
      seen.add(image);
      images.push(image);
    }
    if (images.length < 2) return null;

    const mangaId = slug.replace(/-chapter-[\d.]+$/i, "");
    const chapterMatch = slug.match(/-chapter-([\d.]+)$/i);
    const chapterLabel = chapterMatch ? `Chapter ${chapterMatch[1]}` : "Chapter";

    // Navigasi: cari link chapter sebelumnya/berikutnya di halaman.
    const prevMatch = data.match(new RegExp(`/baca/${mangaId}-chapter-([\\d.]+)/`, "g")) || [];
    const numbers = [...new Set(prevMatch.map((link) => link.match(/-chapter-([\d.]+)\//)?.[1]).filter(Boolean))];
    const current = chapterMatch ? Number(chapterMatch[1]) : null;
    const numeric = numbers.map(Number).sort((a, b) => a - b);
    const prevNum = current !== null ? [...numeric].reverse().find((n) => n < current) : undefined;
    const nextNum = current !== null ? numeric.find((n) => n > current) : undefined;

    return {
      success: true,
      mangaId,
      chapterSlug: slug,
      currentChapter: chapterLabel,
      images,
      prev: prevNum !== undefined ? `${mangaId}-chapter-${prevNum}` : null,
      next: nextNum !== undefined ? `${mangaId}-chapter-${nextNum}` : null,
      fallback_source: "komiku.online",
      source_broken: false,
      message: "Gambar dari sumber cadangan (Komiku Online).",
    };
  } catch (error) {
    vlog(`[Komiku] fallback komiku.online gagal untuk ${slug}: ${error.message}`);
    return null;
  }
}

app.get("/komiku/chapter/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) {
    return res
      .status(400)
      .json({ success: false, message: "Slug tidak diberikan!" });
  }

  const cacheKey = `komiku:chapter:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, async () => {
      // Pembaca kadang memakai nomor ber-nol ("chapter-01") sedangkan sumber
      // menyimpan tanpa nol ("chapter-1"). Tanpa varian ini, chapter yang ada
      // tetap berakhir "gagal" walau datanya tersedia.
      const altSlug = slug.replace(/-chapter-0+(\d)/, "-chapter-$1");

      const fullUrl = `https://komiku.to/${slug}/`;
      let resData = await komikuV2.scrapeKomikuChapter(fullUrl);

      if (!resData?.success && altSlug !== slug) {
        resData = await komikuV2.scrapeKomikuChapter(`https://komiku.to/${altSlug}/`);
      }

      // Komiku sejak Okt 2026 dilindungi Cloudflare ("Just a moment"), jadi
      // scrape langsung sering 403. Banyak judul & slug chapter sama persis di
      // Komikid (sumber slot 1), jadi pakai itu sebagai cadangan. Ringan: cuma
      // satu request HTTP internal, tanpa proses/browser tambahan.
      if (!resData?.success) {
        const online = await scrapeKomikuOnlineChapter(slug);
        if (online?.success) resData = online;
      }

      if (!resData?.success) {
        try {
          const altRes = await fetch(
            `http://127.0.0.1:${PORT}/komikid/chapter/${encodeURIComponent(altSlug || slug)}`,
            { signal: AbortSignal.timeout(20000) },
          );
          const alt = await altRes.json();
          if (alt?.success && Array.isArray(alt.images) && alt.images.length) {
            // Komikid me-rewrite gambar ke host request-nya (127.0.0.1) karena
            // dipanggil internal → ganti ke domain API publik.
            const publicBase = "https://api.ryukomik.com";
            const cleanNav = (value) =>
              typeof value === "string"
                ? value.replace(/\/?\?agc_[a-z]+=1$/i, "").replace(/\/+$/, "")
                : value;
            resData = {
              ...alt,
              images: alt.images.map((url) =>
                String(url).replace(/^https?:\/\/127\.0\.0\.1:\d+/i, publicBase),
              ),
              prev: cleanNav(alt.prev),
              next: cleanNav(alt.next),
              fallback_source: "komikid",
              source_broken: false,
              message: "Gambar dari sumber cadangan (Komikid).",
            };
            vlog(`↩️ [Komiku→Komikid] ${slug}`);
          }
        } catch (fallbackError) {
          vlog(`⚠️ Fallback komikid gagal untuk ${slug}: ${fallbackError.message}`);
        }
      }

      // Gambar hasil fallback Komikid sudah lewat proxy /komikid/image —
      // jangan dibungkus lagi dengan /komiku/image (double proxy = CPU & RAM).
      if (
        resData?.success &&
        Array.isArray(resData.images) &&
        resData.fallback_source !== "komikid"
      ) {
        resData.images = resData.images
          .filter(Boolean)
          .map((imageUrl) => toKomikuWorkerImageUrl(imageUrl, req));
      }
      return resData;
    });

    if (result && result.success) {
      const ttl = result.fallback_source === "komikid" ? 6 * 3600 : 1800;
      setCache(cacheKey, result, ttl);
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get("/komiku/search", async (req, res) => {
  const { q } = req.query;
  if (!q) {
    return res
      .status(400)
      .json({ success: false, message: "Masukkan parameter ?q=" });
  }

  const cacheKey = `komiku:search:${q}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const results = await komikuV2.scrapeKomikuSearch(q);
      return {
        success: true,
        total: results.length,
        query: q,
        data: results,
      };
    });

    setCache(cacheKey, responseData, 60); // 1 menit (60 detik)
    res.json(responseData);
  } catch (err) {
    console.error(err.message);
    res
      .status(500)
      .json({ success: false, message: "Gagal mengambil data pencarian" });
  }
});

app.get("/komiku/list", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const huruf = req.query.huruf || null;
    const tipe = req.query.tipe || null;

    const cacheKey = `komiku:list:p:${page}:h:${huruf}:t:${tipe}`;
    const cached = getCache(cacheKey);
    if (cached) {
      vlog(`⚡ [Cache Hit] ${cacheKey}`);
      return res.json(cached);
    }

    const responseData = await coalescedScrape(cacheKey, async () => {
      const data = await komikuV2.scrapeKomikuList({
        page,
        huruf,
        tipe,
      });
      return {
        success: true,
        source: "komiku",
        ...data,
      };
    });

    setCache(cacheKey, responseData, 60); // 1 menit (60 detik)
    res.json(responseData);
  } catch (err) {
    console.error("❌ API /komiku/list error:", err.message);
    res.status(500).json({
      success: false,
      error: err.message,
    });
  }
});

app.get("/genre/:genre", async (req, res) => {
  const { genre } = req.params;
  const { page } = req.query;
  const currentPage = page || 1;

  const cacheKey = `komiku:genre:${genre}:p:${currentPage}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const data = await komikuV2.scrapeGenreKomiku(genre, currentPage);
      return {
        genre,
        page: currentPage,
        total: data.length,
        results: data,
      };
    });

    setCache(cacheKey, responseData, 60); // 1 menit
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =======================================================
// 📚 ROUTE: PUSTAKA KOMIKU (API)
// =======================================================
app.get("/komiku/pustaka", async (req, res) => {
  const page = parseInt(req.query.page) || 1;

  const cacheKey = `komiku:pustaka:p:${page}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const data = await komikuV2.scrapeKomikuPustaka(page);
      if (!data.length) {
        return {
          success: true,
          page,
          total: 0,
          data: [],
          warning: "Data kosong / API Komiku sedang limit",
        };
      }
      return {
        success: true,
        source: "komiku.to",
        page,
        total: data.length,
        data,
      };
    });

    setCache(cacheKey, responseData, 60); // 1 menit
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/komiku/filters", async (req, res) => {
  const cacheKey = "komiku:filters";
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const data = await komikuV2.scrapeKomikuFilters();
      return {
        success: true,
        data,
      };
    });

    setCache(cacheKey, responseData, 3600); // 1 jam (dulu 12 jam)
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/komiku/pustaka-filter", async (req, res) => {
  try {
    const { orderby, tipe, genre, genre2, status } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);

    const cacheKey = `komiku:pustaka-filter:o:${orderby}:t:${tipe}:g:${genre}:g2:${genre2}:s:${status}:p:${page}`;
    const cached = getCache(cacheKey);
    if (cached) {
      vlog(`⚡ [Cache Hit] ${cacheKey}`);
      return res.json(cached);
    }

    const responseData = await coalescedScrape(cacheKey, async () => {
      console.log("🔄 Scrape Filter:", {
        page,
        orderby,
        tipe,
        genre,
        genre2,
        status,
      });

      const data = await komikuV2.scrapeKomikuPustakaFilter({
        orderby,
        tipe,
        genre,
        genre2,
        status,
        page,
      });

      return {
        success: true,
        query: {
          page,
          orderby,
          tipe,
          genre,
          genre2,
          status,
        },
        ...data,
      };
    });

    setCache(cacheKey, responseData, 60); // 1 menit
    res.json(responseData);
  } catch (err) {
    console.error("❌ API filter error:", err.message);
    res.status(500).json({
      success: false,
      error: err.message,
    });
  }
});

app.get("/kiryuu/pustaka", async (req, res) => {
  const page = parseInt(req.query.page) || 1;

  const cacheKey = `kiryuu:pustaka:p:${page}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const result = await scrapeKiryuuPustaka({ page });

      if (!result.data.length) {
        return {
          success: true,
          page,
          total: 0,
          data: [],
          warning: "Data kosong / Kiryuu limit",
        };
      }

      return {
        success: true,
        source: "v6.kiryuu.to",
        page,
        total: result.data.length,
        data: rewriteKiryuuImages(result.data, req),
      };
    });

    setCache(cacheKey, responseData, 60); // 1 menit
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── KIRYUU FILTER OPTIONS (via WP REST) ──────────────
app.get("/kiryuu/filters", async (req, res) => {
  const cacheKey = "kiryuu:filters";
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }
  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const data = await scrapeKiryuuFilters();
      return { success: true, data };
    });
    setCache(cacheKey, responseData, 3600); // 1 jam (dulu 12 jam)
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── KIRYUU PUSTAKA FILTER (via WP REST) ──────────────
app.get("/kiryuu/pustaka-filter", async (req, res) => {
  try {
    const { orderby, tipe, genre, genre2, status } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);

    const cacheKey = `kiryuu:pustaka-filter:o:${orderby}:t:${tipe}:g:${genre}:g2:${genre2}:s:${status}:p:${page}`;
    const cached = getCache(cacheKey);
    if (cached) {
      vlog(`⚡ [Cache Hit] ${cacheKey}`);
      return res.json(cached);
    }

    const responseData = await coalescedScrape(cacheKey, async () => {
      const result = await scrapeKiryuuPustakaFilter({ orderby, tipe, genre, genre2, status, page });
      return {
        success: true,
        query: { page, orderby, tipe, genre, genre2, status },
        data: rewriteKiryuuImages(result.data, req),
        hasMore: result.hasMore,
      };
    });

    setCache(cacheKey, responseData, 60); // 1 menit
    res.json(responseData);
  } catch (err) {
    console.error("❌ Kiryuu pustaka-filter route error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/kiryuu/image", async (req, res) => {
  try {
    const imageUrl = getOriginalKiryuuImageUrl(req.query.url || "");

    // Validasi: yuucdn.com + kiryuu.to/org yang boleh diproxy lewat sini
    let isAllowed = false;
    let isKiryuuHost = false;
    try {
      const parsedUrl = new URL(imageUrl);
      const host = parsedUrl.hostname.toLowerCase();
      if (host === "yuucdn.com" || host.endsWith(".yuucdn.com")) {
        isAllowed = true;
      } else if (host === "kiryuu.to" || host.endsWith(".kiryuu.to") || host === "kiryuu.org" || host.endsWith(".kiryuu.org") || host === "kiryuu.io" || host.endsWith(".kiryuu.io") || host === "kiryuu.id" || host.endsWith(".kiryuu.id")) {
        isAllowed = true;
        isKiryuuHost = true;
      }
    } catch (e) {
      isAllowed = false;
    }

    if (!imageUrl || !isAllowed) {
      return res.status(400).send("URL gambar tidak valid");
    }

    // PENTING: v7.kiryuu.to membalas 403 (Cloudflare 1011) untuk SEMUA request
    // yang membawa header Referer apa pun, dan 403 (1010) untuk UA non-browser.
    // Jadi untuk host kiryuu: UA browser saja, TANPA Referer.
    const headers = isKiryuuHost
      ? {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
          Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        }
      : {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
          Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
          Referer: `${KIRYUU_BASE_URL}/`,
        };

    let imageBuffer;
    let contentType = "image/jpeg";
    const errors = [];
    const isYuucdn = imageUrl.includes("yuucdn.com");

    // Helper: cek magic bytes buat validasi gambar beneran (bukan placeholder/protected)
    function isValidImage(buf) {
      if (!Buffer.isBuffer(buf) || buf.length < 500) return false;
      const head = buf.slice(0, 4);
      return (head[0] === 0xFF && head[1] === 0xD8) ||  // JPEG
             (head[0] === 0x89 && head[1] === 0x50) ||  // PNG
             (head[0] === 0x52 && head[1] === 0x49) ||  // WEBP (RIFF)
             (head[0] === 0x47 && head[1] === 0x49);    // GIF
    }

    function trySetImage(buf, ct, strategy, url) {
      if (!isValidImage(buf)) return false;
      imageBuffer = buf;
      contentType = ct.startsWith("image/") ? ct : "image/jpeg";
      vlog(`[Kiryuu Proxy] ✅ ${strategy} berhasil untuk ${url}`);
      return true;
    }

    // === STRATEGI 0: Direct fetch (prioritas — cepet kalo yuucdn gak proteksi) ===
    if (!imageBuffer) {
      try {
        const response = await axios.get(imageUrl, {
          responseType: "arraybuffer",
          timeout: 10000,
          headers,
          httpsAgent: agentForImageUrl(imageUrl),
        });
        const ct = response.headers["content-type"] || "";
        if (!trySetImage(response.data, ct, "Direct fetch", imageUrl)) {
          errors.push("direct:response-bukan-gambar-valid");
        }
      } catch (err) {
        errors.push(`direct:${shortErr(err)}`);
      }
    }

    // === STRATEGI 1: Dedicated yuucdn Worker Proxy (kalo direct kena blokir yuucdn) ===
    if (!imageBuffer && isYuucdn && YUUCDN_PROXY_URL) {
      try {
        const yuucdnWorkerUrl = `${YUUCDN_PROXY_URL}${YUUCDN_PROXY_URL.includes("?") ? "&" : "?"}url=${encodeURIComponent(imageUrl)}&referer=${encodeURIComponent(KIRYUU_BASE_URL + "/")}`;
        const response = await axios.get(yuucdnWorkerUrl, {
          responseType: "arraybuffer",
          timeout: 15000,
        });
        const ct = response.headers["content-type"] || "";
        if (!trySetImage(response.data, ct, "Yuucdn Worker", imageUrl)) {
          errors.push("yuucdn-worker:bukan-gambar-valid");
        }
      } catch (err) {
        errors.push(`yuucdn-worker:${shortErr(err)}`);
      }
    }

    // === STRATEGI 2: Cloudflare Worker Proxy (fallback umum) ===
    const workerUrl = kiryuuProxyUrl(imageUrl);
    if (!imageBuffer && workerUrl) {
      try {
        const response = await axios.get(workerUrl, {
          responseType: "arraybuffer",
          timeout: 15000,
          headers,
        });
        const ct = response.headers["content-type"] || "";
        if (!trySetImage(response.data, ct, "Worker proxy", imageUrl)) {
          errors.push("worker:response-bukan-gambar-valid");
        }
      } catch (err) {
        errors.push(`worker:${shortErr(err)}`);
      }
    }

    // === STRATEGI 3: Cloudscraper (bypass Cloudflare challenge) ===
    if (!imageBuffer) {
      try {
        const csResult = await cloudscraper.get({
          uri: imageUrl,
          encoding: null,
          timeout: 20000,
          headers,
          agent: agentForImageUrl(imageUrl),
        });
        if (Buffer.isBuffer(csResult) && csResult.length > 500) {
          if (trySetImage(csResult, "image/jpeg", "Cloudscraper", imageUrl)) {
            if (csResult[0] === 0x89) contentType = "image/png";
            else if (csResult[0] === 0x52) contentType = "image/webp";
            else if (csResult[0] === 0x47) contentType = "image/gif";
          } else {
            errors.push("cloudscraper:response-bukan-gambar-valid");
          }
        } else {
          errors.push("cloudscraper:response-terlalu-kecil-atau-bukan-buffer");
        }
      } catch (err) {
        errors.push(`cloudscraper:${shortErr(err)}`);
      }
    }

    if (!imageBuffer) {
      console.error(`[Kiryuu Proxy] ❌ Semua strategi gagal untuk ${imageUrl}: ${errors.join(" -> ")}`);
      return res.status(502).send(`Gagal mengambil gambar: ${errors.join(" -> ")}`);
    }

    res.set("Content-Type", contentType);
    res.set("Cache-Control", "public, max-age=86400, s-maxage=86400");
    res.send(imageBuffer);
  } catch (err) {
    console.error("Kiryuu image proxy error:", err.message);
    res.status(502).send(`Gagal mengambil gambar Kiryuu: ${err.message}`);
  }
});

const ALLOWED_KOMIKU_HOSTS = new Set([
  "komiku.org",
  "www.komiku.org",
  "cdn.komiku.org",
  "komiku.to",
  "www.komiku.to",
  "image1.komiku.to",
  "manga.gogoanime.fit",
]);

function isAllowedKomikuImageUrl(url) {
  try {
    const parsed = new URL(url);

    if (!["http:", "https:"].includes(parsed.protocol)) {
      return false;
    }

    if (ALLOWED_KOMIKU_HOSTS.has(parsed.hostname)) {
      return true;
    }

    // CDN gambar baru (tema komiku 2026): img.mangaku.top. Tanpa ini semua
    // halaman chapter balas 403 walau berkasnya sehat.
    if (parsed.hostname === "img.mangaku.top" || parsed.hostname.endsWith(".mangaku.top")) {
      return true;
    }

    return parsed.hostname.endsWith(".komiku.org") || parsed.hostname.endsWith(".komiku.to");
  } catch {
    return false;
  }
}

// Beberapa host image komiku.to bisa TIDAK merespons dari VPS — bahkan
// untuk file yang valid — sementara host lain menyediakan path yang persis
// sama (terbukti saat diuji: image2 membalas 200, sedangkan image9/7/5/3
// timeout di tahap TCP). Karena path file di semua mirror identik, host asal
// yang mati tidak boleh langsung membalas 502 — alihkan ke mirror dulu.
// Urutan dimulai dari host yang terbukti hidup.
const KOMIKU_IMAGE_MIRRORS = [
  "image2.komiku.to",
  "image5.komiku.to",
  "image3.komiku.to",
  "image6.komiku.to",
  "image8.komiku.to",
  "image4.komiku.to",
  "image1.komiku.to",
  "image7.komiku.to",
  "image9.komiku.to",
];

// Timeout per percobaan. Host yang hidup terukur membalas 0,11 detik, jadi
// batas ini hanya benar-benar dipakai oleh host yang TIDAK merespons — dan
// menunggunya adalah biaya lambatnya sembilan detik tadi. Diringkas jadi 3
// detik: host hidup yang lambat tetap sempat masuk, yang mati cepat dilepas.
const KOMIKU_IMAGE_TIMEOUT_MS = 3000;
// Batas total percobaan (host asal + mirror) supaya kasus semua-host-mati
// tidak membuat pengunjung menunggu puluhan detik tanpa hasil.
const KOMIKU_IMAGE_MAX_ATTEMPTS = 4;

// Catatan: host yang TIDAK merespons sama sekali (timeout/refused/reset)
// ditandai mati sementara supaya tidak ditelepon lagi tiap gambar. Tanpa
// ini, satu halaman chapter berisi 20 gambar dari host mati akan menunggu
// timeout 20 kali; dengan penandaan hanya gambar pertama yang membayar.
// Ini MEMANGKAS beban VPS (percobaan yang pasti gagal dibuang), tidak
// menambahnya — dan tanpa setInterval apa pun: entri kedaluwarsa dibersihkan
// saat dipakai, jadi tidak ada pekerjaan latar belakang baru.
const KOMIKU_IMAGE_HOST_DEAD_MS = 10 * 60 * 1000;
const komikuImageHostDeadUntil = new Map();

function komikuImageHostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function komikuImageHostIsDead(hostname) {
  if (!hostname) return false;
  const deadUntil = komikuImageHostDeadUntil.get(hostname);
  if (!deadUntil) return false;
  if (Date.now() >= deadUntil) {
    // Masa blokir habis → coba lagi seperti biasa.
    komikuImageHostDeadUntil.delete(hostname);
    return false;
  }
  return true;
}

function komikuImageHostMarkDead(hostname) {
  if (!hostname) return;
  komikuImageHostDeadUntil.set(hostname, Date.now() + KOMIKU_IMAGE_HOST_DEAD_MS);
  // Penjaga ukuran map tetap kecil kalau ada host yang tak pernah dicek lagi.
  if (komikuImageHostDeadUntil.size > 64) {
    komikuImageHostDeadUntil.clear();
  }
}

function komikuImageHostMarkAlive(hostname) {
  if (hostname && komikuImageHostDeadUntil.has(hostname)) {
    komikuImageHostDeadUntil.delete(hostname);
  }
}

function komikuImageUrlOn(imageUrl, hostname) {
  try {
    const parsed = new URL(imageUrl);
    parsed.hostname = hostname;
    return parsed.toString();
  } catch {
    return imageUrl;
  }
}

// Ambil gambar komiku: host asal dulu, lalu mirror bila host asal tidak
// merespons sama sekali (timeout/refused/reset) atau membalas 5xx.
// Balasan 4xx dari server yang HIDUP langsung dilempar — berarti file
// memang tidak ada atau link expired, bukan masalah koneksi — jadi tidak
// membuang waktu mencoba mirror.
async function fetchKomikuImage(imageUrl) {
  const hostname = komikuImageHostOf(imageUrl);

  const allCandidates = [imageUrl];
  for (const mirror of KOMIKU_IMAGE_MIRRORS) {
    if (mirror === hostname) continue;
    allCandidates.push(komikuImageUrlOn(imageUrl, mirror));
  }

  // Buang host yang sedang ditandai mati. Kalau semuanya ikut terbuang, pakai
  // daftar penuh kembali supaya tetap ada yang dicoba — host bisa saja sudah
  // pulih dan penandaan lama tidak boleh mengunci semuanya.
  let candidates = allCandidates.filter(
    (candidate) => !komikuImageHostIsDead(komikuImageHostOf(candidate)),
  );
  if (candidates.length === 0) candidates = allCandidates;
  candidates = candidates.slice(0, KOMIKU_IMAGE_MAX_ATTEMPTS);

  let lastError = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const target = candidates[i];
    const targetHost = komikuImageHostOf(target);
    try {
      const response = await axios.get(target, {
        responseType: "stream",
        timeout: KOMIKU_IMAGE_TIMEOUT_MS,
        httpsAgent: agentForImageUrl(target),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
          Referer: "https://komiku.to/",
        },
      });
      komikuImageHostMarkAlive(targetHost);
      if (i > 0) {
        vlog(
          `🔄 [Komiku Image] Host asal tidak merespons, pakai mirror ${targetHost}`,
        );
      }
      return response;
    } catch (err) {
      lastError = err;
      const status = err.response?.status;
      // 403 dari komiku.org = blokir Cloudflare (bukan file hilang).
      // Jangan langsung lempar; coba proxy worker dulu di bawah.
      if (status === 403) break;
      if (typeof status === "number" && status >= 400 && status < 500) {
        throw err;
      }
      // Tidak ada balasan sama sekali (status kosong = timeout/refused/reset)
      // → tandai mati sementara. Balasan 5xx tidak ditandai karena servernya
      // tetap terjangkau, cuma sedang bermasalah.
      if (!status) {
        komikuImageHostMarkDead(targetHost);
      }
    }
  }

  // Fallback proxy worker: komiku.org memblokir IP datacenter (403), tapi
  // worker proxy mengembalikan byte gambar asli. Coba host asal lalu mirror.
  if (MEIO_PROXY_URL) {
    for (const target of allCandidates.slice(0, KOMIKU_IMAGE_MAX_ATTEMPTS)) {
      try {
        const sep = MEIO_PROXY_URL.includes("?") ? "" : "?url=";
        const proxied = `${MEIO_PROXY_URL}${sep}${encodeURIComponent(target)}&referer=${encodeURIComponent("https://komiku.org/")}`;
        const response = await axios.get(proxied, {
          responseType: "stream",
          timeout: 15000,
          headers: { Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8" },
        });
        const ct = response.headers["content-type"] || "";
        if (ct.startsWith("image/")) return response;
        response.data.destroy?.();
      } catch (err) {
        lastError = err;
      }
    }
  }

  throw lastError || new Error("Gagal mengambil gambar Komiku");
}

app.get("/komiku/image", async (req, res) => {
  try {
    const imageUrl = req.query.url || "";

    if (!imageUrl) {
      return res.status(400).send("Missing url");
    }

    if (!isAllowedKomikuImageUrl(imageUrl)) {
      return res.status(403).send("Image host not allowed");
    }

    const response = await fetchKomikuImage(imageUrl);

    // Hancurkan stream jika koneksi client terputus sebelum gambar selesai diunduh
    req.on("close", () => {
      if (response && response.data && !response.data.destroyed) {
        response.data.destroy();
      }
    });

    const contentType = response.headers["content-type"] || "image/jpeg";

    if (!contentType.startsWith("image/")) {
      return res.status(415).send("Upstream is not an image");
    }

    res.set("Content-Type", contentType);
    res.set("Cache-Control", "public, max-age=604800, s-maxage=604800");
    // Destroy upstream stream kalau klien putus di tengah jalan, supaya
    // buffer tidak menggantung di off-heap (penyebab RSS membengkak).
    res.on("close", () => response.data.destroy?.());
    response.data.on("error", () => res.destroy?.());
    response.data.pipe(res);
  } catch (err) {
    const status = err.response?.status;
    if (status === 410 || status === 403) {
      vlog(`🕒 [Komiku Image] Link expired/blocked (${status})`);
      return res
        .status(410)
        .send("Link gambar Komiku sudah expired. Ambil ulang dari /komiku/chapter/:slug");
    }
    console.error("Komiku image proxy error:", err.message);
    res.status(502).send("Gagal mengambil gambar Komiku");
  }
});

app.get("/doujindesu/image", async (req, res) => {
  try {
    const imageUrl = req.query.url;

    if (!isAllowedDoujindesuImageUrl(imageUrl)) {
      return res.status(400).send("URL gambar Doujindesu tidak valid");
    }

    const response = await axios.get(imageUrl, {
      responseType: "stream",
      timeout: 30000,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Referer: DOUJINDESU_BASE_URL,
        Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      },
      httpsAgent: doujindesuCloudflareAgent,
    });

    res.set({
      "Content-Type": response.headers["content-type"] || "image/webp",
      "Cache-Control": "public, max-age=86400",
    });

    // Destroy upstream stream kalau klien putus di tengah jalan.
    res.on("close", () => response.data.destroy?.());
    response.data.on("error", () => res.destroy?.());
    response.data.pipe(res);
  } catch (err) {
    const status = err.response?.status;

    // Link presigned S3 Doujindesu (amz-*.desu.pics) punya masa berlaku
    // keras lewat X-Amz-Expires (biasanya 24 jam). Setelah lewat, Cloudflare
    // membalas 410 "link expired". Ini BUKAN kegagalan server, jadi jangan
    // dilaporkan sebagai 500 — beri 410 agar klien tahu harus re-scrape.
    if (status === 410 || status === 403) {
      vlog(`🕒 [Doujindesu Image] Link expired/blocked (${status})`);
      return res
        .status(410)
        .send(
          "Link gambar Doujindesu sudah expired. Ambil ulang dari /doujindesu/chapter/:slug",
        );
    }

    res.status(502).send("Gagal mengambil gambar: " + err.message);
  }
});

app.get("/kiryuu/detail/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) {
    return res.status(400).json({
      success: false,
      message: "Slug tidak diberikan!",
    });
  }

  const cacheKey = `kiryuu:detail:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, async () => {
      const fullUrl = `${KIRYUU_BASE_URL}/manga/${slug}/`;
      const details = await scrapeKiryuuDetail(fullUrl);
      return rewriteKiryuuImages(details, req);
    });

    if (result && result.success) {
      setCache(cacheKey, result, 900); // 15 menit
    }
    res.json(result);
  } catch (err) {
    console.error("Route error:", err.message);
    res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server",
    });
  }
});

// Daftar chapter Kiryuu via admin-ajax, satu halaman per panggilan.
async function fetchKiryuuChapterPage(mangaId, page = 1, referer = `${KIRYUU_BASE_URL}/`) {
  const ajaxUrl = `${KIRYUU_BASE_URL}/wp-admin/admin-ajax.php?manga_id=${mangaId}&page=${page}&action=chapter_list`;
  const html = await kiryuuFetch(ajaxUrl, {
    referer,
    timeout: 20000,
    headers: {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "X-Requested-With": "XMLHttpRequest",
    },
  });
  const $$ = cheerio.load(html);
  const rows = [];
  $$("#chapter-list > div").each((i, el) => {
    const node = $$(el);
    const link = node.find("a").attr("href") || "";
    if (!link) return;
    rows.push({
      title: node.find("span").first().text().trim(),
      link,
      slug: link.split("/manga/")[1]?.replace(/\/$/, "") || "",
    });
  });
  return rows;
}

/**
 * Chapter Kiryuu punya dua bentuk slug:
 *   - "eleceed/chapter-404.147631" → /manga/eleceed/chapter-404.147631/ valid
 *   - "eleceed-chapter-404"        → /manga/eleceed-chapter-404/ = 404
 * Bentuk kedua dipetakan ke URL asli lewat daftar chapter halaman detail.
 */
async function resolveKiryuuChapterUrl(slug) {
  const directUrl = `${KIRYUU_BASE_URL}/manga/${slug}/`;
  // Fitur ini berbiaya egress (detail + daftar chapter), jadi MATI secara
  // default. Nyalakan hanya bila memang dibutuhkan:
  //   KIRYUU_CHAPTER_MAP=on pm2 restart ryukomik-backend
  if (process.env.KIRYUU_CHAPTER_MAP !== "on") return directUrl;
  if (/chapter-[\d.]+\.\d+/i.test(slug)) return directUrl;

  const match = String(slug).match(/^(.*?)-chapter-([\d.]+)$/i);
  if (!match) return directUrl;

  const mangaSlug = match[1];
  const chapterNo = Number.parseFloat(match[2]);
  if (!Number.isFinite(chapterNo)) return directUrl;

  const resolvedKey = `kiryuu:churl:${slug}`;
  const cachedUrl = getCache(resolvedKey);
  if (cachedUrl) return cachedUrl;

  const detailKey = `kiryuu:detail:${mangaSlug}`;
  let detail = getCache(detailKey);
  if (!detail?.success) {
    detail = await scrapeKiryuuDetail(`${KIRYUU_BASE_URL}/manga/${mangaSlug}/`);
    if (detail?.success) setCache(detailKey, detail, 900);
  }

  const pickLink = (rows) => {
    const row = rows.find((r) => {
      const num = `${r.link} ${r.slug}`.match(/chapter-([\d.]+)/i);
      return num && Number.parseFloat(num[1]) === chapterNo;
    });
    return row?.link || "";
  };

  let targetLink = pickLink(Array.isArray(detail?.data?.chapters) ? detail.data.chapters : []);

  // Chapter lama biasanya tidak ada di halaman pertama; telusuri halaman lanjut.
  if (!targetLink && detail?.data?.manga_id) {
    const referer = `${KIRYUU_BASE_URL}/manga/${mangaSlug}/`;
    for (let page = 2; page <= 8 && !targetLink; page += 1) {
      try {
        const rows = await fetchKiryuuChapterPage(detail.data.manga_id, page, referer);
        if (!rows.length) break;
        targetLink = pickLink(rows);
      } catch (err) {
        console.log(`[Kiryuu] Gagal ambil daftar chapter halaman ${page}:`, err.message);
        break;
      }
    }
  }

  if (targetLink) {
    setCache(resolvedKey, targetLink, 6 * 3600);
    console.log(`[Kiryuu] ${slug} → ${targetLink}`);
    return targetLink;
  }
  return directUrl;
}

app.get(/^\/kiryuu\/chapter\/(.+)/, async (req, res) => {
  const slug = req.params[0];

  const cacheKey = `kiryuu:chapter:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, async () => {
      const fullUrl = await resolveKiryuuChapterUrl(slug);
      const chapter = await scrapeKiryuuChapter(fullUrl);
      const probe = await probeKiryuuChapterImages(chapter);
      const rewritten = rewriteKiryuuImages(chapter, req);
      return { ...rewritten, source_status: probe.status, source_broken: probe.broken };
    });

    if (result && result.success) {
      setCache(cacheKey, result, 1800); // 30 menit (dulu 2 jam)
    }
    res.json(result);
  } catch (err) {
    res.json({
      success: false,
      message: err.message,
    });
  }
});

app.get("/kiryuu/search", async (req, res) => {
  const query = String(req.query.q || "").trim();
  if (!query) return res.status(400).json({ success: false, message: "Masukkan parameter ?q=" });
  const cacheKey = `kiryuu:search:${query.toLowerCase()}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const searchPageUrl = `${KIRYUU_BASE_URL}/advanced-search/`;
      const searchPage = await kiryuuFetch(searchPageUrl, { referer: searchPageUrl, timeout: 12000 });
      const endpointMatch = String(searchPage).match(/(?:hx-post|data-hx-post|data-url)\s*=\s*["']([^"']*wp-admin\/admin-ajax\.php\?[^"']*action=search[^"']*)["']/i);
      if (!endpointMatch) throw new Error("Endpoint pencarian Kiryuu tidak ditemukan");
      const searchUrl = endpointMatch[1].replace(/&#0*38;|&amp;/gi, "&").replace(/^\/+/, `${KIRYUU_BASE_URL}/`);
      if (!/[?&]nonce=[^&]+/i.test(searchUrl)) throw new Error("Nonce pencarian Kiryuu tidak valid");
      let data = null;
      let lastSearchErr = null;
      for (const base of getOrderedKiryuuProxies()) {
        const proxySearchUrl = buildKiryuuProxyUrl(base, searchUrl, searchPageUrl);
        try {
          const resp = await axios.post(proxySearchUrl, new URLSearchParams({ query }).toString(), {
            timeout: 12000,
            headers: { ...kiryuuHeaders(searchPageUrl), "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest", "HX-Request": "true" },
          });
          if (typeof resp.data === "string" && /error code:\s*1027/i.test(resp.data)) {
            markKiryuuProxyRateLimited(base);
            throw new Error("worker-quota-1027");
          }
          data = resp.data;
          break;
        } catch (err) {
          if (err?.response?.status === 429) markKiryuuProxyRateLimited(base);
          lastSearchErr = err;
        }
      }
      if (data === null) throw lastSearchErr || new Error("Gagal mencari di Kiryuu");
      const $ = cheerio.load(String(data));
      const results = [];
      const seenLinks = new Set();
      $("#searchResults a[href*='/manga/']").each((_, element) => {
        const item = $(element);
        const link = kiryuuUrl(item.attr("href") || "");
        const title = item.find("h3").first().text().trim() || item.find("img").first().attr("alt")?.trim() || "";
        const image = kiryuuUrl(item.find("img").first().attr("src") || "");
        const update = item.find("p").first().text().replace(/\s+/g, " ").trim();
        if (title && link && !seenLinks.has(link)) { seenLinks.add(link); results.push({ title, image, detail_link: link, update }); }
      });
      return { success: true, total: results.length, query, data: results };
    });
    setCache(cacheKey, responseData, 300);
    return res.json(responseData);
  } catch (err) {
    console.error("Kiryuu search error:", err.message);
    return res.status(502).json({ success: false, total: 0, query, data: [], message: "Sumber Kiryuu tidak dapat diakses saat ini" });
  }
});

app.get(
  ["/doujindesu/terbaru", "/doujindesu/pustaka", "/doujindesu/manhwa/terbaru"],
  async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);

    // Determine target type dynamically
    let type = "doujinshi,manga,manhwa";
    if (req.path.includes("manhwa")) {
      type = "manhwa";
    }

    const cacheKey = `doujindesu:${type}:p:${page}`;
    const cached = getCache(cacheKey);
    if (cached) {
      vlog(`⚡ [Cache Hit] ${cacheKey}`);
      return res.json(cached);
    }

    try {
      const result = await coalescedScrape(cacheKey, () => scrapeDoujindesuTerbaru({ page, type }));
      if (!result.success) {
        return res.status(500).json(result);
      }

      const mappedResult = rewriteDoujindesuImages(result, req);
      setCache(cacheKey, mappedResult, 60); // 1 menit
      res.json(mappedResult);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

app.get("/doujindesu/filters", async (_req, res) => {
  const cacheKey = "doujindesu:filters";
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  try {
    const data = await coalescedScrape(cacheKey, scrapeDoujindesuFilters);
    const result = { success: true, data };
    setCache(cacheKey, result, 3600); // 1 jam (dulu 24 jam)
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/doujindesu/pustaka-filter", async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const type = String(req.query.tipe || "doujinshi,manga,manhwa");
  const status = String(req.query.status || "");
  const genre = String(req.query.genre || "");
  const genre2 = String(req.query.genre2 || "");
  const cacheKey = `doujindesu:filter:type:${type}:status:${status}:g:${genre}:g2:${genre2}:p:${page}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  try {
    const result = await coalescedScrape(cacheKey, () => scrapeDoujindesuTerbaru({ page, type, status, genre, genre2 }));
    if (!result.success) return res.status(500).json(result);
    const mappedResult = rewriteDoujindesuImages(result, req);
    setCache(cacheKey, mappedResult, 300);
    return res.json(mappedResult);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get(
  ["/sekte/terbaru", "/sekte/pustaka", "/sektedoujin/terbaru", "/sektedoujin/pustaka"],
  async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const cacheKey = `sekte:terbaru:p:${page}`;
    const cached = getCache(cacheKey);
    if (cached) {
      vlog(`⚡ [Cache Hit] ${cacheKey}`);
      return res.json(cached);
    }

    try {
      const result = await coalescedScrape(cacheKey, () => scrapeSekteTerbaru({ page }));
      if (!result.success) {
        return res.status(500).json(result);
      }

      setCache(cacheKey, result, 60); // 1 menit
      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

app.get(["/sekte/filters", "/sektedoujin/filters"], async (_req, res) => {
  const cacheKey = "sekte:filters";
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  try {
    const data = await coalescedScrape(cacheKey, scrapeSekteFilters);
    const result = { success: true, data };
    setCache(cacheKey, result, 3600); // 1 jam (dulu 24 jam)
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get(["/sekte/pustaka-filter", "/sektedoujin/pustaka-filter"], async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const query = {
    page,
    orderby: String(req.query.orderby || "update"),
    tipe: String(req.query.tipe || ""),
    genre: String(req.query.genre || ""),
    genre2: String(req.query.genre2 || ""),
    status: String(req.query.status || ""),
  };
  const cacheKey = `sekte:filter:o:${query.orderby}:t:${query.tipe}:g:${query.genre}:g2:${query.genre2}:s:${query.status}:p:${page}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  try {
    const result = await coalescedScrape(cacheKey, () => scrapeSekteTerbaru(query));
    if (!result.success) return res.status(500).json(result);
    setCache(cacheKey, result, 300);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get(["/sekte/detail/:slug", "/sektedoujin/detail/:slug"], async (req, res) => {
  const { slug } = req.params;
  if (!slug) {
    return res.status(400).json({
      success: false,
      message: "Slug tidak diberikan!",
    });
  }

  const cacheKey = `sekte:detail:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, () => scrapeSekteDetail(slug));
    if (!result.success) {
      return res.status(500).json(result);
    }

    setCache(cacheKey, result, 900); // 15 menit
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get(["/sekte/search", "/sektedoujin/search"], async (req, res) => {
  const { q, page = 1 } = req.query;
  const currentPage = Math.max(1, parseInt(page, 10) || 1);

  if (!q) {
    return res.status(400).json({
      success: false,
      message: "Masukkan parameter ?q=",
    });
  }

  const cacheKey = `sekte:search:${q}:p:${currentPage}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, () => scrapeSekteSearch(q, currentPage));
    if (!result.success) {
      return res.status(500).json(result);
    }

    setCache(cacheKey, result, 60); // 1 menit
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get([/^\/sekte\/chapter\/(.+)/, /^\/sektedoujin\/chapter\/(.+)/], async (req, res) => {
  const slug = req.params[0];
  if (!slug) {
    return res.status(400).json({
      success: false,
      message: "Slug tidak diberikan!",
    });
  }

  const cacheKey = `sekte:chapter:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, () => scrapeSekteChapter(slug));
    if (!result.success) {
      // Chapter yang memang tidak ada di sumber (404 / "tidak ditemukan")
      // bukan kegagalan server: balas 404 supaya tidak tampil sebagai error
      // 500 dan tidak mengotori alert.
      const message = String(result.error || result.message || "");
      const missing = /404|tidak ditemukan|not found/i.test(message);
      return res.status(missing ? 404 : 500).json(result);
    }

    setCache(cacheKey, result, 1800); // 30 menit (dulu 2 jam)
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


const SEKTE_ALLOWED_IMAGE_EXACT_HOSTS = new Set([
  "sektedoujin.cc",
  "sektedoujin.com",
  "cdnasu.xyz",
  "wibulep.xyz",
  "cdnkomikindo.xyz",
  "cdnime.xyz",
  "cdnfgo.xyz",
  "cdn.komikindo.info",
  "uqni.net",
]);

function isAllowedSekteImageUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (SEKTE_ALLOWED_IMAGE_EXACT_HOSTS.has(host)) return true;
    return (
      host.endsWith(".sektedoujin.cc") ||
      host.endsWith(".sektedoujin.com") ||
      host.endsWith(".uqni.net") ||
      host.endsWith(".komikindo.info")
    );
  } catch {
    return false;
  }
}

app.get(["/sekte/image", "/sektedoujin/image"], async (req, res) => {
  const rawUrl = typeof req.query.url === "string" ? req.query.url.trim() : "";
  if (!isAllowedSekteImageUrl(rawUrl)) {
    return res.status(400).send("URL gambar Sekte tidak valid");
  }

  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
    Referer: "https://sektedoujin.cc/",
    Accept: "image/webp,image/jpeg,image/png,*/*;q=0.8",
  };

  const candidates = [rawUrl];
  for (const worker of [SEKTE_PROXY_URL, SEKTE_PROXY_ALT_URL]) {
    if (worker) {
      const sep = worker.includes("?") ? "" : "?url=";
      candidates.push(
        `${worker}${sep}${encodeURIComponent(rawUrl)}&referer=${encodeURIComponent("https://sektedoujin.cc/")}`,
      );
    }
  }

  let lastErr = null;
  for (const targetUrl of candidates) {
    try {
      const response = await axios.get(targetUrl, {
        responseType: "stream",
        timeout: 20000,
        maxRedirects: 5,
        headers,
      });

      const contentType = String(response.headers["content-type"] || "");
      if (response.status >= 200 && response.status < 300 && contentType.startsWith("image/")) {
        const outHeaders = {
          "Content-Type": contentType,
          "Cache-Control": "public, max-age=2592000, s-maxage=2592000",
        };
        if (response.headers["content-length"]) {
          outHeaders["Content-Length"] = response.headers["content-length"];
        }
        res.set(outHeaders);
        res.on("close", () => response.data.destroy?.());
        response.data.on("error", () => res.destroy?.());
        response.data.pipe(res);
        return;
      }

      response.data.destroy?.();
      lastErr = new Error(`Unexpected response ${response.status} (${contentType || "unknown"})`);
    } catch (err) {
      lastErr = err;
    }
  }

  const status = lastErr?.response?.status;
  return res
    .status(status === 404 ? 404 : 502)
    .send("Gagal mengambil gambar Sekte: " + (lastErr?.message || "unknown error"));
});

const AVATAR_ALLOWED_HOSTS = new Set([
  "i.ibb.co",
  "ibb.co",
  "lh3.googleusercontent.com",
  "cdn.discordapp.com",
  "media.discordapp.net",
  "i.imgur.com",
  "images.unsplash.com",
]);

function isAllowedAvatarImageUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    return AVATAR_ALLOWED_HOSTS.has(host) || host.endsWith(".googleusercontent.com") || host.endsWith(".ibb.co");
  } catch {
    return false;
  }
}

app.get("/avatar/image", async (req, res) => {
  const rawUrl = typeof req.query.url === "string" ? req.query.url.trim() : "";
  if (!isAllowedAvatarImageUrl(rawUrl)) {
    return res.status(400).send("URL avatar tidak diizinkan");
  }
  try {
    const response = await axios.get(rawUrl, {
      responseType: "stream",
      timeout: 15000,
      maxRedirects: 5,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
        Accept: "image/webp,image/jpeg,image/png,image/gif,*/*;q=0.8",
      },
    });
    const contentType = String(response.headers["content-type"] || "");
    if (response.status >= 200 && response.status < 300 && contentType.startsWith("image/")) {
      const outHeaders = {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=604800, s-maxage=604800",
        "X-Content-Type-Options": "nosniff",
      };
      if (response.headers["content-length"]) {
        outHeaders["Content-Length"] = response.headers["content-length"];
      }
      res.set(outHeaders);
      res.on("close", () => response.data.destroy?.());
      response.data.on("error", () => res.destroy?.());
      response.data.pipe(res);
      return;
    }
    response.data.destroy?.();
    return res.status(502).send("Upstream bukan gambar");
  } catch (err) {
    const status = err?.response?.status;
    return res.status(status === 404 ? 404 : 502).send("Gagal mengambil gambar avatar");
  }
});

app.get("/doujindesu/detail/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) {
    return res.status(400).json({
      success: false,
      message: "Slug tidak diberikan!",
    });
  }

  const cacheKey = `doujindesu:detail:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, () => scrapeDoujindesuDetail(slug));
    if (!result.success) {
      return res.status(500).json(result);
    }

    const mappedResult = rewriteDoujindesuImages(result, req);
    setCache(cacheKey, mappedResult, 1800); // 30 menit
    res.json(mappedResult);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/doujindesu/search", async (req, res) => {
  const { q, page = 1 } = req.query;
  const currentPage = Math.max(1, parseInt(page, 10) || 1);

  if (!q) {
    return res.status(400).json({
      success: false,
      message: "Masukkan parameter ?q=",
    });
  }

  const cacheKey = `doujindesu:search:${q}:p:${currentPage}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, () => scrapeDoujindesuSearch(q, currentPage));
    if (!result.success) {
      return res.status(500).json(result);
    }

    const mappedResult = rewriteDoujindesuImages(result, req);
    setCache(cacheKey, mappedResult, 300); // 5 menit
    res.json(mappedResult);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get(/^\/doujindesu\/chapter\/(.+)/, async (req, res) => {
  const slug = req.params[0];
  if (!slug) {
    return res.status(400).json({
      success: false,
      message: "Slug tidak diberikan!",
    });
  }

  const cacheKey = `doujindesu:chapter:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, () => scrapeDoujindesuChapter(slug));
    if (!result.success) {
      return res.status(500).json(result);
    }

    const mappedResult = rewriteDoujindesuImages(result, req);
    setCache(cacheKey, mappedResult, 1800); // 30 menit (dulu 2 jam)
    res.json(mappedResult);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


async function mgkomikFetch(url) {
  return await cloudscraper.get(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
      "Referer": "https://web.mgkomik.cc/",
    },
    timeout: 20000,
  });
}


// ================= ROUTE =================
app.get(/^\/mangaku\/chapter\/(.+)/, async (req, res) => {
  const slug = req.params[0];
  const cacheKey = `mangaku:chapter:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, () => {
      const fullUrl = `https://mangaku.onl/${slug}/`;
      return scrapeMangakuChapter(fullUrl);
    });

    if (result && result.success) {
      setCache(cacheKey, result, 1800); // 30 menit (dulu 2 jam)
    }
    res.json(result);
  } catch (err) {
    res.json({
      success: false,
      message: err.message,
    });
  }
});

app.get("/mangaku/pustaka", async (req, res) => {
  const page = parseInt(req.query.page) || 1;

  const cacheKey = `mangaku:pustaka:p:${page}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const result = await scrapeMangakuPustaka({ page });
      if (!result.data.length) {
        return {
          success: true,
          page,
          total: 0,
          data: [],
          warning: "Data kosong / Site limit",
        };
      }
      return result;
    });

    setCache(cacheKey, responseData, 60); // 1 menit
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


app.get("/mangaku/detail/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) {
    return res.status(400).json({
      success: false,
      message: "Slug tidak diberikan!",
    });
  }

  const cacheKey = `mangaku:detail:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, () => {
      const fullUrl = `https://mangaku.onl/komik/${slug}/`;
      return scrapeMangakuDetail(fullUrl);
    });

    if (result && result.success) {
      setCache(cacheKey, result, 900); // 15 menit
    }
    res.json(result);
  } catch (err) {
    console.error("Route error:", err.message);
    res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server",
    });
  }
});

app.get("/mangaku/search", async (req, res) => {
  const { q, page = 1 } = req.query;
  const currentPage = Number(page);

  if (!q) {
    return res
      .status(400)
      .json({ success: false, message: "Masukkan parameter ?q=" });
  }

  const cacheKey = `mangaku:search:${q}:p:${currentPage}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const url =
        currentPage === 1
          ? `https://mangaku.onl/?s=${encodeURIComponent(q)}`
          : `https://mangaku.onl/page/${currentPage}/?s=${encodeURIComponent(q)}`;

      const { data } = await axios.get(url, {
        headers: {
          "User-Agent": "Mozilla/5.0",
        },
        timeout: 10000,
      });

      const $ = cheerio.load(data);
      const results = [];

      $(".listupd .bs").each((_, el) => {
        const anchor = $(el).find("a");
        const title = anchor.attr("title")?.trim() || "";
        const link = anchor.attr("href") || "";

        let image = $(el).find("img").attr("src") || "";
        if (image.startsWith("//")) image = "https:" + image;
        image = image.replace(/^https:\/\/i\d\.wp\.com\//, "https://");

        const chapter = $(el).find(".epxs").text().trim() || "";
        const currentSlug = link
          .replace("https://mangaku.onl/komik/", "")
          .replace(/\/$/, "");

        results.push({
          title,
          image,
          detail_link: link,
          update: chapter,
          slug: `mangaku-${currentSlug}`,
          source: "mangaku",
        });
      });

      return {
        success: true,
        total: results.length,
        query: q,
        page: currentPage,
        data: results,
      };
    });

    setCache(cacheKey, responseData, 60); // 1 menit
    res.json(responseData);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({
      success: false,
      message: "Gagal mengambil data pencarian",
    });
  }
});


app.get(/^\/meionovels\/chapter\/(.*)/, async (req, res) => {
  const slug = req.params[0];
  const cacheKey = `meionovels:chapter:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(cached);
  }

  try {
    const result = await coalescedScrape(cacheKey, async () => {
      const fullUrl = `${MEIO_BASE_URL}/${String(slug).replace(/^\/+|\/+$/g, "")}/`;
      const chapter = await scrapeMeioChapter(fullUrl);
      const series = slug.split("/")[0];
      return {
        ...chapter,
        series,
      };
    });

    if (result && result.success) {
      setCache(cacheKey, result, 1800); // 30 menit (dulu 2 jam)
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
});

// ================= ENDPOINT =================

app.get("/meionovels/pustaka", async (req, res) => {
  const page = Number(req.query.page) || 1;

  const cacheKey = `meionovels:pustaka:p:${page}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(rewriteMeioListPayload(cached, req));
  }

  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      const data = await scrapeMeionovelsList(page);
      return {
        success: true,
        page,
        total: data.length,
        data,
      };
    });

    setCache(cacheKey, responseData, 60); // 1 menit

    // Rewrite thumbnail per-request (URL proxy bergantung host pemanggil).
    // Data di cache tetap mentah supaya request internal (127.0.0.1) tidak
    // meracuni URL untuk pengunjung publik.
    res.json(rewriteMeioListPayload(responseData, req));
  } catch (err) {
    res.json({
      success: false,
      message: err.message,
    });
  }
});

// Ambil HANYA cover dari halaman detail novel (tanpa daftar chapter).
// Dipakai untuk mempercantik hasil search: endpoint AJAX pencarian sumbernya
// hanya mengirim judul + URL, jadi cover harus diambil terpisah. Dibuat
// ringan dan paralel; kegagalan satu novel tidak menggagalkan pencarian.
async function fetchMeionovelsCover(novelUrl) {
  try {
    const data = await meioFetch(novelUrl, { timeout: 12000, totalTimeout: 15000 });
    const $ = cheerio.load(data);
    const raw =
      $(".summary_image img").attr("src") ||
      $(".summary_image img").attr("data-src") ||
      $(".summary_image img").attr("data-lazy-src") ||
      "";
    if (!raw) return "";
    // URL kadang protokol-relative (//domain/...) atau relatif
    if (raw.startsWith("//")) return `https:${raw}`;
    if (raw.startsWith("/")) return `${MEIO_BASE_URL}${raw}`;
    return raw;
  } catch {
    return "";
  }
}

// ── Search novel (MeioNovels) ──
// Sumbernya memakai theme Madara (WordPress). Pencarian lewat halaman (?s=)
// SELALU kosong dari sisi server karena daftar hasilnya dimuat via AJAX,
// jadi jangan dipakai. Endpoint aslinya yang dipakai browser mereka:
//   POST /wp-admin/admin-ajax.php
//        action=wp-manga-search-manga&title=<q>
// Balasannya JSON bersih { success, data:[{ title, url, type }] } — tanpa
// HTML, jadi tidak perlu parsing dan tidak ada risiko selector berubah.
app.get("/meionovels/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) {
    return res
      .status(400)
      .json({ success: false, message: "Masukkan parameter ?q=" });
  }

  const cacheKey = `meionovels:search:${q.toLowerCase()}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(rewriteMeioListPayload(cached, req));
  }

  try {
    const responseData = await coalescedScrape(cacheKey, async () => {
      // Endpoint WordPress lama (admin-ajax.php) sudah 404 sejak situs pindah
      // ke app baru. Cari lewat halaman /search yang masih hidup, dan parsing
      // HTML-nya sekaligus memberi cover — tidak perlu fetch detail per novel.
      const html = await meioFetch(`${MEIO_BASE_URL}/search.php?q=${encodeURIComponent(q)}`);
        const $ = cheerio.load(html);
        const results = parseMgnCards($);
        return { success: true, total: results.length, data: results };
    });

    setCache(cacheKey, responseData, 600); // 10 menit
    // Rewrite cover ke proxy /meionovels/image di SETIAP response (termasuk
    // cache-hit) — host aslinya dibelakang Cloudflare, akses langsung bisa 403.
    res.json(rewriteMeioListPayload(responseData, req));
  } catch (err) {
    console.error("Meionovels search error:", err.message);
    res.status(502).json({ success: false, message: "Gagal mencari novel" });
  }
});

app.get("/meionovels/detail/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) {
    return res.status(400).json({
      success: false,
      message: "Slug tidak diberikan!",
    });
  }

  const cacheKey = `meionovels:detail:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) {
    vlog(`⚡ [Cache Hit] ${cacheKey}`);
    return res.json(rewriteMeioDetailPayload(cached, req));
  }

  try {
    const result = await coalescedScrape(cacheKey, async () => {
      const fullUrl = `${MEIO_BASE_URL}/${slug}/`;
      return scrapeMeionovelsDetail(fullUrl);
    });

    if (result && result.success) {
      setCache(cacheKey, result, 900); // 15 menit
    }

    // Rewrite thumbnail per-request (di luar cache) supaya request internal
    // tidak meracuni URL gambar untuk pengunjung publik.
    res.json(rewriteMeioDetailPayload(result, req));
  } catch (err) {
    console.error("Route error:", err.message);
    res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server",
    });
  }
});

// Proxy thumbnail meionovels.com (host ini kena Cloudflare; akses langsung 403).
// Ambil via worker proxy (sama seperti meioFetch), lalu stream ke klien.
app.get("/meionovels/image", async (req, res) => {
  try {
    const imageUrl = req.query.url || "";
    if (!imageUrl) return res.status(400).send("Missing url");

    let host = "";
    try {
      host = new URL(imageUrl).hostname;
    } catch (e) {
      host = "";
    }
    if (host !== "meionovels.com" && !host.endsWith(".meionovels.com") && host !== "web.mgnovel.id") {
      return res.status(403).send("Image host not allowed");
    }

    const cached = getImageCache(imageUrl);
    if (cached) {
      res.set("Content-Type", cached.contentType);
      res.set("Cache-Control", "public, max-age=604800, s-maxage=604800");
      return res.send(cached.buffer);
    }

    const headers = {
      "User-Agent": MEIO_HEADERS["User-Agent"],
      Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      Referer: `${MEIO_BASE_URL}/`,
    };

    const errors = [];
    let imageBuffer;
    let contentType = "image/jpeg";

    const fetchImage = async (targetUrl, label) => {
      const response = await axios.get(targetUrl, {
        responseType: "arraybuffer",
        timeout: 15000,
        headers,
        httpsAgent: agentForImageUrl(targetUrl),
      });
      const ct = String(response.headers["content-type"] || "");
      if (Buffer.isBuffer(response.data) && response.data.length >= 200 && ct.startsWith("image/")) {
        imageBuffer = response.data;
        contentType = ct;
        return true;
      }
      errors.push(`${label}:bukan-gambar-valid`);
      return false;
    };

    // Strategi 1: worker proxy (tembus Cloudflare)
    const proxiedUrl = meioProxyUrl(imageUrl);
    if (proxiedUrl) {
      try {
        if (await fetchImage(proxiedUrl, "proxy")) {
          vlog(`[Meionovels Image] ✅ proxy berhasil untuk ${imageUrl}`);
        }
      } catch (err) {
        errors.push(`proxy:${shortErr(err)}`);
      }
    }

    // Strategi 2: direct (jaga-jaga kalau Cloudflare dimatikan)
    if (!imageBuffer) {
      try {
        if (await fetchImage(imageUrl, "direct")) {
          vlog(`[Meionovels Image] ✅ direct berhasil untuk ${imageUrl}`);
        }
      } catch (err) {
        errors.push(`direct:${shortErr(err)}`);
      }
    }

    if (!imageBuffer) {
      console.error(`[Meionovels Image] gagal: ${errors.join(" -> ")}`);
      return res.status(502).send("Gagal mengambil gambar Meionovels");
    }

    setImageCache(imageUrl, imageBuffer, contentType);
    res.set("Content-Type", contentType);
    res.set("Cache-Control", "public, max-age=604800, s-maxage=604800");
    res.send(imageBuffer);
  } catch (err) {
    console.error("Meionovels image proxy error:", err.message);
    res.status(502).send("Gagal mengambil gambar Meionovels");
  }
});

require("./luvyaa")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./komikstation")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./rosyscans")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./komikindo")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./vt")(app, { getCache, setCache, coalescedScrape });
require("./ikiru")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./asura")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./doujiva")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./omega")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./siren")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./evascan")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./thunder")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./magus")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./josei")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./daily")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./qimanga")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./demon")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./vortex")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./mgeko")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
// [DIMATIKAN 2026-09-21] kagane.to sudah tidak dipakai & memicu crash loop
// (Cloudflare challenge → scrape gagal → 87x restart + log spam).
// Backup: index.js.bak-kagane-off-20260921-083951
// require("./kagane")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./lua")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./mgread")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
require("./mist")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });
// MangaDex memakai API resmi (bukan scraping), dipakai downloader RAW Scanlator.
require("./mangadex")(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache });

app.listen(PORT, () =>
  console.log(`🚀 Server jalan di http://localhost:${PORT}`),
);
