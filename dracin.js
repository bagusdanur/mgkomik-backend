const axios = require("axios");
const cheerio = require("cheerio");

const BASE_URL = "https://huangguodrama.ai";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const http = axios.create({
  timeout: 15000,
  headers: {
    "User-Agent": UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
  },
});

function resolveUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("http://") || s.startsWith("https://")) return s;
  if (s.startsWith("//")) return `https:${s}`;
  if (s.startsWith("/")) return `${BASE_URL}${s}`;
  return `${BASE_URL}/${s}`;
}

function decodeNextImageSrc(src) {
  const s = String(src || "").trim();
  if (!s) return "";
  if (s.includes("/_next/image")) {
    try {
      const u = new URL(s.startsWith("http") ? s : `${BASE_URL}${s}`);
      const inner = u.searchParams.get("url");
      if (inner) return resolveUrl(inner);
    } catch {
      /* fallback */
    }
  }
  return resolveUrl(s);
}

function extractRscText(html) {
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

function extractBalancedObject(text, startIdx) {
  if (startIdx < 0 || text[startIdx] !== "{") return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(startIdx, i + 1);
    }
  }
  return null;
}

function parseLibraryHtml(html) {
  const $ = cheerio.load(html);
  const rsc = extractRscText(html);

  let total = 0;
  let totalPages = 1;
  let genres = [];

  const metaMatch = rsc.match(/"total":(\d+),"pages":(\d+),"genres":(\[[^\]]*\])/);
  if (metaMatch) {
    total = Number(metaMatch[1]) || 0;
    totalPages = Math.max(1, Number(metaMatch[2]) || 1);
    try {
      const parsed = JSON.parse(metaMatch[3]);
      if (Array.isArray(parsed)) genres = parsed.filter((g) => typeof g === "string" && g.trim());
    } catch {
      /* ignore */
    }
  }

  const seen = new Set();
  const items = [];

  $(".hg-poster").each((_, el) => {
    const card = $(el);
    const linkEl = card.find('a[href*="/id/video/"], a[href*="/id/detail/"]').first();
    const href = linkEl.attr("href") || "";
    const idMatch = href.match(/\/id\/(?:video|detail)\/(\d+)/);
    if (!idMatch) return;
    const id = idMatch[1];
    if (seen.has(id)) return;
    seen.add(id);

    const imgEl = card.find("img").first();
    const title =
      (imgEl.attr("alt") || "").trim() ||
      (linkEl.attr("aria-label") || "").trim() ||
      card.find("h2, h3").first().text().trim();
    if (!title) return;

    let thumbnail = decodeNextImageSrc(imgEl.attr("src") || imgEl.attr("data-src") || "");
    if (!thumbnail || thumbnail.includes("sample-posters")) {
      thumbnail = `${BASE_URL}/covers/d/${id}.jpg`;
    }

    const previewVideo = resolveUrl(linkEl.attr("data-card-preview") || "");
    const rawTexts = [];
    card.find("*").each((__, node) => {
      if ($(node).children().length === 0) {
        const t = $(node).text().trim();
        if (t) rawTexts.push(t);
      }
    });
    const fullText = rawTexts.join(" | ");

    let rating = null;
    const ratingMatch = fullText.match(/(\d+(?:\.\d+)?)\s*\/\s*10/);
    if (ratingMatch) rating = ratingMatch[1];

    let episodeCount = null;
    const epMatch = fullText.match(/(\d+)\s*episode/i);
    if (epMatch) episodeCount = Number(epMatch[1]);

    const subText =
      rawTexts.find((t) => /subtitle|takarir|audio/i.test(t)) || "";
    const hasSubIndo = /subtitle\s+indonesia|takarir\s+indonesia|sub\s*indo/i.test(
      subText || fullText
    );

    const synopsis =
      rawTexts.find(
        (t) =>
          t.length > 45 &&
          t !== title &&
          !/episode tersedia|tonton sekarang|subtitle|takarir|audio/i.test(t)
      ) || "";

    const region =
      rawTexts.find((t) => /^(China|Barat|Korea|Jepang|Asia|Tiongkok)$/i.test(t)) || "";

    items.push({
      id,
      slug: id,
      title,
      thumbnail,
      episode: episodeCount,
      latestEpisode: episodeCount,
      rating,
      subDub: hasSubIndo ? "Sub Indo" : subText ? subText.slice(0, 28) : "Audio Mandarin",
      subtitleLabel: subText || (hasSubIndo ? "Subtitle Indonesia" : "Audio Mandarin"),
      hasSubIndo,
      synopsis,
      region,
      previewVideo: previewVideo || null,
      status: "Ongoing",
    });
  });

  return { total, totalPages, genres, items };
}

