const axios = require("axios");

// Dua source baru Dracin (platform Huang Guo / "guo"):
//   guo  https://guo.watch        (dept "bai"  — katalog umum)
//   huang https://huang.guo.xxx   (dept "huang" — katalog 18+, perlu gate /api/age)
//
// Bentuk respons sengaja dibuat SAMA PERSIS dengan ./dracin.js (huangguodrama.ai)
// supaya frontend bisa memakai kontrak yang sama:
//   GET /dracin/:src/terbaru?page=&q=&subOnly=
//   GET /dracin/:src/search?q=&page=
//   GET /dracin/:src/detail/:id      (id = "10219" atau "guo-10219")
//   GET /dracin/:src/subtitle?slug=&ep=&lang=   -> WebVTT (CORS *)
//   GET /dracin/:src/video?slug=&ep=            -> proxy MP4 (referer internal, support Range)
// src = "guo" | "huang"

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const SOURCES = {
  guo: { base: "https://guo.watch", name: "guowatch", adult: false },
  huang: { base: "https://huang.guo.xxx", name: "huangguo", adult: true },
};

const http = axios.create({
  timeout: 20000,
  headers: {
    "User-Agent": UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
  },
});

const SUB_LABELS = {
  id: "Bahasa Indonesia",
  en: "English",
  "zh-tw": "繁體中文",
  zh: "中文",
  ja: "日本語",
  ko: "한국어",
  ms: "Bahasa Melayu",
  th: "ไทย",
  vi: "Tiếng Việt",
  es: "Español",
  pt: "Português",
  de: "Deutsch",
  fr: "Français",
  hi: "हिन्दी",
};

const DEFAULT_BASE = "https://apiv2.ryukomik.com";

function resolveSource(req) {
  const src = String(req.params.src || "").toLowerCase();
  return SOURCES[src] ? src : null;
}

function publicBase() {
  return String(process.env.DRACIN_PUBLIC_BASE || DEFAULT_BASE).replace(/\/+$/, "");
}

function rscText(html) {
  const chunks = [];
  const re = /self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      chunks.push(JSON.parse(`"${m[1]}"`));
    } catch {
      chunks.push(m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
    }
  }
  return chunks.join("\n");
}

// Ambil literal JSON (objek/array) mulai dari indeks karakter pembuka.
function extractBalanced(text, startIdx) {
  if (startIdx < 0) return null;
  const open = text[startIdx];
  if (open !== "{" && open !== "[") return null;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(startIdx, i + 1);
    }
  }
  return null;
}

function parseListHtml(html) {
  const rsc = rscText(html);
  let items = [];
  let total = 0;
  let page = 1;
  let totalPages = 1;

  const i = rsc.indexOf('"items":[');
  if (i >= 0) {
    const arrStart = rsc.indexOf("[", i);
    const arrText = extractBalanced(rsc, arrStart);
    if (arrText) {
      try {
        const parsed = JSON.parse(arrText);
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        /* ignore */
      }
    }
    const meta = rsc.slice(i).match(/"total":(\d+),"page":(\d+),"totalPages":(\d+)/);
    if (meta) {
      total = Number(meta[1]) || 0;
      page = Number(meta[2]) || 1;
      totalPages = Math.max(1, Number(meta[3]) || 1);
    }
  }

  return { items, total, page, totalPages };
}

function normalizeItem(it, sourceKey) {
  const slug = String(it.slug || (it.sourceId ? `guo-${it.sourceId}` : "")).trim();
  if (!slug) return null;
  const id = String(it.sourceId ?? slug.replace(/^guo-/, "")).replace(/\D/g, "") || slug;
  const title = String(it.title || "").trim();
  if (!title) return null;

  const subs = Array.isArray(it.subsLangs) ? it.subsLangs.map(String) : [];
  const hasSubIndo = subs.includes("id");
  const episodeCount = Number(it.episodeCount) || null;
  const rating = it.rating != null && it.rating !== "" ? String(it.rating) : null;

  return {
    id,
    slug,
    title,
    thumbnail: String(it.poster || "").trim(),
    episode: episodeCount,
    latestEpisode: episodeCount,
    rating,
    subDub: hasSubIndo ? "Sub Indo" : "Audio Mandarin",
    subtitleLabel: hasSubIndo ? "Subtitle Indonesia" : "Audio Mandarin",
    hasSubIndo,
    synopsis: String(it.synopsis || it.hook || "").trim(),
    region: "China",
    previewVideo: null,
    status: it.isComplete ? "Completed" : "Ongoing",
  };
}

