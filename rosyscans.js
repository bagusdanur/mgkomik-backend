/**
 * =====================================================
 * 🌹 SCRAPER ROSYSCANS - https://rosyscans.com/
 * =====================================================
 * Pengganti Slot 3 (Luvyaa): fokus Manhwa Romance / Josei /
 * Shoujo / Drama / Mature bahasa Indonesia (termasuk judul
 * The Childhood Friend Complex, Cry Or Better Yet Beg, dll).
 * Tema WordPress Themesia/MangaReader + live search JSON
 * (wp-admin/admin-ajax.php ts_ac_do_search).
 */

const axios = require("axios");
const cheerio = require("cheerio");
const { signImagePath } = require("./imageToken");

const RS_BASE_URL = "https://rosyscans.com";

function rsHeaders(referer = `${RS_BASE_URL}/`) {
  return {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
    Referer: referer,
    Connection: "keep-alive",
  };
}

function vlog(...args) {
  if (process.env.VERBOSE_SCRAPE_LOG === "1") console.log(...args);
}

async function rsFetch(url, options = {}) {
  const fullUrl = url.startsWith("http") ? url : `${RS_BASE_URL}${url}`;
  const { data } = await axios.get(fullUrl, {
    headers: rsHeaders(options.referer || `${RS_BASE_URL}/`),
    timeout: options.timeout || 15000,
    maxRedirects: 5,
  });
  if (typeof data !== "string" || data.length < 300) {
    throw new Error("Rosyscans mengembalikan HTML kosong");
  }
  return data;
}

function pickImgSrc($el) {
  if (!$el || !$el.length) return "";
  const candidates = [
    $el.attr("data-src"),
    $el.attr("data-lazy-src"),
    $el.attr("data-original"),
    $el.attr("src"),
  ];
  for (const c of candidates) {
    const val = String(c || "").trim();
    if (val && !val.startsWith("data:") && /^https?:\/\//i.test(val)) {
      return val;
    }
  }
  return "";
}

