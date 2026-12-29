const axios = require("axios");

// Source Dracin: pinedrama (diambil dari agregator dramadev.my.id, platform "pinedrama").
// Kontrak respons dibuat SAMA dengan ./dracin.js:
//   GET /dracin/pinedrama/terbaru?page=&q=&subOnly=
//   GET /dracin/pinedrama/search?q=&page=
//   GET /dracin/pinedrama/detail/:id
//   GET /dracin/pinedrama/video?id=&ep=&n=   -> proxy MP4 (Range)
//
// API dramadev (JSON, relatif ke https://dramadev.my.id):
//   /more/pinedrama/catalog?page=N   -> { items:[{id,title,cover,ep,feedEp}], hasMore }
//   /search/pinedrama?q=             -> { items:[...] }
//   /meta/pinedrama?id=              -> { title, cover }
//   /episodes/pinedrama?id=          -> { episodes:[{ep,n,title}] }
//   /stream/pinedrama?id=&ep=&n=     -> { video_url:"/v/...", qualities:[...] }

const BASE = "https://dramadev.my.id";
const SOURCE_NAME = "pinedrama";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const http = axios.create({
  timeout: 20000,
  headers: {
    "User-Agent": UA,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
    Referer: `${BASE}/`,
    Origin: BASE,
  },
});

function publicBase() {
  return String(process.env.DRACIN_PUBLIC_BASE || "https://apiv2.ryukomik.com").replace(/\/+$/, "");
}

function absUrl(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  if (s.startsWith("http://") || s.startsWith("https://")) return s;
  if (s.startsWith("//")) return `https:${s}`;
  return `${BASE}${s.startsWith("/") ? "" : "/"}${s}`;
}

function posterUrl(cover, id) {
  const cleanId = String(id || "").replace(/\D/g, "");
  const raw = String(cover || "").trim();
  if (cleanId && (!raw || raw.startsWith("/poster/") || raw.includes("dramadev.my.id/poster/"))) {
    return `${publicBase()}/dracin/pinedrama/poster/${encodeURIComponent(cleanId)}`;
  }
  return absUrl(raw);
}

function normalizeItem(it) {
  const id = String(it?.id || "").trim();
  const title = String(it?.title || "").trim();
  if (!id || !title) return null;
  const episodeCount = Number(it.ep ?? it.feedEp) || null;
  return {
    id,
    slug: id,
    title,
    thumbnail: posterUrl(it.cover, id),
    episode: episodeCount,
    latestEpisode: episodeCount,
    rating: null,
    subDub: "Sub Indo",
    subtitleLabel: "Subtitle Indonesia",
    hasSubIndo: true,
    synopsis: "",
    region: "China",
    previewVideo: null,
    status: "Ongoing",
  };
}

