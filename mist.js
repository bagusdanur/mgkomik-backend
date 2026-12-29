"use strict";

const axios = require("axios");
const cheerio = require("cheerio");

const BASE = "https://mistscans.com";
const IMAGE_HOSTS = new Set(["cdn.meowing.org", "mistscans.com", "www.mistscans.com", "wsrv.nl"]);
const PAGE_SIZE = 24;
let catalogCache = { expires: 0, data: null, pending: null };

function clean(value, fallback = "") {
  return String(value ?? "").replace(/\s+/g, " ").trim() || fallback;
}

function headers(referer = `${BASE}/`) {
  return {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,id;q=0.8",
    Referer: referer,
    "User-Agent": process.env.MIST_USER_AGENT || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
  };
}

async function mistFetch(path, options = {}) {
  const url = path.startsWith("http") ? path : `${BASE}${path.startsWith("/") ? "" : "/"}${path}`;
  const response = await axios.get(url, {
    headers: headers(options.referer),
    timeout: options.timeout || 25000,
    responseType: options.responseType || "text",
    validateStatus: (status) => status >= 200 && status < 500,
  });
  if (response.status < 200 || response.status >= 300) {
    const error = new Error(`Mist upstream HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.data;
}

function pathSlug(value = "", prefix = "") {
  try {
    let pathname = new URL(value, BASE).pathname.replace(/^\/+|\/+$/g, "");
    if (prefix && pathname.startsWith(`${prefix}/`)) pathname = pathname.slice(prefix.length + 1);
    return pathname;
  } catch (_) {
    return clean(value).split(/[?#]/)[0].replace(/^\/+|\/+$/g, "").replace(new RegExp(`^${prefix}/`), "");
  }
}

function normalizeImage(value = "") {
  let src = clean(value).replace(/&amp;/g, "&");
  if (!src || /^data:|^blob:/i.test(src)) return "";
  const proxyMatch = src.match(/[?&]url=([^&]+)/i);
  if (proxyMatch && /wsrv\.nl|images\.weserv/i.test(src)) {
    src = decodeURIComponent(proxyMatch[1]);
    if (!/^https?:\/\//i.test(src) && !src.startsWith("//")) src = `https://${src.replace(/^\/+/, "")}`;
  }
  if (src.startsWith("//")) return `https:${src}`;
  if (/^https?:\/\//i.test(src)) return src.replace(/^http:/i, "https:");
  return `${BASE}/${src.replace(/^\/+/, "")}`;
}

const PUBLIC_API_BASE = (process.env.PUBLIC_API_BASE_URL || "https://api.ryukomik.com").replace(/\/+$/, "");

function baseUrl() {
  return PUBLIC_API_BASE;
}

function proxyImage(value, req) {
  const url = normalizeImage(value);
  return url ? `${baseUrl(req)}/mist/image?url=${encodeURIComponent(url)}` : "";
}

function rewriteImages(payload, req) {
  if (Array.isArray(payload)) return payload.map((value) => rewriteImages(value, req));
  if (!payload || typeof payload !== "object") return payload;
  const output = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "images" && Array.isArray(value)) output[key] = value.map((image) => proxyImage(image, req)).filter(Boolean);
    else if (["image", "thumbnail", "cover", "chapter_thumbnail"].includes(key) && typeof value === "string") output[key] = proxyImage(value, req);
    else if (value && typeof value === "object") output[key] = rewriteImages(value, req);
    else output[key] = value;
  }
  return output;
}

function parsePage(value) {
  const page = Number.parseInt(value, 10);
  return Number.isInteger(page) && page >= 1 ? page : null;
}

function distinct(items, key) {
  const seen = new Set();
  return items.filter((item) => item && item[key] && !seen.has(item[key]) && seen.add(item[key]));
}

function backgroundImage(html = "") {
  const match = String(html).match(/background-image:url\(([^)]+)\)/i);
  return match ? normalizeImage(match[1]) : "";
}