function extractSlugFromUrl(url = "", stripMangaPrefix = true) {
  if (!url) return "";
  try {
    const u = new URL(url, RS_BASE_URL);
    let p = u.pathname.replace(/^\/+|\/+$/g, "");
    if (stripMangaPrefix) p = p.replace(/^manga\//i, "");
    return p;
  } catch {
    let p = String(url).replace(RS_BASE_URL, "").replace(/^\/+|\/+$/g, "");
    if (stripMangaPrefix) p = p.replace(/^manga\//i, "");
    return p;
  }
}

function extractTypeFromClass(el, $) {
  const typeSpan = $(el).find("span.type").first();
  if (!typeSpan.length) return "";
  const classes = (typeSpan.attr("class") || "").split(/\s+/);
  return classes.find((c) => c && c !== "type") || typeSpan.text().trim() || "";
}

function cleanTitle(raw = "") {
  return String(raw)
    .replace(/\s+Bahasa Indonesia$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function translateTime(str = "") {
  return String(str)
    .replace(/seconds?/i, "detik")
    .replace(/minutes?/i, "menit")
    .replace(/mins?/i, "menit")
    .replace(/hours?/i, "jam")
    .replace(/days?/i, "hari")
    .replace(/weeks?/i, "minggu")
    .replace(/months?/i, "bulan")
    .replace(/years?/i, "tahun")
    .replace(/ago/i, "lalu")
    .trim();
}

function getRequestBaseUrl(req) {
  const canonical = String(process.env.PUBLIC_IMAGE_BASE || "").trim();
  if (canonical) return canonical.replace(/\/+$/, "");
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwardedProto)
    ? forwardedProto[0]
    : String(forwardedProto || req.protocol || "http").split(",")[0].trim();
  return `${proto}://${req.get("host")}`;
}

function toRsBackendImageUrl(url, req) {
  if (!url) return "";
  return signImagePath(`${getRequestBaseUrl(req)}/rosyscans/image?url=${encodeURIComponent(url)}`);
}

function rewriteRsImages(payload, req) {
  if (Array.isArray(payload)) {
    return payload.map((item) => rewriteRsImages(item, req));
  }
  if (!payload || typeof payload !== "object") return payload;

  const rewritten = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "images" && Array.isArray(value)) {
      rewritten[key] = value.map((img) => (typeof img === "string" ? toRsBackendImageUrl(img, req) : img));
      continue;
    }
    if ((key === "image" || key === "thumbnail") && typeof value === "string") {
      rewritten[key] = toRsBackendImageUrl(value, req);
      continue;
    }
    if (value && typeof value === "object") {
      rewritten[key] = rewriteRsImages(value, req);
      continue;
    }
    rewritten[key] = value;
  }
  return rewritten;
}

function parseBsCards($, containerSelector = ".listupd .bs .bsx, .listupd .bsx") {
  const results = [];
  const seen = new Set();

  $(containerSelector).each((_, el) => {
    const a = $(el).find("a").first();
    const link = a.attr("href") || "";
    if (!link || !link.includes("/manga/")) return;

    const slug = extractSlugFromUrl(link, true);
    if (!slug || seen.has(slug)) return;
    seen.add(slug);

    const title = cleanTitle(
      $(el).find(".tt").first().text().trim() ||
        a.attr("title") ||
        $(el).find("h4, h3").first().text().trim(),
    );

    const posterImg = $(el).find("img.ts-post-image, img.wp-post-image").first().length
      ? $(el).find("img.ts-post-image, img.wp-post-image").first()
      : $(el).find(".limit img").last();
    const image = pickImgSrc(posterImg);

    const typeGenre = extractTypeFromClass(el, $);
    const latestCh = $(el).find(".epxs").first().text().trim();
    const rating = $(el).find(".numscore").first().text().trim();

    if (!title) return;

    results.push({
      source: "rosyscans",
      title,
      slug,
      image,
      detail_link: link,
      description: "",
      type_genre: typeGenre,
      info: rating ? `★ ${rating}` : "",
      chapter_awal: "",
      chapter_terbaru: latestCh,
    });
  });

  return results;
}

// =====================================================
// 📚 SCRAPER: PUSTAKA / LATEST UPDATES
// =====================================================
async function scrapeRsPustaka({ page = 1 } = {}) {
  try {
    const p = Math.max(1, parseInt(page) || 1);
    const url = p === 1 ? `${RS_BASE_URL}/` : `${RS_BASE_URL}/page/${p}/`;
    vlog("🌹 Rosyscans pustaka URL:", url);

    const html = await rsFetch(url);
    const $ = cheerio.load(html);
    const results = [];
    const seen = new Set();

    $(".listupd .utao, .utao").each((_, el) => {
      const link = $(el).find("a.series").first().attr("href") || "";
      if (!link || !link.includes("/manga/")) return;
      const slug = extractSlugFromUrl(link, true);
      if (!slug || seen.has(slug)) return;
      seen.add(slug);

      const title = cleanTitle(
        $(el).find(".luf a.series h4, .luf a.series h3").first().text().trim() ||
          $(el).find("a.series").first().attr("title") ||
          "",
      );

      const imgEl = $(el).find(".imgu img.ts-post-image, .imgu img.wp-post-image, .imgu img").first();
      const image = pickImgSrc(imgEl);

      const ulClass = ($(el).find(".luf ul").first().attr("class") || "").trim();
      const typeGenre = ulClass || extractTypeFromClass(el, $);

      const chapters = [];
      $(el)
        .find(".luf ul li")
        .each((__, ch) => {
          const chLink = $(ch).find("a").first().attr("href") || "";
          const chTitle = $(ch).find("a").first().text().trim();
          const chTime = translateTime($(ch).find("span").first().text().trim());
          if (chLink && chTitle) {
            chapters.push({ title: chTitle, link: chLink, time: chTime });
          }
        });

      if (!title) return;
      const latest = chapters[0] || {};
      const oldest = chapters[chapters.length - 1] || {};

      results.push({
        source: "rosyscans",
        title,
        slug,
        image,
        detail_link: link,
        description: "",
        type_genre: typeGenre,
        info: latest.time || "",
        chapter_awal: oldest.title || "",
        chapter_terbaru: latest.title || "",
        chapters,
      });
    });

    if (results.length === 0) {
      return scrapeRsPustakaFilter({ orderby: "update", page: p });
    }

    const hasNextPage = $(".hpage a.r, a.next.page-numbers, .pagination a.next").length > 0;

    return {
      success: true,
      meta: { currentPage: p, totalItems: results.length, hasNextPage },
      hasMore: hasNextPage || results.length >= 12,
      data: results,
    };
  } catch (err) {
    console.error("❌ Rosyscans pustaka error:", err.message);
    return {
      success: false,
      meta: { currentPage: page, totalItems: 0, hasNextPage: false },
      hasMore: false,
      data: [],
    };
  }
}

// =====================================================
// 🎛️ SCRAPER: FILTERS
// =====================================================
async function scrapeRsFilters() {
  try {
    const html = await rsFetch(`${RS_BASE_URL}/manga/`);
    const $ = cheerio.load(html);

    const genres = [{ value: "", label: "Semua Genre" }];
    const seenGenres = new Set();
    $('input[name="genre[]"]').each((_, el) => {
      const value = $(el).attr("value") || "";
      const id = $(el).attr("id") || "";
      const label = (id ? $(`label[for="${id}"]`).text() : $(el).next("label").text()).trim();
      const key = label.toLowerCase();
      if (value && label && !seenGenres.has(key)) {
        seenGenres.add(key);
        genres.push({ value, label });
      }
    });

    const tipe = [];
    $('input[name="type"]').each((_, el) => {
      const value = $(el).attr("value") || "";
      const id = $(el).attr("id") || "";
      const label = (id ? $(`label[for="${id}"]`).text() : $(el).next("label").text()).trim();
      if (label) tipe.push({ value, label });
    });

    const status = [];
    $('input[name="status"]').each((_, el) => {
      const value = $(el).attr("value") || "";
      const id = $(el).attr("id") || "";
      const label = (id ? $(`label[for="${id}"]`).text() : $(el).next("label").text()).trim();
      if (label) status.push({ value, label });
    });

    const orderby = [];
    $('input[name="order"]').each((_, el) => {
      const value = $(el).attr("value") || "";
      const id = $(el).attr("id") || "";
      const label = (id ? $(`label[for="${id}"]`).text() : $(el).next("label").text()).trim();
      if (label) orderby.push({ value, label });
    });

    return {
      orderby: orderby.length
        ? orderby
        : [
            { value: "update", label: "Terbaru" },
            { value: "popular", label: "Populer" },
            { value: "latest", label: "Seri Baru" },
            { value: "title", label: "A-Z" },
          ],
      tipe: tipe.length
        ? tipe
        : [
            { value: "", label: "Semua" },
            { value: "manhwa", label: "Manhwa" },
            { value: "manga", label: "Manga" },
            { value: "manhua", label: "Manhua" },
          ],
      genre: genres,
      genre2: genres,
      status: status.length
        ? status
        : [
            { value: "", label: "Semua" },
            { value: "ongoing", label: "Ongoing" },
            { value: "completed", label: "Completed" },
          ],
    };
  } catch (err) {
    console.error("❌ Rosyscans filters error:", err.message);
    return { orderby: [], tipe: [], genre: [], genre2: [], status: [] };
  }
}

// =====================================================
// 🔎 SCRAPER: PUSTAKA FILTER
// =====================================================
async function scrapeRsPustakaFilter({
  orderby = "update",
  tipe = "",
  genre = "",
  genre2 = "",
  status = "",
  page = 1,
} = {}) {
  try {
    const p = Math.max(1, parseInt(page) || 1);
    const orderMap = {
      modified: "update",
      meta_value_num: "popular",
      date: "latest",
      update: "update",
      popular: "popular",
      latest: "latest",
      title: "title",
      titlereverse: "titlereverse",
    };
    const mappedOrder = orderMap[String(orderby || "").toLowerCase()] || "update";

    const params = new URLSearchParams();
    if (p > 1) params.set("page", String(p));
    if (genre) params.append("genre[]", String(genre));
    if (genre2 && genre2 !== genre) params.append("genre[]", String(genre2));
    if (status) params.set("status", String(status).toLowerCase());
    if (tipe) params.set("type", String(tipe).toLowerCase());
    params.set("order", mappedOrder);

    const url = `${RS_BASE_URL}/manga/?${params.toString()}`;
    const html = await rsFetch(url);
    const $ = cheerio.load(html);
    const results = parseBsCards($, ".postbody .listupd .bs .bsx, .listupd .bs .bsx");
    const hasNextPage = $(".hpage a.r, a.next.page-numbers").length > 0;

    return {
      success: true,
      meta: { currentPage: p, totalItems: results.length, hasNextPage },
      hasMore: hasNextPage,
      data: results,
    };
  } catch (err) {
    console.error("❌ Rosyscans filter error:", err.message);
    return {
      success: false,
      meta: { currentPage: page, totalItems: 0, hasNextPage: false },
      hasMore: false,
      data: [],
    };
  }
}

// =====================================================
// 🔍 SCRAPER: SEARCH (Themesia Live AJAX + HTML fallback)
// =====================================================
async function scrapeRsSearch(q) {
  const query = String(q || "").trim();
  if (!query) return [];

  // Strategi 1: Themesia AJAX search (sangat akurat & cepat, JSON langsung)
  try {
    const body = new URLSearchParams({
      action: "ts_ac_do_search",
      ts_ac_query: query,
    });
    const { data } = await axios.post(`${RS_BASE_URL}/wp-admin/admin-ajax.php`, body.toString(), {
      headers: {
        ...rsHeaders(`${RS_BASE_URL}/`),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json, text/plain, */*",
      },
      timeout: 12000,
    });

    const all = data?.series?.[0]?.all;
    if (Array.isArray(all) && all.length > 0) {
      return all
        .map((item) => {
          const link = String(item.post_link || "").trim();
          const slug = extractSlugFromUrl(link, true);
          const title = cleanTitle(item.post_title || "");
          if (!slug || !title) return null;
          return {
            source: "rosyscans",
            title,
            slug,
            image: String(item.post_image || "").trim(),
            detail_link: link,
            description: "",
            type_genre: String(item.post_type || item.post_genres || "").split(",")[0].trim(),
            info: String(item.post_status || "").trim(),
            chapter_awal: "",
            chapter_terbaru: String(item.post_latest || "").trim(),
          };
        })
        .filter(Boolean);
    }
  } catch (err) {
    vlog("⚠️ Rosyscans AJAX search fallback:", err.message);
  }

  // Strategi 2: Fallback HTML search
  try {
    const html = await rsFetch(`${RS_BASE_URL}/?s=${encodeURIComponent(query)}`);
    const $ = cheerio.load(html);
    return parseBsCards($, ".postbody .listupd .bs .bsx");
  } catch (err) {
    console.error("❌ Rosyscans search error:", err.message);
    return [];
  }
}

// =====================================================
// 📖 SCRAPER: DETAIL MANGA
// =====================================================
async function scrapeRsDetail(slug) {
  try {
    const cleanSlug = extractSlugFromUrl(slug, true);
    const url = `${RS_BASE_URL}/manga/${encodeURIComponent(cleanSlug)}/`;
    const html = await rsFetch(url);
    const $ = cheerio.load(html);

    const title = cleanTitle($("h1.entry-title").first().text().trim() || $("h1").first().text().trim());
    if (!title) {
      return { success: false, message: "Komik tidak ditemukan di Rosyscans." };
    }

    const thumbEl = $(".thumb img.ts-post-image, .thumb img.wp-post-image, .thumb img").first();
    const thumbnail = pickImgSrc(thumbEl);

    const synopsis =
      $(".entry-content.entry-content-single p")
        .map((_, p) => $(p).text().trim())
        .get()
        .filter(Boolean)
        .join("\n\n") ||
      $('[itemprop="description"]').text().trim() ||
      "Tidak ada sinopsis.";

    const infoMap = {};
    $(".tsinfo .imptdt, .fmed").each((_, el) => {
      const fullText = $(el).text().replace(/\s+/g, " ").trim();
      const bText = $(el).find("b").first().text().trim();
      if (bText) {
        const val = $(el).find("span, a, i").first().text().trim() || fullText.replace(bText, "").trim();
        infoMap[bText.toLowerCase()] = val;
      } else {
        const val = $(el).find("i, a").first().text().trim();
        const key = fullText.replace(val, "").trim().toLowerCase();
        if (key && val) infoMap[key] = val;
      }
    });

    const status = infoMap["status"] || "Tidak diketahui";
    const type = infoMap["type"] || infoMap["tipe"] || "Manhwa";
    const author = infoMap["author"] || infoMap["pengarang"] || infoMap["artist"] || "Tidak diketahui";
    const rating = $(".num[itemprop='ratingValue'], .rating-prc .num").first().text().trim() || "";

    const genres = [];
    $(".mgen a, .wd-full .mgen a").each((_, a) => {
      const g = $(a).text().trim();
      if (g && !genres.includes(g)) genres.push(g);
    });

    const chapters = [];
    $("#chapterlist li").each((_, li) => {
      const a = $(li).find(".eph-num a").first();
      const chLink = a.attr("href") || "";
      const chTitle = a.find(".chapternum").text().trim() || a.text().trim();
      const chDate = a.find(".chapterdate").text().trim();
      if (chLink && chTitle) {
        chapters.push({
          title: chTitle,
          link: chLink,
          slug: extractSlugFromUrl(chLink, false),
          date: chDate,
        });
      }
    });

    return {
      success: true,
      data: {
        source: "rosyscans",
        slug: cleanSlug,
        title,
        thumbnail,
        type,
        status,
        author,
        Pengarang: author,
        rating,
        genres,
        synopsis,
        total_chapter: chapters.length,
        chapters,
      },
    };
  } catch (err) {
    console.error("❌ Rosyscans detail error:", err.message);
    return { success: false, message: "Gagal mengambil detail komik Rosyscans." };
  }
}

// =====================================================
// 📜 SCRAPER: CHAPTER
// =====================================================
async function scrapeRsChapter(slug) {
  try {
    const cleanSlug = extractSlugFromUrl(slug, false);
    const url = `${RS_BASE_URL}/${encodeURIComponent(cleanSlug)}/`;
    const html = await rsFetch(url);
    const $ = cheerio.load(html);

    let images = [];
    let prev = null;
    let next = null;

    const tsMatch = html.match(/ts_reader\.run\((\{[\s\S]*?\})\)/);
    if (tsMatch) {
      try {
        const parsed = JSON.parse(tsMatch[1]);
        const sources = Array.isArray(parsed.sources) ? parsed.sources : [];
        for (const s of sources) {
          if (Array.isArray(s?.images) && s.images.length > 0) {
            images = s.images.filter((u) => typeof u === "string" && /^https?:\/\//i.test(u));
            break;
          }
        }
        if (parsed.prevUrl) prev = extractSlugFromUrl(parsed.prevUrl, false);
        if (parsed.nextUrl) next = extractSlugFromUrl(parsed.nextUrl, false);
      } catch (e) {
        vlog("⚠️ Rosyscans ts_reader parse fallback:", e.message);
      }
    }

    if (!images.length) {
      $("#readerarea img").each((_, el) => {
        const src = pickImgSrc($(el));
        if (src && !/logo|icon|loading|banner/i.test(src)) {
          images.push(src);
        }
      });
    }

    if (!images.length) {
      return { success: false, message: "Gambar chapter Rosyscans kosong." };
    }

    if (!prev) {
      const pHref = $("a.ch-prev-btn").first().attr("href") || "";
      if (pHref && pHref !== "#") prev = extractSlugFromUrl(pHref, false);
    }
    if (!next) {
      const nHref = $("a.ch-next-btn").first().attr("href") || "";
      if (nHref && nHref !== "#") next = extractSlugFromUrl(nHref, false);
    }

    const backHref = $(".allc a").first().attr("href") || "";
    const mangaId = backHref
      ? extractSlugFromUrl(backHref, true)
      : cleanSlug.replace(/-chapter-[\d.-]+.*$/i, "");

    const currentChapter =
      $("h1.entry-title").first().text().replace(/\s+Bahasa Indonesia$/i, "").trim() ||
      cleanSlug;

    return {
      success: true,
      source: "rosyscans",
      title: $(".allc a").first().text().trim() || "",
      mangaId,
      chapterSlug: cleanSlug,
      currentChapter,
      prev: prev || null,
      next: next || null,
      back_to_detail: mangaId,
      images,
    };
  } catch (err) {
    console.error("❌ Rosyscans chapter error:", err.message);
    return { success: false, message: err.message };
  }
}

function isSafeImageUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    const h = u.hostname.toLowerCase();
    if (
      h === "localhost" ||
      h === "127.0.0.1" ||
      h === "::1" ||
      h.startsWith("10.") ||
      h.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      h.startsWith("169.254.") ||
      h.endsWith(".local") ||
      h.endsWith(".internal")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const RS_PLACEHOLDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" viewBox="0 0 400 600"><rect width="400" height="600" fill="#18181b"/><text x="50%" y="50%" fill="#71717a" font-family="sans-serif" font-size="16" text-anchor="middle">Gambar tidak tersedia</text></svg>`;

module.exports = function registerRosyscansRoutes(
  app,
  { getCache, setCache, coalescedScrape, getImageCache, setImageCache },
) {
  app.get("/rosyscans/image", async (req, res) => {
    const rawUrl = String(req.query.url || "").trim();
    if (!rawUrl || !isSafeImageUrl(rawUrl)) {
      return res.status(400).send("Invalid image url");
    }

    const cached = getImageCache?.(rawUrl);
    if (cached) {
      res.set({
        "Content-Type": cached.contentType,
        "Content-Length": cached.buffer.length,
        "Cache-Control": "public, max-age=2592000, s-maxage=2592000",
      });
      return res.send(cached.buffer);
    }

    try {
      const response = await axios.get(rawUrl, {
        responseType: "arraybuffer",
        timeout: 15000,
        maxContentLength: 25 * 1024 * 1024,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          Referer: `${RS_BASE_URL}/`,
        },
      });
      const ct = String(response.headers["content-type"] || "image/jpeg");
      const buf = Buffer.from(response.data);
      if (!ct.startsWith("image/") || buf.length < 300) {
        res.set({ "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600" });
        return res.status(200).send(RS_PLACEHOLDER_SVG);
      }

      setImageCache?.(rawUrl, buf, ct);
      res.set({
        "Content-Type": ct,
        "Content-Length": buf.length,
        "Cache-Control": "public, max-age=2592000, s-maxage=2592000",
      });
      return res.send(buf);
    } catch (err) {
      vlog(`[Rosyscans Image] gagal ${rawUrl}: ${err.message}`);
      res.set({ "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600" });
      return res.status(200).send(RS_PLACEHOLDER_SVG);
    }
  });

  app.get("/rosyscans/pustaka", async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const cacheKey = `rosyscans:pustaka:p:${page}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const responseData = await coalescedScrape(cacheKey, async () => {
        const result = await scrapeRsPustaka({ page });
        return {
          success: true,
          source: "rosyscans.com",
          page,
          total: result.data.length,
          hasMore: result.hasMore,
          meta: result.meta,
          data: rewriteRsImages(result.data, req),
        };
      });
      setCache(cacheKey, responseData, 120);
      res.json(responseData);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get("/rosyscans/filters", async (_req, res) => {
    const cacheKey = "rosyscans:filters";
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const responseData = await coalescedScrape(cacheKey, async () => {
        const data = await scrapeRsFilters();
        return { success: true, data };
      });
      setCache(cacheKey, responseData, 3600);
      res.json(responseData);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get("/rosyscans/pustaka-filter", async (req, res) => {
    const { orderby, tipe, genre, genre2, status } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const cacheKey = `rosyscans:filter:o:${orderby}:t:${tipe}:g:${genre}:g2:${genre2}:s:${status}:p:${page}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const responseData = await coalescedScrape(cacheKey, async () => {
        const result = await scrapeRsPustakaFilter({ orderby, tipe, genre, genre2, status, page });
        return {
          success: true,
          source: "rosyscans.com",
          page,
          total: result.data.length,
          hasMore: result.hasMore,
          meta: result.meta,
          data: rewriteRsImages(result.data, req),
        };
      });
      setCache(cacheKey, responseData, 120);
      res.json(responseData);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get("/rosyscans/search", async (req, res) => {
    const q = String(req.query.q || "").trim();
    if (!q) return res.status(400).json({ success: false, message: "Masukkan parameter ?q=" });

    const cacheKey = `rosyscans:search:${q.toLowerCase()}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const responseData = await coalescedScrape(cacheKey, async () => {
        const data = await scrapeRsSearch(q);
        return {
          success: true,
          source: "rosyscans.com",
          query: q,
          total: data.length,
          data: rewriteRsImages(data, req),
        };
      });
      setCache(cacheKey, responseData, 300);
      res.json(responseData);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get("/rosyscans/detail/:slug", async (req, res) => {
    const { slug } = req.params;
    const cacheKey = `rosyscans:detail:${slug}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const responseData = await coalescedScrape(cacheKey, async () => {
        const result = await scrapeRsDetail(slug);
        if (!result.success) return result;
        return {
          ...result,
          data: rewriteRsImages(result.data, req),
        };
      });
      if (responseData?.success) setCache(cacheKey, responseData, 600);
      res.json(responseData);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get(/^\/rosyscans\/chapter\/(.+)/, async (req, res) => {
    const slug = decodeURIComponent(req.params[0] || "").replace(/^\/+|\/+$/g, "");
    if (!slug) return res.status(400).json({ success: false, message: "Slug tidak diberikan" });

    const cacheKey = `rosyscans:chapter:${slug}`;
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    try {
      const responseData = await coalescedScrape(cacheKey, async () => {
        const result = await scrapeRsChapter(slug);
        if (!result.success) return result;
        return rewriteRsImages(result, req);
      });
      if (responseData?.success) setCache(cacheKey, responseData, 1800);
      res.json(responseData);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  console.log(
    "✅ Rosyscans routes registered: /rosyscans/image, /rosyscans/pustaka, /rosyscans/detail/:slug, /rosyscans/chapter/:slug, /rosyscans/search, /rosyscans/filters, /rosyscans/pustaka-filter",
  );
};