module.exports = function registerDracinPineRoutes(app, { getCache, setCache }) {
  // ── LIST ─────────────────────────────────────────────────────────────────
  app.get(["/dracin/pinedrama/terbaru", "/dracin/pinedrama/list"], async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const q = String(req.query.q || "").trim();
    const subOnly = req.query.subOnly === "1" || req.query.subOnly === "true";
    const cacheKey = `dracinPine:list:${page}:${q.toLowerCase()}:${subOnly ? 1 : 0}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const url = q
        ? `${BASE}/search/${SOURCE_NAME}?q=${encodeURIComponent(q)}`
        : `${BASE}/more/${SOURCE_NAME}/catalog?page=${page}`;
      const { data } = await http.get(url, { params: q ? { page } : undefined });
      const raw = Array.isArray(data?.items) ? data.items : [];
      let items = raw.map(normalizeItem).filter(Boolean);
      if (subOnly) items = items.filter((i) => i.hasSubIndo);

      const hasMore = Boolean(data?.hasMore);
      const totalPages = hasMore ? page + 1 : page;

      const payload = {
        success: true,
        source: "pinedrama",
        page,
        totalPages,
        total: 0,
        genres: [],
        subOnly,
        data: items,
      };
      setCache(cacheKey, payload, 300);
      return res.json(payload);
    } catch (err) {
      console.error("[Dracin Pine List] Error:", err.message);
      return res.status(502).json({
        success: false,
        message: "Gagal memuat katalog Dracin saat ini.",
        data: [],
      });
    }
  });

  // ── SEARCH ───────────────────────────────────────────────────────────────
  app.get("/dracin/pinedrama/search", async (req, res) => {
    const q = String(req.query.q || "").trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    if (!q) return res.status(400).json({ success: false, message: "Parameter ?q= diperlukan", data: [] });

    const cacheKey = `dracinPine:search:${q.toLowerCase()}:${page}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const { data } = await http.get(
        `${BASE}/search/${SOURCE_NAME}?q=${encodeURIComponent(q)}&page=${page}`,
      );
      const raw = Array.isArray(data?.items) ? data.items : [];
      const items = raw.map(normalizeItem).filter(Boolean);
      const payload = {
        success: true,
        source: "pinedrama",
        query: q,
        page,
        totalPages: 1,
        total: items.length,
        data: items,
      };
      setCache(cacheKey, payload, 300);
      return res.json(payload);
    } catch (err) {
      console.error("[Dracin Pine Search] Error:", err.message);
      return res.status(502).json({
        success: false,
        message: "Gagal mencari Dracin saat ini.",
        data: [],
      });
    }
  });

  // ── DETAIL ───────────────────────────────────────────────────────────────
  app.get("/dracin/pinedrama/detail/:id", async (req, res) => {
    const id = String(req.params.id || "").replace(/\D/g, "");
    if (!id) return res.status(400).json({ success: false, message: "ID drama tidak valid" });

    const cacheKey = `dracinPine:detail:${id}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const [metaResp, epResp] = await Promise.all([
        http.get(`${BASE}/meta/${SOURCE_NAME}?id=${encodeURIComponent(id)}`).catch(() => null),
        http.get(`${BASE}/episodes/${SOURCE_NAME}?id=${encodeURIComponent(id)}`),
      ]);
      const meta = metaResp?.data || {};
      const rawEps = Array.isArray(epResp?.data?.episodes) ? epResp.data.episodes : [];
      const base = publicBase();

      const episodes = rawEps
        .map((e, idx) => {
          const n = Number(e.n ?? idx + 1) || idx + 1;
          const epCode = String(e.ep ?? n);
          return {
            n,
            title: String(e.title || `Episode ${n}`).trim(),
            synopsis: "",
            thumbnail: posterUrl(meta.cover, id),
            video: `${base}/dracin/pinedrama/video?id=${encodeURIComponent(id)}&ep=${encodeURIComponent(epCode)}&n=${n}`,
            subtitles: [],
          };
        })
        .sort((a, b) => a.n - b.n);

      const payload = {
        success: true,
        source: "pinedrama",
        data: {
          id,
          slug: id,
          title: String(meta.title || `Drama #${id}`).trim(),
          synopsis: String(meta.synopsis || meta.desc || "").trim(),
          thumbnail: posterUrl(meta.cover, id),
          status: "Ongoing",
          totalEpisodes: episodes.length,
          availableEpisodes: episodes.length,
          tags: [],
          updatedAt: null,
          hasSubIndo: true,
          episodes,
        },
      };
      setCache(cacheKey, payload, 900);
      return res.json(payload);
    } catch (err) {
      console.error(`[Dracin Pine Detail ${id}] Error:`, err.message);
      return res.status(502).json({
        success: false,
        message: "Gagal memuat detail Dracin saat ini.",
      });
    }
  });


  // ── POSTER PROXY (bypass CORP: same-origin dari dramadev.my.id, edge-cache 7 hari) ──
  app.get("/dracin/pinedrama/poster/:id", async (req, res) => {
    const id = String(req.params.id || "").replace(/\D/g, "");
    if (!id) return res.status(400).send("ID tidak valid");

    try {
      const upstream = await axios.get(`${BASE}/poster/${SOURCE_NAME}/${encodeURIComponent(id)}`, {
        headers: { "User-Agent": UA, Referer: `${BASE}/`, Accept: "image/avif,image/webp,image/*,*/*" },
        responseType: "arraybuffer",
        timeout: 15000,
        validateStatus: () => true,
      });
      if (upstream.status !== 200 || !upstream.data || upstream.data.length < 100) {
        return res.status(404).send("Poster tidak ditemukan");
      }
      res.status(200);
      res.set("Content-Type", String(upstream.headers["content-type"] || "image/webp"));
      res.set("Cross-Origin-Resource-Policy", "cross-origin");
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "public, max-age=604800, immutable");
      return res.send(Buffer.from(upstream.data));
    } catch (err) {
      console.error("[Dracin Pine Poster] Error:", id, err.message);
      return res.status(502).send("Gagal mengambil poster");
    }
  });

  // ── VIDEO PROXY ──────────────────────────────────────────────────────────
  app.get("/dracin/pinedrama/video", async (req, res) => {
    const id = String(req.query.id || req.query.slug || "").replace(/\D/g, "");
    const ep = String(req.query.ep || req.query.n || "1").replace(/[^\w-]/g, "") || "1";
    const n = Math.max(1, parseInt(req.query.n, 10) || 1);
    if (!id) return res.status(400).send("Parameter id diperlukan");

    try {
      const cacheKey = `dracinPine:stream:${id}:${ep}:${n}`;
      let play = getCache(cacheKey);
      if (!play) {
        const { data } = await http.get(
          `${BASE}/stream/${SOURCE_NAME}?id=${encodeURIComponent(id)}&ep=${encodeURIComponent(ep)}&n=${n}`,
        );
        if (!data || !data.video_url) throw new Error("video_url kosong");
        play = absUrl(data.video_url);
        // token exp ~10 menit -> cache pendek
        setCache(cacheKey, play, 60);
      }

      const headers = { "User-Agent": UA, Referer: `${BASE}/`, Accept: "*/*" };
      if (req.headers.range) headers.Range = req.headers.range;

      const upstream = await axios.get(play, {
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
      res.set("Cache-Control", "public, max-age=300");
      if (!upstream.data || typeof upstream.data.pipe !== "function") return res.status(502).end();
      upstream.data.pipe(res);
      upstream.data.on("error", () => res.destroy());
    } catch (err) {
      console.error(`[Dracin Pine Video] Error:`, id, ep, err.message);
      if (!res.headersSent) return res.status(502).send("Gagal mengambil stream");
      res.destroy();
    }
  });
};