function parseDetailHtml(html, id, req, getRequestBaseUrl) {
  const rsc = extractRscText(html);
  const needle = `"id":"${id}"`;
  let searchPos = 0;
  let dramaObj = null;

  while (searchPos < rsc.length) {
    const idx = rsc.indexOf(needle, searchPos);
    if (idx === -1) break;
    // Walk backward to nearest '{'
    let braceIdx = idx;
    while (braceIdx > 0 && rsc[braceIdx] !== "{") braceIdx--;
    const candidate = extractBalancedObject(rsc, braceIdx);
    if (candidate && candidate.includes('"episodeList"')) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && String(parsed.id) === String(id) && Array.isArray(parsed.episodeList)) {
          dramaObj = parsed;
          break;
        }
      } catch {
        /* try next occurrence */
      }
    }
    searchPos = idx + needle.length;
  }

  if (!dramaObj) {
    throw new Error(`Data detail dracin #${id} tidak ditemukan`);
  }

  // Gunakan host publik kanonik agar cache tidak pernah tercemar http://127.0.0.1:3014
  const baseApi = String(process.env.DRACIN_PUBLIC_BASE || "https://apiv2.ryukomik.com").replace(/\/+$/, "");
  const rewriteSub = (src) => {
    const s = String(src || "").trim();
    if (!s) return "";
    if (s.startsWith("/subtitles/")) {
      return `${baseApi}/dracin/subtitle?path=${encodeURIComponent(s)}`;
    }
    return resolveUrl(s);
  };

  // Kumpulkan semua blok "subtitles":[...] dari RSC payload & petakan berdasarkan prefix hash episode
  const subsByPrefix = new Map();
  let templateSubs = [];
  const subRe = /"subtitles":(\[[^\]]*\])/g;
  let sm;
  while ((sm = subRe.exec(rsc)) !== null) {
    try {
      const arr = JSON.parse(sm[1]);
      if (!Array.isArray(arr) || !arr.length) continue;
      if (!templateSubs.length) templateSubs = arr;
      for (const s of arr) {
        const hm = String(s?.src || "").match(/\/subtitles\/\d+\/([a-f0-9]+)\//i);
        if (hm) {
          const prefix = hm[1].toLowerCase();
          if (!subsByPrefix.has(prefix)) subsByPrefix.set(prefix, []);
          const bucket = subsByPrefix.get(prefix);
          if (!bucket.some((x) => x.src === s.src)) bucket.push(s);
        }
      }
    } catch {
      /* abaikan */
    }
  }

  let anySubIndo = false;
  const episodes = (dramaObj.episodeList || [])
    .map((ep, idx) => {
      const epNum = Number(ep.n ?? idx + 1);
      const videoUrl = resolveUrl(ep.video || "");
      const hashMatch = videoUrl.match(/\/([a-f0-9]{16,})\.mp4/i);
      const epPrefix = hashMatch ? hashMatch[1].slice(0, 13).toLowerCase() : "";

      let rawSubs = Array.isArray(ep.subtitles) && ep.subtitles.length ? ep.subtitles : [];
      if (!rawSubs.length && epPrefix && subsByPrefix.has(epPrefix)) {
        rawSubs = subsByPrefix.get(epPrefix);
      } else if (!rawSubs.length && epPrefix && templateSubs.length) {
        rawSubs = templateSubs
          .filter((s) => s && s.src)
          .map((s) => ({
            ...s,
            src: String(s.src).replace(/(\/subtitles\/\d+\/)[a-f0-9]+(\/)/i, `$1${epPrefix}$2`),
          }));
      }

      const subtitles = rawSubs
        .filter((s) => s && s.src)
        .map((s) => {
          const lang = String(s.srclang || "").toLowerCase();
          const label = String(s.label || lang || "Sub");
          if (lang === "id" || /indonesia/i.test(label)) anySubIndo = true;
          return {
            src: rewriteSub(s.src),
            label,
            srclang: lang || "und",
          };
        });
      if (videoUrl.includes("/drama-renditions/")) anySubIndo = true;

      return {
        n: epNum,
        title: String(ep.title || `Episode ${epNum}`).trim(),
        synopsis: String(ep.desc || "").trim(),
        thumbnail: resolveUrl(ep.cover || dramaObj.cover || ""),
        video: videoUrl,
        subtitles,
      };
    })
    .filter((ep) => Boolean(ep.video))
    .sort((a, b) => a.n - b.n);

  const hasSubIndoPage =
    anySubIndo || /Subtitle Indonesia|Takarir Indonesia/i.test(html);

  return {
    id: String(dramaObj.id || id),
    slug: String(dramaObj.id || id),
    title: String(dramaObj.title || `Drama #${id}`).trim(),
    synopsis: String(dramaObj.desc || "").trim(),
    thumbnail: resolveUrl(dramaObj.cover || `/covers/d/${id}.jpg`),
    status: String(dramaObj.status || "ongoing").toLowerCase() === "completed" ? "Completed" : "Ongoing",
    totalEpisodes: Number(dramaObj.episodes || episodes.length) || episodes.length,
    availableEpisodes: episodes.length,
    tags: Array.isArray(dramaObj.tags) ? dramaObj.tags.map(String) : [],
    updatedAt: dramaObj.updatedAt || null,
    hasSubIndo: hasSubIndoPage,
    episodes,
  };
}