function parseChapterAnchor($, element, seriesSlug) {
  const node = $(element);
  const id = pathSlug(node.attr("href"), "chapter");
  if (!id) return null;
  const html = node.html() || "";
  const coinMatch = html.match(/font-bold">(\d+)</);
  const title = clean(node.attr("alt"), clean(node.attr("title"), id));
  const date = clean(node.attr("d"));
  return {
    title,
    slug: id,
    link: `chapter/${seriesSlug}/${id}`,
    date,
    time: date,
    locked: /material-symbols:lock|bg-black\/70/i.test(html),
    coins: coinMatch ? Number.parseInt(coinMatch[1], 10) : 0,
  };
}

function parseCatalog(html) {
  const $ = cheerio.load(html);
  const data = [];
  $("#searched_series_page > button").each((_, element) => {
    const card = $(element);
    const anchor = card.find("a[href^='/series/']").first();
    const slug = pathSlug(anchor.attr("href"), "series");
    if (!slug || slug === "series") return;
    const title = clean(card.attr("alt"), clean(anchor.attr("title")));
    if (!title) return;
    let tags = [];
    try { tags = JSON.parse((card.attr("tags") || "[]").replaceAll("___", "'")); } catch (_) { tags = []; }
    data.push({
      source: "mist",
      title,
      slug,
      image: backgroundImage(card.html()),
      detail_link: `${BASE}/series/${slug}/`,
      description: "",
      type_genre: clean(card.attr("data-type"), "comic"),
      status: clean(card.attr("data-status"), "Unknown"),
      genres: tags,
      info: clean(card.find("img[src*='mdi:eye']").first().parent().find("span").last().text()),
      chapter_awal: "",
      chapter_terbaru: "",
      chapters: [],
    });
  });
  return distinct(data, "slug");
}

function parseLatest(html) {
  const $ = cheerio.load(html);
  const data = [];
  $(".latest-poster").each((_, element) => {
    const card = $(element);
    const anchor = card.find("a[href^='/series/']").first();
    const slug = pathSlug(anchor.attr("href"), "series");
    if (!slug) return;
    const title = clean(card.find("h3").first().text(), clean(anchor.attr("title")));
    if (!title) return;
    const chapters = distinct(card.find("a[href^='/chapter/']").map((__, link) => parseChapterAnchor($, link, slug)).get(), "slug");
    const latest = chapters[0] || {};
    const oldest = chapters[chapters.length - 1] || {};
    data.push({
      source: "mist",
      title,
      slug,
      image: backgroundImage(card.html()),
      detail_link: `${BASE}/series/${slug}/`,
      description: "",
      type_genre: clean(card.find("span.capitalize").first().text(), "comic"),
      status: "Unknown",
      genres: card.find("a[href*='/series/?genre=']").map((__, e) => clean($(e).text()).replace(/,$/, "")).get().filter(Boolean),
      info: clean(card.find("img[src*='mdi:eye']").first().parent().find("span").last().text(), latest.time || ""),
      chapter_awal: oldest.title || "",
      chapter_terbaru: latest.title || "",
      chapters,
    });
  });
  return distinct(data, "slug");
}

function paginate(items, page) {
  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));
  const start = (page - 1) * PAGE_SIZE;
  return {
    success: true,
    meta: { currentPage: page, totalPages, totalItems, hasNextPage: page < totalPages },
    data: items.slice(start, start + PAGE_SIZE),
  };
}

async function catalog() {
  if (catalogCache.data && catalogCache.expires > Date.now()) return catalogCache.data;
  if (catalogCache.pending) return catalogCache.pending;
  catalogCache.pending = (async () => {
    const [catalogHtml, latestHtml] = await Promise.all([
      mistFetch("/series/"),
      mistFetch("/latest/").catch(() => ""),
    ]);
    const list = parseCatalog(catalogHtml);
    const extras = latestHtml ? parseLatest(latestHtml) : [];
    const bySlug = new Map(extras.map((item) => [item.slug, item]));
    const merged = list.map((item) => {
      const extra = bySlug.get(item.slug);
      if (!extra) return item;
      bySlug.delete(item.slug);
      return {
        ...item,
        chapters: extra.chapters,
        chapter_awal: extra.chapter_awal,
        chapter_terbaru: extra.chapter_terbaru,
        info: item.info || extra.info,
      };
    });
    for (const leftover of bySlug.values()) merged.push(leftover);
    if (!merged.length) throw new Error("Data komik Mist kosong");
    catalogCache = { data: merged, expires: Date.now() + 120000, pending: null };
    return merged;
  })();
  try { return await catalogCache.pending; }
  catch (error) { catalogCache.pending = null; throw error; }
}

function infoValue($, label) {
  const target = label.toLowerCase();
  let result = "";
  $(".grid.gap-2.h-fit").each((_, element) => {
    if (result) return;
    const node = $(element);
    if (clean(node.find("span").first().text()).toLowerCase() !== target) return;
    const value = clean(node.children("div").last().text());
    if (value) result = value;
  });
  return result;
}