function parseDetailHtml(html, id, sourceKey) {
  const rsc = rscText(html);
  let objText = null;
  let pos = 0;
  while (pos < rsc.length) {
    const idx = rsc.indexOf('"subsBase"', pos);
    if (idx === -1) break;
    let brace = idx;
    while (brace > 0 && rsc[brace] !== "{") brace--;
    const candidate = extractBalanced(rsc, brace);
    if (candidate) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && Array.isArray(parsed.episodes)) {
          objText = parsed;
          break;
        }
      } catch {
        /* coba kemunculan berikutnya */
      }
    }
    pos = idx + 10;
  }
  if (!objText) throw new Error(`Data detail dracin #${id} tidak ditemukan`);

  const d = objText;
  const cfg = SOURCES[sourceKey];
  const slug = String(d.slug || `guo-${id}`);
  const base = publicBase();
  const subsBase = String(d.subsBase || "");
  const poster = String(d.poster || "").trim();

  let anySubIndo = false;
  const episodes = (d.episodes || [])
    .map((ep) => {
      const n = Number(ep.n) || 0;
      if (!n) return null;
      const langs = Array.isArray(ep.subs) && ep.subs.length ? ep.subs.map(String) : [];
      if (langs.includes("id")) anySubIndo = true;
      const subtitles = langs.map((lang) => ({
        src: `${base}/dracin/${sourceKey}/subtitle?slug=${encodeURIComponent(slug)}&ep=${n}&lang=${encodeURIComponent(lang)}`,
        label: SUB_LABELS[lang] || lang.toUpperCase(),
        srclang: lang,
      }));
      return {
        n,
        title: String(ep.title || `Episode ${n}`).trim(),
        synopsis: String(ep.desc || "").trim(),
        thumbnail: poster,
        video: `${base}/dracin/${sourceKey}/video?slug=${encodeURIComponent(slug)}&ep=${n}`,
        subtitles,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.n - b.n);

  const subsLangs = Array.isArray(d.subsLangs) ? d.subsLangs.map(String) : [];
  const hasSubIndo = anySubIndo || subsLangs.includes("id");

  const tags = Array.isArray(d.tags) ? d.tags.map(String) : [];

  return {
    id: String(d.sourceId ?? id),
    slug,
    title: String(d.title || `Drama #${id}`).trim(),
    synopsis: String(d.synopsis || d.hook || "").trim(),
    thumbnail: poster || `${cfg.base}/covers/d/${id}.jpg`,
    status: d.isComplete ? "Completed" : "Ongoing",
    totalEpisodes: Number(d.episodeCount) || episodes.length,
    availableEpisodes: episodes.length,
    tags,
    updatedAt: d.released || null,
    hasSubIndo,
    episodes,
  };
}

// ── Cookie sesi + age-gate (guo.watch & huang.guo.xxx) ─────────────────────
// /api/play memakai sesi cookie (guo_vid) dan memberi kuota beberapa request
// per sesi. Setelah kuota habis server membalas 428 "human_check_required"
// (teka-teki matematika) — bukan berarti IP diblokir: sesi baru (POST /api/age)
// langsung boleh lagi. Jadi JANGAN simpan satu cookie selamanya; minta sesi
// segar untuk tiap fetch play URL dan ulangi sekali kalau tetap 428.
async function freshSessionCookie(srcKey) {
  const cfg = SOURCES[srcKey];
  try {
    const resp = await http.post(
      `${cfg.base}/api/age`,
      { over18: true, adult: true },
      {
        headers: {
          "Content-Type": "application/json",
          Referer: `${cfg.base}/`,
          Accept: "application/json",
        },
        validateStatus: () => true,
      },
    );
    const sc = resp.headers["set-cookie"] || [];
    return sc.map((c) => String(c).split(";")[0]).join("; ");
  } catch {
    return "";
  }
}

async function fetchPlayUrl(srcKey, slug, ep, getCache, setCache) {
  const cfg = SOURCES[srcKey];
  const cacheKey = `dracin2:play:${srcKey}:${slug}:${ep}`;
  const cached = getCache ? getCache(cacheKey) : null;
  if (cached) return cached;

  const url = `${cfg.base}/api/play?slug=${encodeURIComponent(slug)}&ep=${ep}&locale=id&mobile=0`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const cookie = await freshSessionCookie(srcKey);
    const headers = {
      Referer: `${cfg.base}/show/${slug}/${ep}`,
      Accept: "application/json",
    };
    if (cookie) headers.Cookie = cookie;

    const resp = await http.get(url, { headers, validateStatus: () => true });
    const data = resp.data || {};
    if (resp.status === 200 && data.url) {
      // token CDN ~30 menit; cache 5 menit aman
      if (setCache) setCache(cacheKey, data.url, 300);
      return data.url;
    }
    const code = data.code || data.error || `HTTP ${resp.status}`;
    const retryable =
      resp.status === 428 ||
      code === "human_check_required" ||
      resp.status === 403 ||
      code === "age_required";
    if (!retryable || attempt === 1) {
      throw new Error(`play API gagal: ${code}`);
    }
    // sesi berikutnya dibuat ulang di iterasi kedua
  }
  throw new Error("play API gagal");
}