module.exports = function registerDracinRoutes(app, { getCache, setCache, getRequestBaseUrl }) {
  app.get(["/dracin/terbaru", "/dracin/list"], async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const genre = String(req.query.genre || "").trim();
    const q = String(req.query.q || "").trim();
    const subOnly = req.query.subOnly === "1" || req.query.subOnly === "true";

    const cacheKey = `dracin:lib:${page}:${genre.toLowerCase()}:${q.toLowerCase()}:${subOnly ? 1 : 0}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const params = new URLSearchParams();
      if (page > 1) params.set("page", String(page));
      if (genre) params.set("genre", genre);
      if (q) params.set("q", q);
      const url = `${BASE_URL}/id/library/${params.toString() ? `?${params.toString()}` : ""}`;

      const { data: html } = await http.get(url);
      const parsed = parseLibraryHtml(String(html));
      const items = subOnly ? parsed.items.filter((i) => i.hasSubIndo) : parsed.items;

      const payload = {
        success: true,
        source: "huangguodrama",
        page,
        totalPages: parsed.totalPages,
        total: parsed.total,
        genres: parsed.genres,
        subOnly,
        data: items,
      };
      setCache(cacheKey, payload, 300);
      return res.json(payload);
    } catch (err) {
      console.error("[Dracin Library] Error:", err.message);
      return res.status(502).json({
        success: false,
        message: "Gagal memuat katalog Dracin saat ini.",
        data: [],
      });
    }
  });

  app.get("/dracin/search", async (req, res) => {
    const q = String(req.query.q || "").trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    if (!q) return res.status(400).json({ success: false, message: "Parameter ?q= diperlukan", data: [] });

    const cacheKey = `dracin:search:${q.toLowerCase()}:${page}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const params = new URLSearchParams({ q });
      if (page > 1) params.set("page", String(page));
      const { data: html } = await http.get(`${BASE_URL}/id/library/?${params.toString()}`);
      const parsed = parseLibraryHtml(String(html));
      const payload = {
        success: true,
        source: "huangguodrama",
        query: q,
        page,
        totalPages: parsed.totalPages,
        total: parsed.total,
        data: parsed.items,
      };
      setCache(cacheKey, payload, 300);
      return res.json(payload);
    } catch (err) {
      console.error("[Dracin Search] Error:", err.message);
      return res.status(502).json({
        success: false,
        message: "Gagal mencari Dracin saat ini.",
        data: [],
      });
    }
  });

  app.get("/dracin/detail/:id", async (req, res) => {
    const id = String(req.params.id || "").replace(/\D/g, "");
    if (!id) return res.status(400).json({ success: false, message: "ID drama tidak valid" });

    const cacheKey = `dracin:detail:${id}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const { data: html } = await http.get(`${BASE_URL}/id/video/${id}/`);
      const detail = parseDetailHtml(String(html), id, req, getRequestBaseUrl);
      const payload = { success: true, source: "huangguodrama", data: detail };
      setCache(cacheKey, payload, 900);
      return res.json(payload);
    } catch (err) {
      console.error(`[Dracin Detail ${id}] Error:`, err.message);
      return res.status(502).json({
        success: false,
        message: "Gagal memuat detail Dracin saat ini.",
      });
    }
  });

  // Proxy WebVTT subtitle kecil (~2KB) dengan header CORS agar <track> HTML5 jalan lintas domain.
  app.get("/dracin/subtitle", async (req, res) => {
    const rawPath = String(req.query.path || "").trim();
    if (
      !rawPath.startsWith("/subtitles/") ||
      !rawPath.endsWith(".vtt") ||
      rawPath.includes("..") ||
      rawPath.includes("://")
    ) {
      return res.status(400).send("Invalid subtitle path");
    }

    const cacheKey = `dracin:vtt:${rawPath}`;
    const cached = getCache(cacheKey);
    if (cached) {
      res.set("Content-Type", "text/vtt; charset=utf-8");
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "public, max-age=86400");
      return res.send(cached);
    }

    try {
      const { data } = await http.get(`${BASE_URL}${rawPath}`, {
        responseType: "text",
        timeout: 10000,
      });
      const text = String(data || "");
      setCache(cacheKey, text, 3600);
      res.set("Content-Type", "text/vtt; charset=utf-8");
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "public, max-age=86400");
      return res.send(text);
    } catch (err) {
      console.error("[Dracin Subtitle] Error:", rawPath, err.message);
      return res.status(404).send("Subtitle tidak ditemukan");
    }
  });
};