function parseDetail(html, slug) {
  const $ = cheerio.load(html);
  const title = clean($("h1").first().text());
  if (!title) throw new Error("Struktur detail Mist tidak dikenali");
  const genres = $("a[href*='/series/?genre=']").map((_, e) => clean($(e).text())).get().filter((v, i, a) => v && a.indexOf(v) === i);
  const alternative_titles = $("span.text-md.leading-none").map((_, e) => clean($(e).text())).get().filter(Boolean);
  const synopsis = clean($("#expand_content p").first().text(), clean($("#expand_content").first().text()));
  const chapters = distinct($("#chapters > a").map((_, e) => parseChapterAnchor($, e, slug)).get(), "slug");
  return {
    success: true,
    data: {
      title,
      thumbnail: normalizeImage($("meta[property='og:image']").attr("content")),
      type: infoValue($, "Type") || "comic",
      status: infoValue($, "Status") || "Unknown",
      Pengarang: infoValue($, "Author") || "-",
      Umur: "-",
      Konsep: infoValue($, "Created") || "-",
      artist: infoValue($, "Artist") || "-",
      alternative_titles,
      genres,
      synopsis: synopsis || "Tidak ada sinopsis.",
      info: infoValue($, "Updated"),
      total_chapter: chapters.length,
      chapters,
    },
  };
}