function normalizeSlug(id) {
  const raw = String(id || "").trim();
  if (/^guo-\d+$/i.test(raw)) return raw.toLowerCase();
  const digits = raw.replace(/\D/g, "");
  return digits ? `guo-${digits}` : raw.toLowerCase();
}

module.exports = function registerDracinGuoRoutes(app, { getCache, setCache }) {
  // ── LIST ─────────────────────────────────────────────────────────────────
  app.get(["/dracin/:src/terbaru", "/dracin/:src/list"], async (req, res) => {
    const src = resolveSource(req);
    if (!src) return res.status(404).json({ success: false, message: "Source dracin tidak dikenal", data: [] });
    const cfg = SOURCES[src];
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const q = String(req.query.q || "").trim();
    const subOnly = req.query.subOnly === "1" || req.query.subOnly === "true";

    const cacheKey = `dracin2:list:${src}:${page}:${q.toLowerCase()}:${subOnly ? 1 : 0}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const url = q
        ? `${cfg.base}/search?q=${encodeURIComponent(q)}${page > 1 ? `&page=${page}` : ""}`
        : `${cfg.base}/dramas${page > 1 ? `?page=${page}` : ""}`;
      const { data: html } = await http.get(url, {
        headers: { Referer: `${cfg.base}/`, Accept: "text/html,application/xhtml+xml" },
      });
      const parsed = parseListHtml(String(html));
      let items = parsed.items.map((it) => normalizeItem(it, src)).filter(Boolean);
      if (subOnly) items = items.filter((i) => i.hasSubIndo);

      const payload = {
        success: true,
        source: cfg.name,
        page,
        totalPages: parsed.totalPages,
        total: parsed.total,
        genres: [],
        subOnly,
        data: items,
      };
      setCache(cacheKey, payload, 300);
      return res.json(payload);
    } catch (err) {
      console.error(`[Dracin2 ${src} List] Error:`, err.message);
      return res.status(502).json({
        success: false,
        message: "Gagal memuat katalog Dracin saat ini.",
        data: [],
      });
    }
  });

  // ── SEARCH ───────────────────────────────────────────────────────────────
  app.get("/dracin/:src/search", async (req, res) => {
    const src = resolveSource(req);
    if (!src) return res.status(404).json({ success: false, message: "Source dracin tidak dikenal", data: [] });
    const cfg = SOURCES[src];
    const q = String(req.query.q || "").trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    if (!q) return res.status(400).json({ success: false, message: "Parameter ?q= diperlukan", data: [] });

    const cacheKey = `dracin2:search:${src}:${q.toLowerCase()}:${page}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const { data: html } = await http.get(
        `${cfg.base}/search?q=${encodeURIComponent(q)}${page > 1 ? `&page=${page}` : ""}`,
        { headers: { Referer: `${cfg.base}/`, Accept: "text/html,application/xhtml+xml" } },
      );
      const parsed = parseListHtml(String(html));
      const items = parsed.items.map((it) => normalizeItem(it, src)).filter(Boolean);
      const payload = {
        success: true,
        source: cfg.name,
        query: q,
        page,
        totalPages: parsed.totalPages,
        total: parsed.total,
        data: items,
      };
      setCache(cacheKey, payload, 300);
      return res.json(payload);
    } catch (err) {
      console.error(`[Dracin2 ${src} Search] Error:`, err.message);
      return res.status(502).json({
        success: false,
        message: "Gagal mencari Dracin saat ini.",
        data: [],
      });
    }
  });

  // ── DETAIL ───────────────────────────────────────────────────────────────
  app.get("/dracin/:src/detail/:id", async (req, res) => {
    const src = resolveSource(req);
    if (!src) return res.status(404).json({ success: false, message: "Source dracin tidak dikenal" });
    const cfg = SOURCES[src];
    const slug = normalizeSlug(req.params.id);
    if (!slug) return res.status(400).json({ success: false, message: "ID drama tidak valid" });

    const cacheKey = `dracin2:detail:${src}:${slug}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const { data: html } = await http.get(`${cfg.base}/show/${slug}`, {
        headers: { Referer: `${cfg.base}/`, Accept: "text/html,application/xhtml+xml" },
      });
      const detail = parseDetailHtml(String(html), slug.replace(/^guo-/, ""), src);
      const payload = { success: true, source: cfg.name, data: detail };
      setCache(cacheKey, payload, 900);
      return res.json(payload);
    } catch (err) {
      console.error(`[Dracin2 ${src} Detail ${slug}] Error:`, err.message);
      return res.status(502).json({
        success: false,
        message: "Gagal memuat detail Dracin saat ini.",
      });
    }
  });

  // ── SUBTITLE (WebVTT via /api/v2/subs) ───────────────────────────────────
  app.get("/dracin/:src/subtitle", async (req, res) => {
    const src = resolveSource(req);
    if (!src) return res.status(404).send("Source tidak dikenal");
    const cfg = SOURCES[src];
    const slug = normalizeSlug(req.query.slug || req.query.id || "");
    const ep = Math.max(1, parseInt(req.query.ep, 10) || 1);
    const lang = String(req.query.lang || "id").toLowerCase().replace(/[^a-z-]/g, "");
    if (!slug || !lang) return res.status(400).send("Parameter slug & lang diperlukan");

    const cacheKey = `dracin2:vtt:${src}:${slug}:${ep}:${lang}`;
    const cached = getCache(cacheKey);
    if (cached) {
      res.set("Content-Type", "text/vtt; charset=utf-8");
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "public, max-age=86400");
      return res.send(cached);
    }

    try {
      const { data } = await http.get(
        `${cfg.base}/api/v2/subs?slug=${encodeURIComponent(slug)}&ep=${ep}&lang=${encodeURIComponent(lang)}`,
        {
          headers: {
            Referer: `${cfg.base}/show/${slug}/${ep}`,
            Accept: "text/vtt, */*",
          },
          responseType: "text",
          timeout: 12000,
        },
      );
      const text = String(data || "");
      if (!/^\s*WEBVTT/i.test(text)) throw new Error("bukan WebVTT");
      setCache(cacheKey, text, 3600);
      res.set("Content-Type", "text/vtt; charset=utf-8");
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "public, max-age=86400");
      return res.send(text);
    } catch (err) {
      console.error(`[Dracin2 ${src} Subtitle] Error:`, slug, ep, lang, err.message);
      return res.status(404).send("Subtitle tidak ditemukan");
    }
  });

  // ── VIDEO PROXY (referer internal + Range) ───────────────────────────────
  app.get("/dracin/:src/video", async (req, res) => {
    const src = resolveSource(req);
    if (!src) return res.status(404).send("Source tidak dikenal");
    const cfg = SOURCES[src];
    const slug = normalizeSlug(req.query.slug || req.query.id || "");
    const ep = Math.max(1, parseInt(req.query.ep, 10) || 1);
    if (!slug) return res.status(400).send("Parameter slug diperlukan");

    try {
      const videoUrl = await fetchPlayUrl(src, slug, ep, getCache, setCache);
      const headers = {
        "User-Agent": UA,
        Referer: `${cfg.base}/`,
        Accept: "*/*",
        Origin: cfg.base,
      };
      if (req.headers.range) headers.Range = req.headers.range;

      const upstream = await axios.get(videoUrl, {
        headers,
        responseType: "stream",
        timeout: 25000,
        maxRedirects: 5,
        validateStatus: () => true,
      });

      res.status(upstream.status === 206 ? 206 : upstream.status === 200 ? 200 : upstream.status);
      res.set("Content-Type", String(upstream.headers["content-type"] || "video/mp4"));
      if (upstream.headers["content-range"]) res.set("Content-Range", String(upstream.headers["content-range"]));
      if (upstream.headers["content-length"]) res.set("Content-Length", String(upstream.headers["content-length"]));
      res.set("Accept-Ranges", "bytes");
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "public, max-age=600");
      if (!upstream.data || typeof upstream.data.pipe !== "function") {
        return res.status(502).end();
      }
      upstream.data.pipe(res);
      upstream.data.on("error", () => res.destroy());
    } catch (err) {
      console.error(`[Dracin2 ${src} Video] Error:`, slug, ep, err.message);
      if (!res.headersSent) return res.status(502).send("Gagal mengambil stream");
      res.destroy();
    }
  });
};