function parseChapter(html, seriesSlug, chapterSlug) {
  const $ = cheerio.load(html);
  const images = [...new Set(
    $("img.myImage").map((_, element) => {
      const uid = clean($(element).attr("uid"));
      if (!uid) return "";
      if (/^https?:\/\//i.test(uid)) return normalizeImage(uid);
      return `https://cdn.meowing.org/uploads/${uid.replace(/^\/+/, "")}`;
    }).get().filter(Boolean)
  )];
  if (!images.length) throw new Error("Gambar chapter Mist tidak ditemukan");
  let prev = null;
  let next = null;
  $("#chapter_controls_header a[href^='/chapter/']").each((_, element) => {
    const node = $(element);
    const id = pathSlug(node.attr("href"), "chapter");
    if (!id) return;
    const icon = node.find("img").attr("src") || "";
    if (/arrow-left/i.test(icon)) prev = id;
    else if (/arrow-right/i.test(icon)) next = id;
  });
  const pageTitle = clean($("title").first().text());
  const match = pageTitle.match(/Chapter\s*[\d.]+/i);
  return {
    success: true,
    mangaId: seriesSlug,
    chapterSlug,
    currentChapter: match ? match[0].replace(/Chapter\s*/i, "Chapter ") : chapterSlug,
    prev,
    next,
    back_to_detail: seriesSlug,
    totalImages: images.length,
    images,
  };
}

async function scrapePustaka(page = 1) { return paginate(await catalog(), page); }

async function scrapeSearch(query, page = 1) {
  const needle = query.toLowerCase();
  const items = (await catalog()).filter((item) => item.title.toLowerCase().includes(needle));
  return {
    success: true,
    query,
    meta: { currentPage: page, totalPages: 1, totalItems: items.length, hasNextPage: false },
    data: items.map((item) => ({
      title: item.title,
      image: item.image,
      detail_link: item.detail_link,
      type_genre: item.type_genre,
      update: item.chapter_terbaru || item.info || "",
      rating: "0",
      slug: item.slug,
    })),
  };
}

async function scrapeDetail(slug) { return parseDetail(await mistFetch(`/series/${encodeURIComponent(slug)}/`), slug); }

async function scrapeChapter(seriesSlug, chapterSlug) {
  return parseChapter(await mistFetch(`/chapter/${encodeURIComponent(chapterSlug)}/`, { referer: `${BASE}/series/${seriesSlug}/` }), seriesSlug, chapterSlug);
}

function sniffContentType(buffer, fallback = "image/jpeg") {
  if (!buffer || buffer.length < 12) return fallback;
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return "image/png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return "image/jpeg";
  if (buffer[0] === 0x47 && buffer[1] === 0x49) return "image/gif";
  const riff = buffer.slice(0, 4).toString("latin1");
  const brand = buffer.slice(8, 12).toString("latin1");
  if (buffer.slice(4, 12).toString("latin1").includes("ftypavif")) return "image/avif";
  if (riff === "RIFF" && brand === "WEBP") return "image/webp";
  return fallback;
}

module.exports = function registerMist(app, { getCache, setCache, coalescedScrape, getImageCache, setImageCache }) {
  app.get("/mist/image", async (req, res) => {
    if (!req.query.url) return res.status(400).send("No URL provided");
    try {
      const imageUrl = normalizeImage(req.query.url);
      const parsed = new URL(imageUrl);
      if (parsed.protocol !== "https:" || !IMAGE_HOSTS.has(parsed.hostname.toLowerCase())) return res.status(400).send("URL gambar Mist tidak valid");
      const cached = getImageCache(imageUrl);
      if (cached) {
        return res.set("Content-Type", cached.contentType).set("Cache-Control", "public, max-age=604800, s-maxage=604800, stale-while-revalidate=604800").send(cached.buffer);
      }
      const response = await axios.get(imageUrl, { headers: headers(BASE), responseType: "arraybuffer", timeout: 25000 });
      const buffer = Buffer.from(response.data);
      const contentType = sniffContentType(buffer, response.headers["content-type"] || "image/jpeg");
      setImageCache(imageUrl, buffer, contentType);
      res.set("Content-Type", contentType);
      res.set("Cache-Control", "public, max-age=604800, s-maxage=604800, stale-while-revalidate=604800");
      res.send(buffer);
    } catch (error) {
      console.error(`[Mist Proxy Error] ${error.message}`);
      res.status(error.response?.status || 502).send("Gagal mengambil gambar Mist");
    }
  });

  app.get("/mist/pustaka", async (req, res) => {
    const page = parsePage(req.query.page || "1");
    if (!page) return res.status(400).json({ success: false, message: "Page tidak valid" });
    const key = `mist:pustaka:${page}`;
    const cached = getCache(key);
    if (cached) return res.json(cached);
    try {
      const result = await coalescedScrape(key, () => scrapePustaka(page));
      const response = { success: true, source: "mistscans.com", page, total: result.data.length, meta: result.meta, data: rewriteImages(result.data, req) };
      setCache(key, response, 120);
      res.json(response);
    } catch (error) {
      console.error(`[Mist Pustaka Error] ${error.message}`);
      res.status(502).json({ success: false, page, total: 0, data: [], message: error.message });
    }
  });

  app.get("/mist/search", async (req, res) => {
    const query = clean(req.query.q);
    const page = parsePage(req.query.page || "1");
    if (!query) return res.status(400).json({ success: false, message: "Masukkan parameter ?q=" });
    if (!page) return res.status(400).json({ success: false, message: "Page tidak valid" });
    const key = `mist:search:${query.toLowerCase()}:${page}`;
    const cached = getCache(key);
    if (cached) return res.json(cached);
    try {
      const result = await coalescedScrape(key, () => scrapeSearch(query, page));
      result.data = rewriteImages(result.data, req);
      setCache(key, result, 300);
      res.json(result);
    } catch (error) {
      console.error(`[Mist Search Error] ${error.message}`);
      res.status(502).json({ success: false, query, data: [], message: error.message });
    }
  });

  app.get("/mist/detail/:slug", async (req, res) => {
    const slug = pathSlug(req.params.slug, "series");
    if (!slug) return res.status(400).json({ success: false, message: "Slug tidak diberikan" });
    const key = `mist:detail:${slug}`;
    const cached = getCache(key);
    if (cached) return res.json(cached);
    try {
      const result = rewriteImages(await coalescedScrape(key, () => scrapeDetail(slug)), req);
      setCache(key, result, 900);
      res.json(result);
    } catch (error) {
      console.error(`[Mist Detail Error] ${slug}: ${error.message}`);
      res.status(error.status === 404 ? 404 : 502).json({ success: false, message: error.message });
    }
  });

  app.get("/mist/chapter/:seriesSlug/:chapterSlug", async (req, res) => {
    const seriesSlug = pathSlug(req.params.seriesSlug, "series");
    const chapterSlug = pathSlug(req.params.chapterSlug, "chapter");
    if (!seriesSlug || !chapterSlug) return res.status(400).json({ success: false, message: "Slug chapter tidak lengkap" });
    const key = `mist:chapter:${seriesSlug}:${chapterSlug}`;
    const cached = getCache(key);
    if (cached) return res.json(cached);
    try {
      const result = rewriteImages(await coalescedScrape(key, () => scrapeChapter(seriesSlug, chapterSlug)), req);
      setCache(key, result, 7200);
      res.json(result);
    } catch (error) {
      console.error(`[Mist Chapter Error] ${seriesSlug}/${chapterSlug}: ${error.message}`);
      res.status(error.status === 404 ? 404 : 502).json({ success: false, message: error.message });
    }
  });

  console.log("Mist routes registered: /mist/pustaka, /mist/search, /mist/detail/:slug, /mist/chapter/:seriesSlug/:chapterSlug, /mist/image");
};

module.exports._test = { parseCatalog, parseLatest, parseDetail, parseChapter, parsePage, normalizeImage, scrapePustaka, scrapeSearch, scrapeDetail, scrapeChapter };
