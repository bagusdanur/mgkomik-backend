const axios = require("axios");
const https = require("https");
const cloudscraper = require("cloudscraper");
const cheerio = require("cheerio");
const express = require("express");
const app = express();
const cors = require("cors");
const PORT = process.env.PORT || 3014;

app.use(cors({ origin: "*" }));

// ─────────────────────────────────────────────────────────────────────────────
// ANIMEID CONFIG
// ─────────────────────────────────────────────────────────────────────────────
const ANIMEID_BASE_URL = "https://s13.nontonanimeid.boats";
const ANIMEID_PROXY_URL = process.env.ANIMEID_PROXY_URL || "https://proxy.kopipaitboskuh.workers.dev/?url=";

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
];

function randomUA() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getRequestBaseUrl(req) {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwardedProto)
    ? forwardedProto[0]
    : String(forwardedProto || req.protocol || "http").split(",")[0].trim();
  return `${proto}://${req.get("host")}`;
}

const axiosInstance = axios.create({
  timeout: 8000,
  headers: {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,id;q=0.8",
    "Accept-Encoding": "gzip, deflate, br",
    Connection: "keep-alive",
    "Upgrade-Insecure-Requests": "1",
  },
});

async function fetchRetry(url, options = {}, retries = 2) {
  try {
    return await axiosInstance.get(url, {
      ...options,
      headers: {
        ...options.headers,
        "User-Agent": randomUA(),
        Referer: ANIMEID_BASE_URL + "/",
      },
    });
  } catch (err) {
    const isForbidden = err.response?.status === 403;
    if (isForbidden && ANIMEID_PROXY_URL) {
      console.log(`⚠️ Direct fetch 403 Forbidden. Trying proxy for: ${url}`);
      try {
        const proxyUrl = `${ANIMEID_PROXY_URL}${encodeURIComponent(url)}`;
        return await axiosInstance.get(proxyUrl, {
          ...options,
          headers: {
            ...options.headers,
            "User-Agent": randomUA(),
            Referer: ANIMEID_BASE_URL + "/",
          },
        });
      } catch (proxyErr) {
        console.error(`❌ Proxy fetch also failed: ${proxyErr.message}`);
        if (retries <= 0) throw proxyErr;
      }
    }

    if (retries <= 0) throw err;
    const delay = isForbidden ? 1500 : 500;
    console.log(`🔁 Retry (${retries} left) [${err.response?.status || err.code}]: ${url}`);
    await sleep(delay);
    return fetchRetry(url, options, retries - 1);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// NEKOPOI CONFIG
// ─────────────────────────────────────────────────────────────────────────────
const NEKO_BASE_URL = "https://nekopoi.care";
const NEKO_WORKER_URL = process.env.NEKO_WORKER_URL || "https://neko.ezcantik9.workers.dev/";
const nekoHttpsAgent = new https.Agent({ rejectUnauthorized: false });

function nekoHeaders(referer = NEKO_BASE_URL + "/") {
  return {
    "User-Agent": randomUA(),
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
    "Accept-Encoding": "gzip, deflate, br",
    Referer: referer,
    Connection: "keep-alive",
    "Upgrade-Insecure-Requests": "1",
  };
}

async function fetchHtml(url) {
  const htmls = await fetchHtmlVariants(url);
  return htmls[0].html;
}

function normalizeHtmlPayload(payload) {
  if (Buffer.isBuffer(payload)) return payload.toString("utf8");
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object") {
    return payload.html || payload.body || payload.content || payload.data || null;
  }
  return null;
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

async function fetchHtmlVariants(url) {
  const attempts = [];

  if (NEKO_WORKER_URL) {
    attempts.push({
      label: "worker-raw",
      run: async () => {
      const separator = NEKO_WORKER_URL.includes("?") ? "" : "?url=";
      const proxyUrl = `${NEKO_WORKER_URL}${separator}${url}`;
      console.log('Worker-raw URL:', proxyUrl);
      const { data } = await axios.get(proxyUrl, {
        timeout: 20000,
        headers: {
          "User-Agent": randomUA(),
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
          Referer: NEKO_BASE_URL + "/",
        },
      });
      return data;
      },
    });

    attempts.push({
      label: "worker-encoded",
      run: async () => {
      const separator = NEKO_WORKER_URL.includes("?") ? "" : "?url=";
      const proxyUrl = `${NEKO_WORKER_URL}${separator}${encodeURIComponent(url)}`;
      const { data } = await axios.get(proxyUrl, {
        timeout: 20000,
        headers: {
          "User-Agent": randomUA(),
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
          Referer: NEKO_BASE_URL + "/",
        },
      });
      return data;
      },
    });
  }

  attempts.push({
    label: "direct",
    run: async () => {
    const { data } = await axios.get(url, {
      timeout: 20000,
      headers: nekoHeaders(NEKO_BASE_URL + "/"),
      httpsAgent: nekoHttpsAgent,
      maxRedirects: 5,
    });
    return data;
    },
  });

  attempts.push({
    label: "cloudscraper",
    run: async () => {
    return await cloudscraper.get(url, {
      timeout: 20000,
      headers: nekoHeaders(NEKO_BASE_URL + "/"),
      agent: nekoHttpsAgent,
    });
    },
  });

  const errors = [];
  const htmls = [];
  for (const attempt of attempts) {
    try {
      const payload = await attempt.run();
      const html = normalizeHtmlPayload(payload);
      if (typeof html === "string" && html.trim()) {
        htmls.push({ label: attempt.label, html });
      } else {
        errors.push(`${attempt.label}:non-html:${typeof payload}`);
      }
    } catch (err) {
      errors.push(`${attempt.label}:${shortErr(err)}`);
    }
  }

  if (htmls.length > 0) return htmls;
  throw new Error(`Semua fetch Nekopoi gagal: ${errors.filter(Boolean).join(" -> ")}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// CACHE
// ─────────────────────────────────────────────────────────────────────────────
// LRU cache berbatas BYTES (bukan jumlah item). Map mempertahankan urutan
// insertion, jadi delete+set = MRU dan keys().next() = LRU sebenarnya.
const cache = new Map();
const CACHE_MAX_BYTES = Number(process.env.CACHE_MAX_BYTES || 64 * 1024 * 1024); // 64MB
const CACHE_MAX_ITEMS = Number(process.env.CACHE_MAX_ITEMS || 800);
let cacheBytes = 0;

function estimateCacheSize(data) {
  if (data == null) return 0;
  if (Buffer.isBuffer(data)) return data.length + 64;
  if (typeof data === "string") return data.length * 2 + 64;
  try {
    const s = JSON.stringify(data);
    return (s ? s.length * 2 : 0) + 64;
  } catch (_) {
    return 1024;
  }
}

function deleteCacheKey(key) {
  const item = cache.get(key);
  if (item) {
    cacheBytes -= item.size || 0;
    cache.delete(key);
  }
}

function setCache(key, data, ttl = 300) {
  deleteCacheKey(key); // buang entry lama supaya urutan jadi MRU
  const size = estimateCacheSize(data);
  cache.set(key, { data, expire: Date.now() + ttl * 1000, size });
  cacheBytes += size;

  while ((cacheBytes > CACHE_MAX_BYTES || cache.size > CACHE_MAX_ITEMS) && cache.size > 0) {
    const oldestKey = cache.keys().next().value;
    deleteCacheKey(oldestKey);
  }
}

function getCache(key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() > item.expire) {
    deleteCacheKey(key);
    return null;
  }
  return item.data;
}

// Routine pembersihan cache kadaluwarsa setiap 5 menit (dulu tidak ada di main.js)
setInterval(() => {
  const now = Date.now();
  for (const [key, item] of cache.entries()) {
    if (now > item.expire) deleteCacheKey(key);
  }
}, 5 * 60 * 1000).unref();

// ─────────────────────────────────────────────────────────────────────────────
// ANIMEID HELPERS
// ─────────────────────────────────────────────────────────────────────────────
const extractSlug = (href) => {
  if (!href) return "";
  return href.replace(/\/$/, "").split("/").pop();
};

function animeidEpisodeUrl(slug) {
  return `${ANIMEID_BASE_URL}/${slug}/`;
}

function animeidAnimeUrl(slug) {
  return `${ANIMEID_BASE_URL}/anime/${slug}/`;
}

// ─────────────────────────────────────────────────────────────────────────────
// NEKOPOI HELPERS
// ─────────────────────────────────────────────────────────────────────────────
function nekoEpisodeUrl(slug) {
  return `${NEKO_BASE_URL}/${slug}/`;
}

function nekoAnimeUrl(slug) {
  return `${NEKO_BASE_URL}/hentai/${slug}/`;
}

function nekoTerbaruUrl(page = 1) {
  if (page <= 1) return `${NEKO_BASE_URL}/category/hentai/`;
  return `${NEKO_BASE_URL}/category/hentai/page/${page}/`;
}

function nekoSearchUrl(query, page = 1) {
  const encoded = encodeURIComponent(query).replace(/%20/g, "+");
  if (page <= 1) return `${NEKO_BASE_URL}/search/${encoded}`; // NO trailing slash for page 1
  return `${NEKO_BASE_URL}/search/${encoded}/page/${page}/`; // MUST have trailing slash for page > 1
}

function nekoSlug(href = "") {
  if (!href) return "";
  return href.replace(/\/$/, "").split("/").filter(Boolean).pop() || "";
}

// ─────────────────────────────────────────────────────────────────────────────
// ANIMEID SCRAPERS
// ─────────────────────────────────────────────────────────────────────────────
async function scrapeNontonAnimeOngoing() {
  try {
    const res = await fetchRetry(`${ANIMEID_BASE_URL}/ongoing-list/`);
    const $ = cheerio.load(res.data);
    const items = [];
    $(".gacha-grid .gacha-card").each((i, el) => {
      const href = $(el).attr("href") || "";
      items.push({
        title: $(el).find(".info-panel .title").text().trim(),
        thumbnail: $(el).find(".image-area img").attr("src") || "",
        slug: extractSlug(href),
        rarity: ($(el).attr("class") || "").match(/rarity-(\d+)/)?.[1] || null,
        isHot: $(el).find(".hot-tag").length > 0,
        currentEpisode: parseInt($(el).find(".current-ep").text()) || null,
        totalEpisode:
          $(el).find(".total-ep").text() === "?"
            ? null
            : parseInt($(el).find(".total-ep").text()) || null,
      });
    });
    return {
      success: true,
      season: {
        name: $(".as-season-name").text().trim(),
        progress: $(".as-season-percentage").text().trim(),
      },
      total: items.length,
      data: items,
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape: " + err.message };
  }
}

async function scrapeNontonAnimeDetail(url) {
  try {
    const res = await fetchRetry(url);
    const $ = cheerio.load(res.data);
    const article = $("article");

    const genres = [];
    article.find(".anime-card__genres .genre-tag").each((i, el) => {
      genres.push({
        name: $(el).text().trim(),
        slug: extractSlug($(el).attr("href")),
      });
    });

    const details = {};
    article.find(".details-list li").each((i, el) => {
      const label = $(el).find(".detail-label").text().replace(":", "").trim();
      if (!label || $(el).hasClass("detail-separator")) return;
      const value = $(el).clone().children(".detail-label").remove().end().text().trim();
      if (label && value) details[label] = value;
    });

    const episodeList = [];
    const firstEpEl = article.find(".meta-episode-item.first a");
    const lastEpEl = article.find(".meta-episode-item.last a");

    let slugPattern = extractSlug(url);
    let totalEpisodes = 1;

    if (lastEpEl.length) {
      const lastSlug = extractSlug(lastEpEl.attr("href") || "");
      const match = lastSlug.match(/(.+?)(?:-s\d+-|-episode-|ep-)(\d+)$/);
      if (match) {
        slugPattern = match[1];
        totalEpisodes = parseInt(match[2]);
      }
    }

    article.find(".episode-list-items .episode-item").each((i, el) => {
      const slug = extractSlug($(el).attr("href") || "");
      const epNum = parseInt(slug.match(/(\d+)$/)?.[1] || 0);
      if (epNum > 0 && epNum <= totalEpisodes) {
        episodeList[epNum - 1] = {
          title: $(el).find(".ep-title").text().trim(),
          date: $(el).find(".ep-date").text().trim(),
          slug,
          source: "html",
        };
      }
    });

    if (firstEpEl.length) {
      const slug = extractSlug(firstEpEl.attr("href") || "");
      const epNum = parseInt(slug.match(/(\d+)$/)?.[1] || 1);
      if (epNum > 0 && epNum <= totalEpisodes) {
        episodeList[epNum - 1] = {
          title: firstEpEl.clone().children(".ep-label, .watched-status").remove().end().text().trim(),
          date: "",
          slug,
          source: "meta",
        };
      }
    }

    if (lastEpEl.length) {
      const slug = extractSlug(lastEpEl.attr("href") || "");
      const epNum = parseInt(slug.match(/(\d+)$/)?.[1] || totalEpisodes);
      if (epNum > 0 && epNum <= totalEpisodes) {
        episodeList[epNum - 1] = {
          title: lastEpEl.clone().children(".ep-label, .watched-status").remove().end().text().trim(),
          date: "",
          slug,
          source: "meta",
        };
      }
    }

    for (let i = 1; i <= totalEpisodes; i++) {
      if (!episodeList[i - 1]) {
        episodeList[i - 1] = {
          title: `Episode ${i}`,
          date: "",
          slug: `${slugPattern}-episode-${i}`,
          isGuessed: true,
          source: "hardcode",
        };
      }
    }

    const cleanEpisodeList = episodeList.slice(0, totalEpisodes).filter(Boolean);

    return {
      success: true,
      data: {
        title: article.find(".entry-title").text().trim(),
        thumbnail: article.find(".anime-card__sidebar img").attr("src") || "",
        score: article.find(".anime-card__score .value").text().trim(),
        type: article.find(".anime-card__score .type").text().trim(),
        trailerUrl: article.find("a.trailerbutton").attr("href") || "",
        details,
        genres,
        synopsis: article.find(".synopsis-prose").text().trim(),
        status: article.find(".info-item.status-airing, .info-item.status-finished").text().trim(),
        episodes: article.find(".anime-card__quick-info .info-item").eq(1).text().trim(),
        duration: article.find(".anime-card__quick-info .info-item").eq(2).text().trim(),
        season: {
          name: article.find(".info-item.season a").text().trim(),
          slug: extractSlug(article.find(".info-item.season a").attr("href") || ""),
        },
        firstEpisode: {
          label: firstEpEl.find(".ep-label").text().trim(),
          title: firstEpEl.clone().children(".ep-label, .watched-status").remove().end().text().trim(),
          slug: extractSlug(firstEpEl.attr("href") || ""),
        },
        lastEpisode: {
          label: lastEpEl.find(".ep-label").text().trim(),
          title: lastEpEl.clone().children(".ep-label, .watched-status").remove().end().text().trim(),
          slug: extractSlug(lastEpEl.attr("href") || ""),
        },
        episodeList: cleanEpisodeList.reverse(),
      },
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape: " + err.message };
  }
}

async function scrapeNontonAnimeEpisode(url) {
  try {
    const res = await fetchRetry(url);
    const cookies = res.headers["set-cookie"]?.map((c) => c.split(";")[0]).join("; ") || "";
    const $ = cheerio.load(res.data);

    let nonce = "", ajaxUrl = "";
    const scriptSrc = $("#ajax_video-js-extra").attr("src") || "";
    if (scriptSrc.includes("base64,")) {
      const decoded = Buffer.from(scriptSrc.split("base64,")[1], "base64").toString("utf-8");
      nonce = decoded.match(/"nonce":"(.*?)"/)?.[1] || "";
      ajaxUrl = decoded.match(/"url":"(.*?)"/)?.[1] || "";
    }

    const servers = [];
    $(".serverplayer").each((i, el) => {
      servers.push({
        name: $(el).text().trim(),
        post: $(el).attr("data-post"),
        nume: $(el).attr("data-nume"),
        type: $(el).attr("data-type"),
      });
    });

    const defaultIframe = $("#videoku iframe").attr("src") || "";
    const activeIndex = $(".serverplayer.current1").index();

    async function getPlayer({ post, nume, type }) {
      try {
        const params = new URLSearchParams();
        params.append("action", "player_ajax");
        params.append("nonce", nonce);
        params.append("serverName", type.toLowerCase());
        params.append("nume", nume);
        params.append("post", post);
        
        const headers = {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "User-Agent": randomUA(),
          Origin: ANIMEID_BASE_URL,
          Referer: url,
          "X-Requested-With": "XMLHttpRequest",
          Cookie: cookies,
        };

        let response;
        try {
          response = await axios.post(ajaxUrl, params, {
            timeout: 6000,
            headers,
          });
        } catch (postErr) {
          if (postErr.response?.status === 403 && ANIMEID_PROXY_URL) {
            console.log(`⚠️ Direct getPlayer 403 Forbidden. Trying proxy for: ${ajaxUrl}`);
            const proxiedUrl = `${ANIMEID_PROXY_URL}${encodeURIComponent(ajaxUrl)}`;
            response = await axios.post(proxiedUrl, params, {
              timeout: 8000,
              headers,
            });
          } else {
            throw postErr;
          }
        }
        return cheerio.load(response.data)("iframe").attr("src") || "";
      } catch (err) {
        console.error("getPlayer error:", err.message);
        return "";
      }
    }

    const players = await Promise.all(
      servers.map(async (srv, i) => ({
        name: srv.name,
        iframe: i === activeIndex && defaultIframe ? defaultIframe : await getPlayer(srv),
      }))
    );

    const downloads = [];
    $("#download_area .listlink a").each((i, el) => {
      downloads.push({ name: $(el).text().trim(), url: $(el).attr("href") });
    });

    const slugFromAnimeid = (href) =>
      href ? href.replace(ANIMEID_BASE_URL, "").replace(/\//g, "") : "";

    const prevEl = $("#navigation-episode .nvs").eq(0);
    const nextEl = $("#navigation-episode .nvs").eq(2);
    const allEpisodeHref = $("#navigation-episode .nvsc a").attr("href") || "";

    return {
      success: true,
      data: {
        entryTitle: $(".entry-title").text().trim(),
        author: $(".entry-author b").text().trim(),
        date: {
          raw: $("time.updated").attr("datetime") || "",
          formatted: $("time.updated").text().trim(),
        },
        title: $(".name").text().trim() || $(".entry-title").text().trim(),
        thumbnail: $(".featuredimgs img").attr("src") || "",
        players,
        downloads,
        prev: slugFromAnimeid(prevEl.find(".dashicons-dismiss").length ? "" : prevEl.find("a").attr("href") || ""),
        allEpisode: allEpisodeHref ? allEpisodeHref.replace(/\/$/, "").split("/").filter(Boolean).pop() : "",
        next: slugFromAnimeid(nextEl.find(".dashicons-dismiss").length ? "" : nextEl.find("a").attr("href") || ""),
      },
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape: " + err.message };
  }
}

async function scrapeNontonAnimeTerbaru() {
  try {
    const res = await fetchRetry(`${ANIMEID_BASE_URL}/`);
    const $ = cheerio.load(res.data);
    const items = [];
    $("#postbaru .misha_posts_wrap article.animeseries").each((i, el) => {
      const anchor = $(el).find("a").first();
      const href = anchor.attr("href") || "";
      const slug = href.replace(/\/$/, "").split("/").filter(Boolean).pop();
      const epText = $(el).find("span.types.episodes").text().trim();
      items.push({
        title: $(el).find("h3.entry-title span").text().trim(),
        thumbnail: $(el).find("img").attr("src") || "",
        slug,
        latestEpisode: parseInt(epText.replace(/\D/g, "")) || null,
        url: href,
      });
    });
    return { success: true, total: items.length, data: items };
  } catch (err) {
    return { success: false, message: "Gagal scrape terbaru: " + err.message };
  }
}

async function scrapeNontonAnimeJadwal() {
  try {
    const res = await fetchRetry(`${ANIMEID_BASE_URL}/jadwal-rilis/`);
    const $ = cheerio.load(res.data);
    const HARI = ["senin", "selasa", "rabu", "kamis", "jumat", "sabtu", "minggu"];
    const jadwal = {};
    HARI.forEach((hari) => {
      const items = [];
      $(`#${hari} .as-anime-card`).each((i, el) => {
        const href = $(el).attr("href") || "";
        const slug = href.replace(/\/$/, "").split("/").filter(Boolean).pop();
        const status = $(el).attr("data-status") || "on-schedule";
        const isDelayed = status === "delayed";
        const releaseTime = isDelayed
          ? $(el).find(".as-delay-details").text().replace("Info:", "").trim()
          : $(el).find(".as-release-time").text().replace("🕒", "").trim();
        const rating = $(el).find(".as-rating").clone().children(".icon").remove().end().text().trim();
        const type = $(el).find(".as-type").clone().children(".icon").remove().end().text().trim();
        const episodes = $(el).find(".as-episodes").clone().children(".icon").remove().end().text().trim();
        items.push({
          title: $(el).find(".as-anime-title").text().trim(),
          thumbnail: $(el).find("img").attr("src") || "",
          slug, status, rating, type, episodes, releaseTime,
        });
      });
      jadwal[hari] = items;
    });
    const activeDay = $(".as-tab-link.active").attr("data-tab") || "senin";
    return { success: true, activeDay, data: jadwal };
  } catch (err) {
    return { success: false, message: "Gagal scrape jadwal: " + err.message };
  }
}

async function scrapeNontonAnimeSearchPaged(query, page = 1) {
  try {
    const encodedQuery = encodeURIComponent(query);
    const pagePath = page > 1 ? `/page/${page}` : "";
    const url = `${ANIMEID_BASE_URL}${pagePath}/?s=${encodedQuery}`;
    const res = await fetchRetry(url);
    const $ = cheerio.load(res.data);
    const items = [];
    $(".as-anime-grid .as-anime-card").each((i, el) => {
      const href = $(el).attr("href") || "";
      const slug = href.replace(/\/$/, "").split("/").filter(Boolean).pop();
      let thumbnail = $(el).find("img").attr("src") || "";
      if (!thumbnail) {
        const style = $(el).attr("style") || "";
        const match = style.match(/url\(['"]?(.*?)['"]?\)/);
        thumbnail = match ? match[1] : "";
      }
      const rating = $(el).find(".as-rating").clone().children(".icon").remove().end().text().trim();
      const type = $(el).find(".as-type").clone().children(".icon").remove().end().text().trim();
      const season = $(el).find(".as-season").clone().children(".icon").remove().end().text().trim();
      const genres = [];
      $(el).find(".as-genres .as-genre-tag").each((j, genreEl) => {
        genres.push($(genreEl).text().trim());
      });
      items.push({
        title: $(el).find(".as-anime-title").text().trim(),
        thumbnail, slug, url: href,
        rating: rating || null,
        type: type || null,
        season: season || null,
        synopsis: $(el).find(".as-synopsis").text().trim(),
        genres,
      });
    });
    const currentPage = $(".wp-pagenavi .current").text().trim();
    const hasNext = $(".wp-pagenavi .nextpostslink").length > 0;
    const hasPrev = $(".wp-pagenavi .prevpostslink").length > 0;
    const totalPagesText = $(".wp-pagenavi .pages").text().trim();
    const totalMatch = totalPagesText.match(/dari\s+(\d+)/);
    const totalPages = totalMatch ? parseInt(totalMatch[1]) : 1;
    return {
      success: true, query,
      page: parseInt(currentPage) || page,
      totalPages, totalResults: items.length,
      hasNext, hasPrev, data: items,
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape search: " + err.message };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// NEKOPOI SCRAPERS
// ─────────────────────────────────────────────────────────────────────────────
async function scrapeNekopoiTerbaru(url) {
  try {
    const html = await fetchHtml(url);
    const $ = cheerio.load(html);
    const currentPage = parseInt($(".page-numbers.current").text().trim()) || 1;
    const lastPageEl = $(".page-numbers:not(.next):not(.prev):not(.dots)").last();
    const totalPages = parseInt(lastPageEl.text().trim()) || 1;
    const hasNext = $("a.next.page-numbers").length > 0;
    const hasPrev = $("a.prev.page-numbers").length > 0;
    const items = [];
    $(".nk-search-results ul li").each((_, el) => {
      const a = $(el).find("a.nk-search-item");
      const href = a.attr("href") || "";
      const slug = nekoSlug(href);
      const thumbStyle = a.find(".nk-search-thumb").attr("style") || "";
      const thumbMatch = thumbStyle.match(/url\(['"]?(.*?)['"]?\)/);
      const thumbnail = thumbMatch ? thumbMatch[1] : "";
      const title = a.find("h2").text().trim();
      const desc = a.find(".nk-search-desc").text().trim();
      const epMatch = title.match(/episode\s+(\d+)/i);
      const latestEpisode = epMatch ? parseInt(epMatch[1]) : null;
      const tagMatch = title.match(/^\[([^\]]+)\]/);
      const tag = tagMatch ? tagMatch[1] : "";
      items.push({ title, tag, thumbnail, slug, latestEpisode, desc, url: href });
    });
    return {
      success: true,
      total: items.length,
      pagination: { currentPage, totalPages, hasNext, hasPrev,
        nextPage: hasNext ? currentPage + 1 : null,
        prevPage: hasPrev ? currentPage - 1 : null,
      },
      data: items,
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape terbaru: " + err.message };
  }
}

async function scrapeNekopoiSearch(query, page = 1, debugMode = false) {
  try {
    const urls = [nekoSearchUrl(query, page)];
    let $;
    let items = [];
    const errors = [];
    const debug = {
      requestedPage: page,
      discoveredUrl: null,
      urls: [],
      candidates: [],
      errors,
    };

    const parseItems = ($doc) => {
      const results = [];
      $doc("#nk-content .nk-search-results a.nk-search-item, .nk-main-content .nk-search-results a.nk-search-item, a.nk-search-item").each((_, el) => {
        const a = $doc(el);
        const href = a.attr("href") || "";
        const slug = nekoSlug(href);
        const thumbStyle = a.find(".nk-search-thumb").attr("style") || "";
        const thumbMatch = thumbStyle.match(/url\(['"]?(.*?)['"]?\)/);
        const thumbnail = thumbMatch ? thumbMatch[1] : a.find("img").first().attr("src") || "";
        const title = a.find("h2, .entry-title, .title").first().text().trim();
        const desc = a.find(".nk-search-desc, p").first().text().trim();
        const tagMatch = title.match(/^\[([^\]]+)\]/);
        const tag = tagMatch ? tagMatch[1] : "";
        const epMatch = title.match(/episode\s+(\d+)/i);
        const latestEpisode = epMatch ? parseInt(epMatch[1]) : null;

        if (href || title) {
          results.push({ title, tag, thumbnail, slug, latestEpisode, desc, url: href });
        }
      });
      return results;
    };

    const parseCurrentPage = ($doc) => (
      parseInt($doc("nav.navigation.pagination .page-numbers.current").first().text().trim()) ||
      parseInt($doc(".nav-links .page-numbers.current").first().text().trim()) ||
      parseInt($doc(".page-numbers.current").first().text().trim()) ||
      page
    );

    if (page > 1) {
      try {
        const firstPageHtmls = await fetchHtmlVariants(nekoSearchUrl(query, 1));
        for (const { html } of firstPageHtmls) {
          const firstPage$ = cheerio.load(html);
          const discoveredUrl = firstPage$("nav.navigation.pagination .page-numbers, .nav-links .page-numbers")
            .filter((_, el) => firstPage$(el).text().trim() === String(page))
            .first()
            .attr("href");

          if (discoveredUrl) {
            debug.discoveredUrl = discoveredUrl;
            urls.unshift(discoveredUrl);
            break;
          }
        }
      } catch (err) {
        errors.push(shortErr(err));
      }

    }

    const uniqueUrls = [...new Set(urls)];
    debug.urls = uniqueUrls;

    for (const url of uniqueUrls) {
      try {
        const htmls = await fetchHtmlVariants(url);

        for (const { label, html } of htmls) {
          const candidate$ = cheerio.load(html);
          const candidateItems = parseItems(candidate$);
          const candidatePage = parseCurrentPage(candidate$);
          const pageTitle = candidate$("title").first().text().trim() || null;
          const isBlockedPage = /internet baik/i.test(pageTitle || "");
          const pager = candidate$("nav.navigation.pagination .nav-links").first().length
            ? candidate$("nav.navigation.pagination .nav-links").first()
            : candidate$(".nav-links").first();

          debug.candidates.push({
            url,
            fetcher: label,
            htmlLength: html.length,
            itemCount: candidateItems.length,
            currentPage: candidatePage,
            totalPages: parseInt(pager.find(".page-numbers:not(.next):not(.prev):not(.dots)").last().text().trim()) || null,
            hasSearchResultsWrap: candidate$(".nk-search-results").length > 0,
            hasMainContent: candidate$(".nk-main-content").length > 0,
            firstTitle: candidateItems[0]?.title || null,
            firstHref: candidateItems[0]?.url || null,
            pageTitle,
            isBlockedPage,
          });

          if (isBlockedPage) {
            errors.push(`${label}:blocked:${pageTitle}`);
            continue;
          }

          if (!$) {
            $ = candidate$;
          }

          if (candidateItems.length > 0 && (items.length === 0 || candidatePage === page)) {
            $ = candidate$;
            items = candidateItems;
          }

          if (items.length > 0 && candidatePage === page) break;
        }

        if (items.length > 0 && parseCurrentPage($) === page) break;
      } catch (err) {
        errors.push(shortErr(err));
      }
    }

    if (!$ && errors.length) {
      const errorMsg = errors.join(" | ");
      if (errorMsg.includes("403") || errorMsg.includes("404")) {
        const resultObj = {
          success: true, query,
          pagination: { currentPage: page, totalPages: 1, hasNext: false, hasPrev: false, nextPage: null, prevPage: null },
          total: 0, data: [],
        };
        if (debugMode) resultObj.debug = debug;
        return resultObj;
      }
      throw new Error(errorMsg);
    }
    if (!$) throw new Error("Tidak ada HTML Nekopoi valid yang bisa diparse");

    const currentPage = parseCurrentPage($);
    const pager = $("nav.navigation.pagination .nav-links").first().length
      ? $("nav.navigation.pagination .nav-links").first()
      : $(".nav-links").first();
    const lastPageEl = pager.find(".page-numbers:not(.next):not(.prev):not(.dots)").last();
    const totalPages = Math.max(parseInt(lastPageEl.text().trim()) || currentPage || 1, currentPage || 1);
    const hasNext = pager.find("a.next.page-numbers").length > 0;
    const hasPrev = pager.find("a.prev.page-numbers").length > 0 || page > 1;
    const result = {
      success: true, query,
      pagination: { currentPage, totalPages, hasNext, hasPrev,
        nextPage: hasNext ? currentPage + 1 : null,
        prevPage: hasPrev ? currentPage - 1 : null,
      },
      total: items.length, data: items,
    };
    if (debugMode) result.debug = debug;
    return result;
  } catch (err) {
    return { success: false, message: "Gagal scrape search: " + err.message };
  }
}

async function scrapeNekopoiEpisode(url) {
  try {
    const html = await fetchHtml(url);
    const $ = cheerio.load(html);
    const players = [];
    $("#nk-player-tabs a").each((i, tabEl) => {
      const tabId = $(tabEl).attr("href");
      if (!tabId || tabId === "#") return;
      const frameId = tabId.replace("#", "");
      const iframe = $(`#${frameId} iframe`);
      const src = iframe.attr("src") || "";
      if (src) {
        let label = $(tabEl).text().trim();
        if (src.includes("streampoi.com")) {
          label = "Ryu-lokal";
        }
        players.push({ label, src });
      }
    });

    // Urutkan player berdasarkan host yang benar-benar bisa diputar di dalam
    // situs. playmogo mengirim `X-Frame-Options: SAMEORIGIN` dan menolak
    // request server (403), jadi tidak mungkin di-embed — tandai `external`
    // supaya frontend menampilkan tombol "buka di tab baru", bukan iframe mati.
    const HOST_RULES = [
      { match: "streamasia.live", rank: 0, label: "Ryu-lokal (bebas iklan)" },
      { match: "my3cloud.com", rank: 1, label: null },
      { match: "streampoi.com", rank: 2, label: "Ryu-lokal" },
      { match: "playmogo.com", rank: 9, label: "PlayMogo (tab baru)", external: true },
    ];
    for (const p of players) {
      const rule = HOST_RULES.find((r) => p.src.includes(r.match));
      p.rank = rule ? rule.rank : 5;
      if (rule?.label) p.label = rule.label;
      if (rule?.external) p.external = true;
    }
    players.sort((a, b) => a.rank - b.rank);
    for (const p of players) delete p.rank;
    const downloads = [];
    $(".nk-download-box .nk-download-row").each((_, row) => {
      const quality = $(row).find(".nk-download-name").text().trim();
      const links = [];
      $(row).find(".nk-download-links a").each((_, a) => {
        links.push({ label: $(a).text().trim(), href: $(a).attr("href") || "" });
      });
      if (quality || links.length) downloads.push({ quality, links });
    });
    const prevEl = $(".nk-episode-nav .nav-previous, .nav-previous").first();
    const nextEl = $(".nk-episode-nav .nav-next, .nav-next").first();
    const allEpisodeHref = $("a.nk-player-series").attr("href") || "";
    const thumbnail = $(".nk-featured-img img").attr("src") || $("meta[property='og:image']").attr("content") || "";
    const entryTitle = $(".nk-post-header h1").text().trim();
    const dateMeta = $(".nk-post-header-meta span").eq(1).text().trim();
    const synopsis = $(".konten p").first().text().trim();
    const genreRaw = $(".konten p:contains('Genre')").text().replace("Genre :", "").trim();
    const genres = genreRaw ? genreRaw.split(",").map((g) => g.trim()).filter(Boolean) : [];
    const producer = $(".konten p:contains('Producers')").text().replace("Producers :", "").trim();
    const duration = $(".konten p:contains('Duration')").text().replace("Duration :", "").trim();
    const size = $(".konten p:contains('Size')").text().replace("Size :", "").trim();
    return {
      success: true,
      data: {
        entryTitle, title: entryTitle, thumbnail,
        date: { raw: dateMeta, formatted: dateMeta },
        author: "", synopsis, genres, producer, duration, size, players, downloads,
        prev: (() => {
          const hasDismiss = prevEl.find(".dashicons-dismiss").length > 0;
          return nekoSlug(hasDismiss ? "" : prevEl.find("a").attr("href") || "");
        })(),
        next: (() => {
          const hasDismiss = nextEl.find(".dashicons-dismiss").length > 0;
          return nekoSlug(hasDismiss ? "" : nextEl.find("a").attr("href") || "");
        })(),
        allEpisode: allEpisodeHref ? allEpisodeHref.replace(/\/$/, "").split("/").filter(Boolean).pop() : "",
      },
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape episode: " + err.message };
  }
}

async function scrapeNekopoiDetail(url) {
  try {
    const html = await fetchHtml(url);
    const $ = cheerio.load(html);
    const posterStyle = $(".nk-series-poster").attr("style") || "";
    const posterMatch = posterStyle.match(/url\(['"]?(.*?)['"]?\)/);
    const thumbnail = posterMatch ? posterMatch[1] : "";
    const title = $(".nk-series-info h2").clone().children().remove().end().text().trim().replace(/^Unduh\s+[""]|[""].*$/g, "").trim();
    const synopsis = $(".nk-series-synopsis p").text().trim();
    const meta = {};
    $(".nk-series-meta-list ul li").each((_, el) => {
      const key = $(el).find("b").text().trim().replace(":", "").toLowerCase();
      const val = $(el).clone().children("b").remove().end().text().trim().replace(/^:\s*/, "");
      if (key) meta[key] = val;
    });
    const genres = [];
    $(".nk-series-meta-list ul li").filter((_, el) => {
      return $(el).find("b").text().toLowerCase().includes("genre");
    }).find("a").each((_, a) => {
      genres.push({ name: $(a).text().trim(), slug: nekoSlug($(a).attr("href") || "") });
    });
    const latestEpisodeLabel = $(".latestepisode").text().trim();
    const latestEpisodeHref = $(".latestnow a").attr("href") || "";
    const episodeList = [];
    $(".nk-episode-grid ul li").each((_, el) => {
      const a = $(el).find("a.nk-episode-card");
      const href = a.attr("href") || "";
      const thumbStyle = a.find(".nk-episode-card-thumb").attr("style") || "";
      const thumbMatch = thumbStyle.match(/url\(['"]?(.*?)['"]?\)/);
      const thumb = thumbMatch ? thumbMatch[1] : "";
      episodeList.push({
        slug: nekoSlug(href),
        label: a.find(".nk-episode-badge").text().trim(),
        title: a.find(".nk-episode-card-title").text().trim(),
        date: a.find(".nk-episode-card-date").text().trim(),
        thumbnail: thumb, href,
      });
    });
    const firstEpisode = episodeList[episodeList.length - 1] || null;
    const lastEpisode = episodeList[0] || null;
    return {
      success: true,
      data: {
        title, thumbnail,
        japaneseTitle: meta["judul jepang"] || "",
        type: meta["jenis"] || "",
        totalEpisodes: meta["episode"] || "",
        status: meta["status"] || "",
        aired: meta["tayang"] || "",
        producer: meta["produser"] || "",
        duration: meta["durasi"] || "",
        score: meta["skor"] || "",
        genres, synopsis,
        latestEpisode: { label: latestEpisodeLabel, slug: nekoSlug(latestEpisodeHref), href: latestEpisodeHref },
        firstEpisode, lastEpisode, episodeList,
      },
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape detail: " + err.message };
  }
}
// ─────────────────────────────────────────────────────────────────────────────
// ANICHIN CONFIG
// ─────────────────────────────────────────────────────────────────────────────
const ANICHIN_BASE_URL = "https://anichin.moe";
// Domain cadangan: anichin.cafe sudah mati (redirect loop HTTPS->HTTP).
// Daftar mirror diambil dari halaman resmi anichin.site.
const ANICHIN_MIRRORS = [
  "https://anichin.moe",
  "https://anichin.my.id",
  "https://anichin.vip",
  "https://anichin.top",
];

const axiosAnichin = axios.create({
  timeout: 20000,
  maxRedirects: 3,
  headers: {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
    "Accept-Encoding": "gzip, deflate, br",
    Connection: "keep-alive",
    "Upgrade-Insecure-Requests": "1",
  },
});
 
async function fetchAnichin(url, retries = 2) {
  try {
    return await axiosAnichin.get(url, {
      headers: {
        "User-Agent": randomUA(),
        Referer: ANICHIN_BASE_URL + "/",
      },
    });
  } catch (err) {
    if (retries <= 0) throw err;
    const delay = err.response?.status === 403 ? 1500 : 500;
    console.log(`🔁 Anichin Retry (${retries} left) [${err.response?.status || err.code}]: ${url}`);
    await sleep(delay);
    return fetchAnichin(url, retries - 1);
  }
}

// Failover: kalau base utama mati/redirect loop, coba mirror lain & ingat yang berhasil.
let activeAnichinBase = ANICHIN_BASE_URL;

async function fetchAnichinUrl(path) {
  const candidates = [activeAnichinBase, ...ANICHIN_MIRRORS.filter((m) => m !== activeAnichinBase)];
  let lastError;
  for (const base of candidates) {
    const url = `${base}${path}`;
    try {
      const res = await axiosAnichin.get(url, {
        headers: { "User-Agent": randomUA(), Referer: `${base}/` },
      });
      if (base !== activeAnichinBase) {
        console.log(`✅ Anichin failover ke ${base}`);
        activeAnichinBase = base;
      }
      return { res, base };
    } catch (error) {
      lastError = error;
      console.log(`⚠️ Anichin ${base} gagal [${error.response?.status || error.code}], coba mirror berikutnya`);
    }
  }
  throw lastError;
}

// Thumbnail anichin di-scrape sebagai path relatif (mis. "/wp-content/uploads/..").
// Kalau dibiarkan relatif, browser resolve ke origin ryukomik sendiri -> gambar pecah.
// Helper ini mengubahnya jadi URL absolut memakai mirror yang sedang aktif.
function absoluteAnichinUrl(src, base = activeAnichinBase) {
  if (!src) return "";
  const clean = String(src).trim();
  if (!clean) return "";
  if (/^https?:\/\//i.test(clean)) return clean;
  if (clean.startsWith("//")) return `https:${clean}`;
  return `${base}${clean.startsWith("/") ? "" : "/"}${clean}`;
}
 
// ─────────────────────────────────────────────────────────────────────────────
// ANICHIN SCRAPER - TERBARU (Latest Release only)
// Semua page (1, 2, 3, dst) selalu render hothome + latesthome
// Fix: SELALU pakai .releases.latesthome sebagai container anchor
// ─────────────────────────────────────────────────────────────────────────────
// URL Anichin untuk seri memakai /anime/<slug-seri>/, sedangkan item daftar
// ("terbaru") menautkan ke episode: <slug-seri>-episode-13-subtitle-indonesia.
// Detail yang dipanggil dengan slug episode dulu diterima sebagai halaman seri
// (punya entry-title + infox) sehingga episodeList selalu kosong.
function anichinSeriesSlug(slug) {
  return String(slug || "")
    .trim()
    .replace(/\/$/, "")
    .replace(/-episode-\d+.*$/i, "");
}

async function scrapeAnichinTerbaru(page = 1) {
  try {
    const path = page <= 1 ? "/" : `/page/${page}/`;

    const { res } = await fetchAnichinUrl(path);
    const $ = cheerio.load(res.data);
 
    // Selalu ambil dari .releases.latesthome — ada di semua page
    // Ini memastikan popular (hothome) tidak ikut masuk
    const container = $(".bixbox .releases.latesthome").closest(".bixbox");
 
    const items = [];
    container.find("article.bs").each((i, el) => {
      const anchor = $(el).find(".bsx > a");
      const href = anchor.attr("href") || "";
      const slug = href.replace(/\/$/, "").split("/").filter(Boolean).pop() || "";
 
      const thumbnail = absoluteAnichinUrl(
        anchor.find("img").attr("src") ||
          anchor.find("img").attr("data-src") ||
          ""
      );
 
      // Judul seri (buang h2 dari .tt)
      const title = $(el)
        .find(".bsx .tt")
        .clone()
        .children("h2")
        .remove()
        .end()
        .text()
        .trim();
 
      // Judul episode lengkap
      const episodeTitle = $(el).find("h2[itemprop='headline']").text().trim();
 
      // Tipe: Donghua / Movie / ONA / dll
      const type = anchor.find(".typez").text().trim();
 
      // Label episode: "Ep 04" / "Ep 59 END" / "Movie"
      const episodeLabel = anchor.find(".bt .epx").text().trim();
      const epMatch = episodeLabel.match(/(\d+)/);
      const episode = epMatch ? parseInt(epMatch[1]) : null;
      const isEnd = /end/i.test(episodeLabel);
      const isMovie = /movie/i.test(type);
 
      // Sub / Dub
      const subDub = anchor.find(".bt .sb").text().trim();
 
      // Status: "Completed" atau "Ongoing"
      const statusBadge = anchor.find(".limit .status").text().trim();
      const status = statusBadge || "Ongoing";
 
      items.push({
        title,
        episodeTitle,
        slug,
        series_slug: anichinSeriesSlug(slug),
        url: href,
        thumbnail,
        type,
        episode,
        episodeLabel,
        isEnd,
        isMovie,
        subDub,
        status,
      });
    });
 
    // Pagination — ambil dari .hpage dalam container latesthome
    const hasNext = container.find(".hpage a.r").length > 0;
    const hasPrev = container.find(".hpage a.l").length > 0;
 
    return {
      success: true,
      page,
      hasNext,
      hasPrev,
      nextPage: hasNext ? page + 1 : null,
      prevPage: hasPrev ? page - 1 : null,
      total: items.length,
      data: items,
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape anichin terbaru: " + err.message };
  }
}

async function scrapeAnichinEpisode(slug) {
  try {
    const { res } = await fetchAnichinUrl(`/${slug}/`);
    const $ = cheerio.load(res.data);
 
    // ── THUMBNAIL ─────────────────────────────────────────────────────────
    const thumbnail = absoluteAnichinUrl($(".megavid .tb img").attr("src") || "");
 
    // ── JUDUL EPISODE ─────────────────────────────────────────────────────
    const episodeTitle = $("h1.entry-title").text().trim();
 
    // ── META (type, subDub, tanggal, author, seri) ────────────────────────
    const type = $(".megavid .epx").clone().children(".lg").remove().end().text().trim();
    const subDub = $(".megavid .epx .lg").text().trim();
    const releasedOn = $(".megavid .updated").text().trim();
    const author = $(".megavid .fn a").text().trim();
    const seriesTitle = $(".megavid .year a[href*='/seri/']").text().trim();
    const seriesSlug = ($(".megavid .year a[href*='/seri/']").attr("href") || "")
      .replace(/\/$/, "").split("/").filter(Boolean).pop();
 
    // ── PLAYERS (dari select option, decode base64) ────────────────────────
    const players = [];
    $("select.mirror option").each((i, el) => {
      const val = $(el).attr("value") || "";
      const label = $(el).text().trim();
      if (!val || !label || label === "Select Video Server") return;
 
      let iframeSrc = "";
      try {
        const decoded = Buffer.from(val, "base64").toString("utf-8");
        const srcMatch = decoded.match(/src="([^"]+)"/);
        iframeSrc = srcMatch ? srcMatch[1] : "";
      } catch (e) {
        iframeSrc = "";
      }
 
      players.push({
        label,
        index: parseInt($(el).attr("data-index")) || i + 1,
        iframe: iframeSrc,
      });
    });
 
    // Tambah player aktif dari embed_holder (bisa beda dengan option pertama)
    const activeIframe = $("#pembed iframe").attr("src") || "";
 
    // ── NAVIGASI EPISODE ──────────────────────────────────────────────────
    const navEls = $(".naveps.bignav .nvs");
 
    // Prev: nvs pertama (bukan nvsc), cek apakah ada <a> atau <span class="nolink">
    const prevEl = navEls.eq(0);
    const prevHref = prevEl.find("a").attr("href") || "";
    const prev = prevHref
      ? prevHref.replace(/\/$/, "").split("/").filter(Boolean).pop()
      : null;
 
    // All episodes: nvsc
    const allEpisodeHref = $(".naveps.bignav .nvsc a").attr("href") || "";
    const allEpisodeSlug = allEpisodeHref
      ? allEpisodeHref.replace(/\/$/, "").split("/").filter(Boolean).pop()
      : null;
 
    // Next: nvs terakhir
    const nextEl = navEls.eq(2);
    const nextHref = nextEl.find("a").attr("href") || "";
    const next = nextHref
      ? nextHref.replace(/\/$/, "").split("/").filter(Boolean).pop()
      : null;
 
    // ── DOWNLOAD LINKS ────────────────────────────────────────────────────
    // Struktur: .soraddlx > .soraurlx (berisi strong kualitas + link-link)
    const downloads = [];
    $(".soraddlx .soraurlx").each((i, el) => {
      const quality = $(el).find("strong").text().trim();
      const links = [];
      $(el).find("a").each((j, a) => {
        links.push({
          label: $(a).text().trim(),
          url: $(a).attr("href") || "",
        });
      });
      if (quality) downloads.push({ quality, links });
    });
 
    // ── INFO SERI (dari .single-info) ─────────────────────────────────────
    const seriesInfo = {};
    $(".single-info .spe span").each((i, el) => {
      const text = $(el).text().trim();
      const colonIdx = text.indexOf(":");
      if (colonIdx === -1) return;
      const key = text.slice(0, colonIdx).trim().toLowerCase();
      const val = $(el).clone().children("b").remove().end().text().replace(/^:\s*/, "").trim();
      seriesInfo[key] = val;
    });
 
    const rating = $(".single-info .rating strong").text().replace("Rating", "").trim();
 
    const genres = [];
    $(".single-info .genxed a").each((i, el) => {
      genres.push({
        name: $(el).text().trim(),
        slug: ($(el).attr("href") || "").replace(/\/$/, "").split("/").filter(Boolean).pop(),
      });
    });
 
    const synopsis = $(".single-info .desc").clone().children(".colap").remove().end().text().trim();
 
    const alternativeTitle = $(".single-info .alter").text().trim();
 
    // ── RELATED EPISODES ──────────────────────────────────────────────────
    const relatedEpisodes = [];
    $(".bixbox:has(h3:contains('Related Episodes')) .stylefiv").each((i, el) => {
      const a = $(el).find(".thumb a");
      const href = a.attr("href") || "";
      relatedEpisodes.push({
        title: $(el).find(".inf h2 a").text().trim(),
        slug: href.replace(/\/$/, "").split("/").filter(Boolean).pop(),
        url: href,
        thumbnail: absoluteAnichinUrl($(el).find("img").attr("src") || ""),
        postedBy: $(el).find(".inf span").eq(0).text().replace("Posted by:", "").trim(),
        releasedOn: $(el).find(".inf span").eq(1).text().replace("Released on:", "").trim(),
      });
    });
 
    return {
      success: true,
      data: {
        episodeTitle,
        thumbnail,
        type,
        subDub,
        releasedOn,
        author,
        series: {
          title: seriesTitle,
          slug: seriesSlug,
        },
        activeIframe,
        players,
        navigation: {
          prev,
          allEpisode: allEpisodeSlug,
          next,
        },
        downloads,
        seriesInfo: {
          ...seriesInfo,
          rating,
          alternativeTitle,
          genres,
          synopsis,
        },
        relatedEpisodes,
      },
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape anichin episode: " + err.message };
  }
}

async function fetchAnichinSeriPage(slug) {
  // Anichin mengubah pola URL seri dari /seri/<slug>/ jadi /anime/<slug>/.
  // Path lama sekarang 301-redirect ke homepage, sehingga scrape menghasilkan DOM kosong
  // (title/synopsis/episodeList blank) padahal success:true.
  // Karena itu: coba /anime/ dulu, fallback ke bare slug, terakhir /seri/ lama.
  const paths = [`/anime/${slug}/`, `/${slug}/`, `/seri/${slug}/`];
  let lastError;
  for (const path of paths) {
    try {
      const out = await fetchAnichinUrl(path);
      const html = out.res.data;
      // Tolak hasil yang jelas-jelas homepage (bukan halaman seri).
      const isSeriesPage = /entry-title/.test(html) && /eplister/.test(html);
      if (!isSeriesPage) {
        console.log(`⚠️ Anichin ${path} bukan halaman seri (redirect ke homepage?), coba path berikutnya`);
        continue;
      }
      return out;
    } catch (error) {
      lastError = error;
      console.log(`⚠️ Anichin seri ${path} gagal [${error.response?.status || error.code}]`);
    }
  }
  if (lastError) throw lastError;
  throw new Error(`Halaman seri anichin tidak ditemukan untuk slug: ${slug}`);
}

async function scrapeAnichinSeri(slug) {
  try {
    // Kalau yang dikirim slug episode, pakai slug serinya agar halaman yang
    // diambil benar-benar halaman seri (punya .eplister).
    const seriesSlug = anichinSeriesSlug(slug);
    const { res } = await fetchAnichinSeriPage(seriesSlug || slug);
    const $ = cheerio.load(res.data);
 
    // ── THUMBNAIL ─────────────────────────────────────────────────────────
    const thumbnail = absoluteAnichinUrl($(".bigcontent .thumbook .thumb img").attr("src") || "");
 
    // ── JUDUL ─────────────────────────────────────────────────────────────
    const title = $("h1.entry-title").text().trim();
    const alternativeTitle = $(".ninfo .alter").text().trim();
 
    // ── RATING ────────────────────────────────────────────────────────────
    const rating = $(".thumbook .rating strong").text().replace("Rating", "").trim();
 
    // ── META INFO (Status, Network, Studio, dll) ──────────────────────────
    const meta = {};
    $(".infox .spe span").each((i, el) => {
      const fullText = $(el).text().trim();
      const boldText = $(el).find("b").text().replace(":", "").trim();
      if (!boldText) return;
      const val = $(el).clone().children("b").remove().end().text().replace(/^:\s*/, "").trim();
      meta[boldText.toLowerCase()] = val;
    });
 
    // ── TANGGAL ───────────────────────────────────────────────────────────
    const releasedOn = $(".infox .spe time[itemprop='datePublished']").text().trim();
    const updatedOn = $(".infox .spe time[itemprop='dateModified']").text().trim();
 
    // ── GENRES ────────────────────────────────────────────────────────────
    const genres = [];
    $(".infox .genxed a").each((i, el) => {
      genres.push({
        name: $(el).text().trim(),
        slug: ($(el).attr("href") || "").replace(/\/$/, "").split("/").filter(Boolean).pop(),
      });
    });
 
    // ── SYNOPSIS ──────────────────────────────────────────────────────────
    const synopsis = $(".bixbox.synp .entry-content p").text().trim();
 
    // ── FIRST & LAST EPISODE ──────────────────────────────────────────────
    const firstEpEl = $(".lastend .inepcx").eq(0);
    const lastEpEl = $(".lastend .inepcx").eq(1);
 
    const lastEpHref = lastEpEl.find("a").attr("href") || "";
    const lastEpSlug = lastEpHref.replace(/\/$/, "").split("/").filter(Boolean).pop() || null;
 
    // First episode: anichin pakai JS untuk set href-nya (ts_set_first_ep),
    // href di HTML selalu "#", jadi kita derive dari episode list saja
    const firstEpLabel = firstEpEl.find(".epcur").text().trim();
    const lastEpLabel = lastEpEl.find(".epcur").text().trim();
 
    // ── EPISODE LIST ──────────────────────────────────────────────────────
    // Selector: .eplister ul li
    const episodeList = [];
    $(".eplister ul li").each((i, el) => {
      const a = $(el).find("a");
      const href = a.attr("href") || "";
      const epSlug = href.replace(/\/$/, "").split("/").filter(Boolean).pop() || "";
      const epNum = $(el).find(".epl-num").text().trim();
      const epTitle = $(el).find(".epl-title").text().trim();
      const epSub = $(el).find(".epl-sub span").text().trim();
      const epDate = $(el).find(".epl-date").text().trim();
      const isEnd = /end/i.test(epNum);
 
      episodeList.push({
        num: epNum,
        isEnd,
        title: epTitle,
        slug: epSlug,
        url: href,
        sub: epSub,
        date: epDate,
      });
    });
 
    // Episode list dari HTML urutan DESC (terbaru dulu), balik jadi ASC
    const episodeListAsc = [...episodeList].reverse();
 
    return {
      success: true,
      data: {
        title,
        alternativeTitle,
        thumbnail,
        rating,
        synopsis,
        info: {
          status: meta["status"] || "",
          network: meta["network"] || "",
          studio: meta["studio"] || "",
          released: meta["released"] || "",
          duration: meta["duration"] || "",
          season: meta["season"] || "",
          country: meta["country"] || "",
          type: meta["type"] || "",
          totalEpisodes: parseInt(meta["episodes"]) || null,
          postedBy: meta["posted by"] || "",
          releasedOn,
          updatedOn,
        },
        genres,
        latestEpisode: {
          label: lastEpLabel,
          slug: lastEpSlug,
          url: lastEpHref,
        },
        firstEpisodeLabel: firstEpLabel,
        totalEpisodesFound: episodeList.length,
        // episodeList: terbaru dulu (urutan dari HTML asli)
        episodeList,
        // episodeListAsc: dari ep 1 ke atas
        episodeListAsc,
      },
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape anichin seri: " + err.message };
  }
}

async function scrapeAnichinSearch(query, page = 1) {
  try {
    const encodedQuery = encodeURIComponent(query);
    const path = page <= 1
      ? `/?s=${encodedQuery}`
      : `/page/${page}/?s=${encodedQuery}`;

    const { res } = await fetchAnichinUrl(path);
    const $ = cheerio.load(res.data);
    const items = [];

    $(".listupd article.bs, .bixbox article.bs").each((i, el) => {
      const anchor = $(el).find(".bsx > a");
      const href = anchor.attr("href") || "";
      const slug = href.replace(/\/$/, "").split("/").filter(Boolean).pop() || "";

      const thumbnail = absoluteAnichinUrl(
        anchor.find("img").attr("src") ||
          anchor.find("img").attr("data-src") ||
          ""
      );

      // Title parsing
      const title = $(el)
        .find(".bsx .tt")
        .clone()
        .children("h2")
        .remove()
        .end()
        .text()
        .trim() || anchor.attr("title") || $(el).find(".bsx .tt h2").text().trim();

      const episodeTitle = $(el).find("h2[itemprop='headline']").text().trim() || title;

      const type = anchor.find(".typez").text().trim();

      // Label episode/status
      const episodeLabel = anchor.find(".bt .epx").text().trim();
      const epMatch = episodeLabel.match(/(\d+)/);
      const episode = epMatch ? parseInt(epMatch[1]) : null;
      const isEnd = /end/i.test(episodeLabel);
      const isMovie = /movie/i.test(type);

      const subDub = anchor.find(".bt .sb").text().trim();

      const statusBadge = anchor.find(".limit .status").text().trim();
      const status = statusBadge || (episodeLabel === "Completed" || episodeLabel === "Ongoing" ? episodeLabel : "Ongoing");

      items.push({
        title,
        episodeTitle,
        slug,
        series_slug: anichinSeriesSlug(slug),
        url: href,
        thumbnail,
        type,
        episode,
        episodeLabel,
        isEnd,
        isMovie,
        subDub,
        status,
      });
    });

    // Pagination
    const paginationEl = $(".pagination");
    const currentPage = parseInt(paginationEl.find(".page-numbers.current").text().trim()) || page;
    const lastPageEl = paginationEl.find(".page-numbers:not(.next):not(.prev):not(.dots)").last();
    const totalPages = Math.max(parseInt(lastPageEl.text().trim()) || currentPage || 1, currentPage || 1);
    
    const hasNext = paginationEl.find("a.next.page-numbers").length > 0;
    const hasPrev = paginationEl.find("a.prev.page-numbers").length > 0 || currentPage > 1;

    return {
      success: true,
      query,
      page: currentPage,
      totalPages,
      totalResults: items.length,
      hasNext,
      hasPrev,
      nextPage: hasNext ? currentPage + 1 : null,
      prevPage: hasPrev ? currentPage - 1 : null,
      pagination: {
        currentPage,
        totalPages,
        hasNext,
        hasPrev,
        nextPage: hasNext ? currentPage + 1 : null,
        prevPage: hasPrev ? currentPage - 1 : null,
      },
      total: items.length,
      data: items,
    };
  } catch (err) {
    return { success: false, message: "Gagal scrape search anichin: " + err.message };
  }
}
 
// ── Anichin images ──────────────────────────────────────────────────────────
// anichin.moe menolak hotlink: gambar balas 403 tanpa Referer yang benar.
// Semua thumbnail donghua karena itu diarahkan ke proxy ini.
function toAnichinImageUrl(url, req) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return url;
  if (url.includes("/anichin/image?")) return url;
  if (!/anichin\./i.test(url)) return url;
  return `${getRequestBaseUrl(req)}/anichin/image?url=${encodeURIComponent(url)}`;
}

function rewriteAnichinImages(payload, req) {
  if (Array.isArray(payload)) return payload.map((item) => rewriteAnichinImages(item, req));
  if (!payload || typeof payload !== "object") return payload;
  const out = {};
  for (const [key, value] of Object.entries(payload)) {
    if ((key === "thumbnail" || key === "image" || key === "cover") && typeof value === "string") {
      out[key] = toAnichinImageUrl(value, req);
      continue;
    }
    if (value && typeof value === "object") {
      out[key] = rewriteAnichinImages(value, req);
      continue;
    }
    out[key] = value;
  }
  return out;
}

// Middleware harus terdaftar SEBELUM route /anichin/* supaya res.json tertimpa.
app.use("/anichin", (req, res, next) => {
  if (req.path.startsWith("/image")) return next();
  const originalJson = res.json.bind(res);
  res.json = (payload) => originalJson(rewriteAnichinImages(payload, req));
  next();
});

app.get("/anichin/image", async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).send("url required");

  try {
    const response = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: 15000,
      maxRedirects: 5,
      headers: {
        Referer: ANICHIN_BASE_URL + "/",
        "User-Agent": randomUA(),
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      },
    });

    res.set("Content-Type", response.headers["content-type"] || "image/webp");
    res.set("Cache-Control", "public, max-age=604800");
    res.send(response.data);
  } catch (err) {
    res.status(404).send("image not found");
  }
});

app.get("/anichin/detail/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) {
    return res.status(400).json({ success: false, message: "Slug diperlukan" });
  }
 
  const cacheKey = `anichin_seri_${slug}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
 
  const result = await scrapeAnichinSeri(slug);
 
  // Cache 10 menit untuk seri ongoing, 1 jam untuk completed
  if (result.success) {
    const ttl = result.data.info.status === "Completed" ? 3600 : 600;
    setCache(cacheKey, result, ttl);
  }
 
  res.json(result);
});

app.get("/anichin/episode/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) {
    return res.status(400).json({ success: false, message: "Slug diperlukan" });
  }
 
  const cacheKey = `anichin_episode_${slug}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
 
  const result = await scrapeAnichinEpisode(slug);
 
  // Cache 10 menit — episode jarang berubah setelah upload
  if (result.success) setCache(cacheKey, result, 600);
 
  res.json(result);
});
 
// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: GET /anichin/terbaru
// ─────────────────────────────────────────────────────────────────────────────
app.get("/anichin/terbaru", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
 
  if (page < 1) {
    return res.status(400).json({ success: false, message: "Page minimal 1" });
  }
 
  const cacheKey = `anichin_terbaru_p${page}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
 
  const result = await scrapeAnichinTerbaru(page);
 
  if (result.success) setCache(cacheKey, result, page === 1 ? 120 : 300);
 
  res.json(result);
});

app.get("/anichin/search", async (req, res) => {
  const { q, page } = req.query;
  if (!q || q.trim().length < 2)
    return res.status(400).json({ success: false, message: "Parameter 'q' minimal 2 karakter" });
  const pageNum = parseInt(page) || 1;
  const cacheKey = `anichin_search_${q.toLowerCase().replace(/\s+/g, "_")}_p${pageNum}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
  const result = await scrapeAnichinSearch(q, pageNum);
  if (result.success && result.total > 0) setCache(cacheKey, result, 300);
  res.json(result);
});
 
 

// ─────────────────────────────────────────────────────────────────────────────
// NEKOPOI ROUTES
// ─────────────────────────────────────────────────────────────────────────────
app.get("/nekopoi/terbaru", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const cacheKey = `neko_terbaru_${page}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
  const result = await scrapeNekopoiTerbaru(nekoTerbaruUrl(page));
  if (result.success) setCache(cacheKey, result, 120);
  res.json(result);
});

app.get("/nekopoi/search", async (req, res) => {
  const { q, page, debug } = req.query;
  if (!q || q.trim().length < 2)
    return res.status(400).json({ success: false, message: "Parameter 'q' minimal 2 karakter" });
  const pageNum = parseInt(page) || 1;
  const debugMode = debug === "1" || debug === "true";
  const cacheKey = `neko_search_v2_${q.toLowerCase().replace(/\s+/g, "_")}_p${pageNum}`;
  const cached = debugMode ? null : getCache(cacheKey);
  if (cached) return res.json(cached);
  const result = await scrapeNekopoiSearch(q, pageNum, debugMode);
  if (!debugMode && result.success && result.total > 0) setCache(cacheKey, result, 300);
  res.json(result);
});

app.get("/nekopoi/episode/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) return res.status(400).json({ success: false, message: "Slug diperlukan" });
  const cacheKey = `neko_episode_${slug}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
  const result = await scrapeNekopoiEpisode(nekoEpisodeUrl(slug));
  if (result.success) setCache(cacheKey, result, 60 * 60); // 1 jam (dulu 7 hari)
  res.json(result);
});

app.get("/nekopoi/detail/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) return res.status(400).json({ success: false, message: "Slug diperlukan" });
  const cacheKey = `neko_detail_${slug}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
  const result = await scrapeNekopoiDetail(nekoAnimeUrl(slug));
  if (result.success) setCache(cacheKey, result, 60 * 60); // 1 jam (dulu 24 jam)
  res.json(result);
});

// ─────────────────────────────────────────────────────────────────────────────
// ANIMEID ROUTES (LEGACY)
// ─────────────────────────────────────────────────────────────────────────────
// Scraper animeid asli sudah MATI: upstream s13.nontonanimeid.boats membalas
// Cloudflare Managed Challenge (403) untuk semua request non-browser, jadi
// route ini selalu mengembalikan { success:false }.
// Karena itu prefix /animeid/* dialihkan ke Otakudesu di otakudesu.js.
// Route lama tetap dipasang di /animeid-old/* agar bisa dites/dibandingkan,
// dan akan otomatis berfungsi lagi kalau upstream hidup kembali.
// ─────────────────────────────────────────────────────────────────────────────
app.get("/animeid-old/terbaru", async (req, res) => {
  const cached = getCache("animeid_terbaru");
  if (cached) return res.json(cached);
  const result = await scrapeNontonAnimeTerbaru();
  if (result.success) setCache("animeid_terbaru", result, 120);
  res.json(result);
});

app.get("/animeid-old/ongoing", async (req, res) => {
  const cached = getCache("animeid_ongoing");
  if (cached) return res.json(cached);
  const result = await scrapeNontonAnimeOngoing();
  if (result.success) setCache("animeid_ongoing", result, 300);
  res.json(result);
});

app.get("/animeid-old/jadwal", async (req, res) => {
  const cached = getCache("animeid_jadwal");
  if (cached) return res.json(cached);
  const result = await scrapeNontonAnimeJadwal();
  if (result.success) setCache("animeid_jadwal", result, 3600); // 1 jam (dulu 24 jam)
  res.json(result);
});

app.get("/animeid-old/jadwal/:hari", async (req, res) => {
  const { hari } = req.params;
  const VALID = ["senin", "selasa", "rabu", "kamis", "jumat", "sabtu", "minggu"];
  if (!VALID.includes(hari))
    return res.status(400).json({ success: false, message: `Hari tidak valid. Pilih: ${VALID.join(", ")}` });
  const fullCached = getCache("animeid_jadwal");
  if (fullCached)
    return res.json({ success: true, hari, total: fullCached.data[hari]?.length || 0, data: fullCached.data[hari] || [] });
  const full = await scrapeNontonAnimeJadwal();
  if (!full.success) return res.json(full);
  setCache("animeid_jadwal", full, 3600); // 1 jam (dulu 24 jam)
  res.json({ success: true, hari, total: full.data[hari]?.length || 0, data: full.data[hari] || [] });
});

app.get("/animeid-old/search", async (req, res) => {
  const { q, page } = req.query;
  if (!q || q.trim().length < 2)
    return res.status(400).json({ success: false, message: "Parameter 'q' minimal 2 karakter" });
  const pageNum = parseInt(page) || 1;
  const cacheKey = `animeid_search_${q.toLowerCase().replace(/\s+/g, "_")}_p${pageNum}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
  const result = await scrapeNontonAnimeSearchPaged(q, pageNum);
  if (result.success) setCache(cacheKey, result, 300);
  res.json(result);
});

app.get("/animeid-old/detail/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) return res.status(400).json({ success: false, message: "Slug diperlukan" });
  const cacheKey = `animeid_detail_${slug}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
  const result = await scrapeNontonAnimeDetail(animeidAnimeUrl(slug));
  if (result.success) setCache(cacheKey, result, 600);
  res.json(result);
});

app.get("/animeid-old/episode/:slug", async (req, res) => {
  const { slug } = req.params;
  if (!slug) return res.status(400).json({ success: false, message: "Slug diperlukan" });
  const cacheKey = `animeid_episode_${slug}`;
  
  let result = getCache(cacheKey);
  if (!result) {
    result = await scrapeNontonAnimeEpisode(animeidEpisodeUrl(slug));
    if (result.success) {
      setCache(cacheKey, result, 600);
    }
  }

  // Clone and rewrite players to use the video-proxy locally (ONLY for kotakanimeid.link)
  if (result.success && result.data && Array.isArray(result.data.players)) {
    const modifiedResult = JSON.parse(JSON.stringify(result));
    let ryuLokalCount = 0;
    modifiedResult.data.players = modifiedResult.data.players.map((p) => {
      if (p.iframe && p.iframe.includes("kotakanimeid.link")) {
        ryuLokalCount++;
        return {
          ...p,
          name: `Ryu-Lokal ${ryuLokalCount}`,
          iframe: `${getRequestBaseUrl(req)}/animeid/video-proxy?url=${encodeURIComponent(p.iframe)}`,
          streamUrl: `${getRequestBaseUrl(req)}/animeid/resolve-stream?url=${encodeURIComponent(p.iframe)}`,
        };
      }
      return p;
    });
    return res.json(modifiedResult);
  }

  res.json(result);
});

function unpackAnimeIdPackedScripts(html) {
  if (typeof html !== "string") return "";
  let unpackedResults = "";
  const scriptRegex = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptRegex)) {
    const code = match[1];
    if (code && code.includes("eval(function(p,a,c,k,e,d)")) {
      try {
        const idx = code.indexOf("eval(function(p,a,c,k,e,d)");
        if (idx !== -1) {
          const evalBlock = code.substring(idx);
          const unpackCode = evalBlock.replace("eval(function(p,a,c,k,e,d)", "return (function(p,a,c,k,e,d)");
          const unpacked = new Function(unpackCode)();
          if (unpacked) unpackedResults += "\n" + unpacked;
        }
      } catch (err) {
        console.error("Dean Edwards unpack error:", err.message);
      }
    }
  }
  return unpackedResults;
}

app.get("/animeid/resolve-stream", async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).send("url required");

  try {
    let response;
    try {
      response = await axios.get(url, {
        timeout: 20000,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Referer: "https://s13.nontonanimeid.boats/",
        },
      });
    } catch (err) {
      if (err.response?.status === 403 && ANIMEID_PROXY_URL) {
        console.log(`⚠️ Direct resolve-stream 403. Trying proxy for: ${url}`);
        const proxiedUrl = `${ANIMEID_PROXY_URL}${encodeURIComponent(url)}`;
        response = await axios.get(proxiedUrl, {
          timeout: 20000,
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            Referer: "https://s13.nontonanimeid.boats/",
          },
        });
      } else {
        throw err;
      }
    }

    const html = response.data;
    let combinedCode = typeof html === "string" ? html : "";

    // 1. Unpack Dean Edwards P,A,C,K,E,R scripts if present
    const unpackedCode = unpackAnimeIdPackedScripts(combinedCode);
    if (unpackedCode) {
      combinedCode += "\n" + unpackedCode;
    }

    // 2. Decrypt atob() encrypted strings if present
    const encryptRegex = /var\s+([a-zA-Z0-9_$]+)\s*=\s*\[([\d,\s]+)\];\s*(?:var\s+)?([a-zA-Z0-9_$]+)\s*=\s*atob\("([^"]+)"\);/g;
    for (const match of (typeof html === "string" ? html.matchAll(encryptRegex) : [])) {
      try {
        const keys = match[2].split(",").map(Number);
        const base64Data = match[4];
        const encryptedBytes = Buffer.from(base64Data, "base64");
        let decryptedJs = "";
        for (let i = 0; i < encryptedBytes.length; i++) {
          decryptedJs += String.fromCharCode(encryptedBytes[i] ^ keys[i % keys.length]);
        }
        combinedCode += "\n" + decryptedJs;
      } catch (e) {
        console.error("atob decrypt error:", e.message);
      }
    }

    // 3. Extract `"file": "..."` URL from the combined/unpacked scripts
    const fileMatch = combinedCode.match(/["']file["']\s*:\s*["']([^"']+)["']/i);
    if (fileMatch) {
      const rawUrl = fileMatch[1];
      const streamUrl = rawUrl.replace(/\\/g, ""); // Strip backslashes if present
      const cleanCdnUrl = streamUrl.replace(/^https?:\/\//i, "");
      const proxiedStreamUrl = `${getRequestBaseUrl(req)}/animeid/stream-proxy/${cleanCdnUrl}`;
      return res.redirect(proxiedStreamUrl);
    }

    res.status(404).send("Stream URL not found in player page");
  } catch (err) {
    console.error("Resolve stream error:", err.message);
    res.status(502).send("Gagal mengurai stream video");
  }
});

app.get("/animeid/video-proxy", async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).send("url required");

  try {
    let response;
    try {
      response = await axios.get(url, {
        timeout: 20000,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Referer: "https://s13.nontonanimeid.boats/",
        },
      });
    } catch (err) {
      if (err.response?.status === 403 && ANIMEID_PROXY_URL) {
        console.log(`⚠️ Direct video-proxy 403. Trying proxy for: ${url}`);
        const proxiedUrl = `${ANIMEID_PROXY_URL}${encodeURIComponent(url)}`;
        response = await axios.get(proxiedUrl, {
          timeout: 20000,
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            Referer: "https://s13.nontonanimeid.boats/",
          },
        });
      } else {
        throw err;
      }
    }

    let html = response.data;

    // =====================================================================
    // =====================================================================
    // Strip Cloudflare RUM/beacon scripts dari HTML
    // =====================================================================
    html = html.replace(/<script\b[^>]*\bsrc=["'][^"']*\/cdn-cgi\/[^"']*["'][^>]*>\s*<\/script>/gi, "");
    html = html.replace(/<script\b[^>]*>[^<]*__cfBeacon[^<]*<\/script>/gi, "");
    html = html.replace(/<script\b[^>]*>[^<]*\/cdn-cgi\/[^<]*<\/script>/gi, "");

    // Bypass frame-busting/embed domain alert check
    html = html.replace(/function\s+showAlert\s*\(\)\s*\{/g, "function showAlert() { return;");

    // Strip CSP meta tag
    html = html.replace(/<meta http-equiv=["']Content-Security-Policy["'] content=["']upgrade-insecure-requests["']\s*\/?>\s*/gi, "");

    // =====================================================================
    // CORE FIX: Inject XHR/fetch interceptor ke dalam HTML yang diproxy
    //
    // Root cause: kotakanimeid mengisi `vids` (sources JW Player) server-side
    // HANYA untuk browser nyata (berdasarkan cookies/fingerprint).
    // Saat kita fetch HTML di server, `sources:` kosong.
    // Lalu JW Player mencoba fetch go/dl/?url=... dari browser → CORS block.
    //
    // Solusi: intercept XHR dan fetch di dalam iframe SEBELUM script lain jalan.
    // Semua request ke *.kotakanimeid.link dialihkan ke /animeid/stream-proxy/.
    // =====================================================================
    const backendBase = getRequestBaseUrl(req);
    const urlObjForHost = new URL(url);
    const originHost = urlObjForHost.host;
    const interceptorScript = `<script>
(function() {
  'use strict';
  var BACKEND = '${backendBase}';
  var PROXY_PREFIX = BACKEND + '/animeid/stream-proxy/';
  var ORIGIN_HOST = '${originHost}';

  function proxyUrl(u) {
    if (!u || typeof u !== 'string') return u;
    if (u.indexOf('/animeid/stream-proxy/') !== -1 || u.indexOf('/animeid/video-proxy') !== -1) return u;
    // Convert protocol-relative URLs to https
    if (u.indexOf('//') === 0) {
      u = 'https:' + u;
    } else if (u.indexOf('http://') !== 0 && u.indexOf('https://') !== 0 && u.indexOf('data:') !== 0 && u.indexOf('blob:') !== 0) {
      // Proxy relative URLs (like /go/dl/?url=... or go/dl/?url=... or /ajax/...)
      var cleanRel = u.replace(/^\\/+/, '');
      return PROXY_PREFIX + ORIGIN_HOST + '/' + cleanRel;
    }
    // Proxy absolute URLs pointing to *.kotakanimeid.link or *.googlevideo.com
    if (/https?:\\/\\/([a-z0-9.-]*\\.kotakanimeid\\.link|[a-z0-9.-]*\\.googlevideo\\.com)/i.test(u)) {
      var clean = u.replace(/^https?:\\/\\//i, '');
      return PROXY_PREFIX + clean;
    }
    return u;
  }

  // === Intercept XMLHttpRequest ===
  var OrigXHR = window.XMLHttpRequest;
  function PatchedXHR() {
    var xhr = new OrigXHR();
    var origOpen = xhr.open.bind(xhr);
    xhr.open = function(method, url, async, user, pass) {
      return origOpen(method, proxyUrl(url), async, user, pass);
    };
    return xhr;
  }
  PatchedXHR.prototype = OrigXHR.prototype;
  window.XMLHttpRequest = PatchedXHR;

  // === Intercept fetch ===
  var origFetch = window.fetch;
  window.fetch = function(input, init) {
    if (typeof input === 'string') {
      input = proxyUrl(input);
    } else if (input && input.url) {
      input = new Request(proxyUrl(input.url), input);
    }
    return origFetch(input, init);
  };

  // === Intercept HTMLMediaElement src ===
  var OrigMediaElement = window.HTMLMediaElement;
  if (OrigMediaElement) {
    var origSrcDesc = Object.getOwnPropertyDescriptor(OrigMediaElement.prototype, 'src');
    if (origSrcDesc) {
      Object.defineProperty(OrigMediaElement.prototype, 'src', {
        get: function() { return origSrcDesc.get.call(this); },
        set: function(val) { return origSrcDesc.set.call(this, proxyUrl(val)); },
        configurable: true
      });
    }
  }

  // === Intercept setAttribute ===
  var origSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    if (this.tagName && (this.tagName.toUpperCase() === 'VIDEO' || this.tagName.toUpperCase() === 'AUDIO' || this.tagName.toUpperCase() === 'SOURCE')) {
      if (name.toLowerCase() === 'src') {
        value = proxyUrl(value);
      }
    }
    return origSetAttribute.call(this, name, value);
  };
})();
</script>`;

    // Inject interceptor SEBELUM semua script lain (di awal <head> atau di awal dokumen)
    if (html.includes("<head>")) {
      html = html.replace("<head>", "<head>" + interceptorScript);
    } else {
      html = interceptorScript + html;
    }

    // =====================================================================
    // Rewrite URL kotakanimeid yang hardcoded di HTML (asset src, dll)
    // =====================================================================
    const baseProxyUrl = backendBase + "/animeid/stream-proxy/";
    const kotakUrls = new Set();
    const kotakUrlRegex = /https?:\/\/[a-z0-9.-]*\.kotakanimeid\.link[^"'\s<>]*/g;
    for (const kotakMatch of html.matchAll(kotakUrlRegex)) {
      if (kotakMatch[0].indexOf("/cdn-cgi/") === -1 && kotakMatch[0].indexOf("/animeid/stream-proxy/") === -1) {
        kotakUrls.add(kotakMatch[0]);
      }
    }
    for (const kotakUrl of kotakUrls) {
      const cleanCdnUrl = kotakUrl.replace(/^https?:\/\//, "");
      const proxied = baseProxyUrl + cleanCdnUrl;
      html = html.split(kotakUrl).join(proxied);
    }

    // Inject base href tag to make relative assets work
    const urlObj = new URL(url);
    const origin = urlObj.origin + "/";
    if (html.includes("<head>")) {
      html = html.replace("<head>", `<head><base href="${origin}">`);
    } else {
      html = `<base href="${origin}">` + html;
    }


    res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.set("Content-Type", "text/html; charset=UTF-8");
    res.send(html);
  } catch (err) {
    console.error("AnimeID video proxy error:", err.message);
    res.status(502).send("Gagal memuat video");
  }
});

app.get(/^\/animeid\/stream-proxy\/(.+)/, async (req, res) => {
  const targetPath = req.params[0];
  if (!targetPath) return res.status(400).send("Path required");

  // Reconstruct the original target URL including any query parameters (seeks/signatures)
  const queryStr = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
  const targetUrl = `https://${targetPath}${queryStr}`;

  try {
    const targetUrlObj = new URL(targetUrl);
    const originReferer = `${targetUrlObj.protocol}//${targetUrlObj.host}/`;

    const headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Referer": originReferer,
    };

    // Forward Range header if requested (critical for partial content and seek in players)
    if (req.headers.range) {
      headers["Range"] = req.headers.range;
    }

    const response = await axios({
      method: "get",
      url: targetUrl,
      responseType: "stream",
      headers,
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 400,
      timeout: 30000,
    });

    // Handle 302/301 redirects by rewriting the location header to our stream proxy
    if (response.status === 301 || response.status === 302) {
      const redirectUrl = response.headers.location;
      if (redirectUrl) {
        const cleanRedirectUrl = redirectUrl.replace(/^https?:\/\//, "");
        const proxiedRedirectUrl = `${getRequestBaseUrl(req)}/animeid/stream-proxy/${cleanRedirectUrl}`;
        return res.redirect(proxiedRedirectUrl);
      }
    }

    // Copy stream headers from source
    if (response.headers["content-type"]) {
      res.set("Content-Type", response.headers["content-type"]);
    }
    if (response.headers["content-length"]) {
      res.set("Content-Length", response.headers["content-length"]);
    }
    if (response.headers["content-range"]) {
      res.set("Content-Range", response.headers["content-range"]);
    }
    if (response.headers["accept-ranges"]) {
      res.set("Accept-Ranges", response.headers["accept-ranges"]);
    }

    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "*");

    // Forward the exact HTTP response status code (e.g. 206 Partial Content for Range requests)
    res.status(response.status);

    // Hancurkan stream jika koneksi client terputus sebelum video selesai dimuat
    req.on("close", () => {
      if (response && response.data && !response.data.destroyed) {
        response.data.destroy();
      }
    });

    response.data.pipe(res);
  } catch (err) {
    console.error("Stream proxy error for:", targetUrl, err.message);
    res.status(502).send("Gagal mengambil stream");
  }
});

app.get("/neko/image", async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).send("url required");

  try {
    const response = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: 10000,
      headers: {
        Referer: "https://nekopoi.care/",
        "User-Agent": randomUA(),
      },
    });

    res.set("Content-Type", response.headers["content-type"] || "image/jpeg");
    res.set("Cache-Control", "public, max-age=604800"); // cache 7 hari
    res.send(response.data);
  } catch (err) {
    res.status(404).send("image not found");
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// STREAMPOI RESOLVER — Extract direct m3u8 from streampoi.com embed pages
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Dean Edwards Packer unpacker
 * Reverses the obfuscation used by streampoi.com embed pages
 */
function unpackDeanEdwards(p, a, c, k) {
  while (c--) {
    if (k[c]) {
      p = p.replace(new RegExp('\\b' + c.toString(a) + '\\b', 'g'), k[c]);
    }
  }
  return p;
}

/**
 * Parse and unpack a Dean Edwards packed script from HTML
 * Returns the unpacked JS string or null if not found
 */
function extractPackedScript(html) {
  // Match: eval(function(p,a,c,k,e,d){...}('packed_string',base,count,'keywords'.split('|')))
  const packedRegex = /eval\(function\(p,a,c,k,e,d\)\{[^}]+\}\('((?:[^'\\]|\\.)*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)\s*(?:,\s*\d+\s*,\s*\{[^}]*\})?\)\)/;
  const match = html.match(packedRegex);
  if (!match) return null;

  const p = match[1];
  const a = parseInt(match[2]);
  const c = parseInt(match[3]);
  const k = match[4].split('|');

  return unpackDeanEdwards(p, a, c, k);
}

/**
 * Extract m3u8 URL and metadata from unpacked JWPlayer setup script
 */
function extractStreamInfo(unpackedJs) {
  if (!unpackedJs) return null;

  // Extract file (m3u8) URL
  const fileMatch = unpackedJs.match(/file\s*:\s*"([^"]+\.m3u8[^"]*)"/);
  if (!fileMatch) return null;

  const m3u8Url = fileMatch[1];

  // Extract thumbnail/image
  const imageMatch = unpackedJs.match(/image\s*:\s*"([^"]+)"/);
  const image = imageMatch ? imageMatch[1] : "";

  // Extract duration
  const durationMatch = unpackedJs.match(/duration\s*:\s*"([^"]+)"/);
  const duration = durationMatch ? durationMatch[1] : "";

  // Extract quality labels
  const qualityLabels = {};
  const qlMatch = unpackedJs.match(/'qualityLabels'\s*:\s*\{([^}]+)\}/);
  if (qlMatch) {
    const pairs = qlMatch[1].matchAll(/"(\d+)"\s*:\s*"([^"]+)"/g);
    for (const pair of pairs) {
      qualityLabels[pair[1]] = pair[2];
    }
  }

  // Extract VTT thumbnail track
  const vttMatch = unpackedJs.match(/file\s*:\s*"([^"]+\.vtt[^"]*)"/);
  const vttUrl = vttMatch ? vttMatch[1] : "";

  return {
    m3u8: m3u8Url,
    image,
    duration,
    qualityLabels,
    vtt: vttUrl,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// STREAMPOI CIRCUIT BREAKER + NEGATIVE CACHE
// ─────────────────────────────────────────────────────────────────────────────
// Masalah: streampoi.com mati → tiap request tunggu timeout penuh, hasil gagal
// TIDAK di-cache, jadi request berulang terus memicu scrape baru
// (~6000 gagal/hari, CPU & log terbakar).
// Solusi:
//   1) Circuit breaker — setelah N gagal berturut-turut, buka circuit → tolak
//      cepat (tanpa timeout) selama cooldown, lalu half-open untuk cek pulih.
//   2) Negative cache — simpan hasil gagal per-URL supaya request berulang
//      tidak memicu scrape baru.
const STREAMPOI_CIRCUIT_THRESHOLD = Number(process.env.STREAMPOI_CIRCUIT_THRESHOLD || 3);
const STREAMPOI_CIRCUIT_COOLDOWN_MS = Number(process.env.STREAMPOI_CIRCUIT_COOLDOWN_MS || 10 * 60 * 1000);
const STREAMPOI_NEGATIVE_TTL = Number(process.env.STREAMPOI_NEGATIVE_TTL || 120); // detik
const STREAMPOI_TIMEOUT_MS = Number(process.env.STREAMPOI_TIMEOUT_MS || 10000);

const streampoiCircuit = { open: false, failures: 0, openedAt: 0, totalOpened: 0, totalFastFail: 0 };

function streampoiRecordSuccess() {
  if (streampoiCircuit.failures || streampoiCircuit.open) {
    console.log(
      `[Streampoi] ✅ Sumber hidup lagi — circuit ditutup (gagal sebelumnya: ${streampoiCircuit.failures})`,
    );
  }
  streampoiCircuit.failures = 0;
  streampoiCircuit.open = false;
}

function streampoiRecordFailure() {
  streampoiCircuit.failures += 1;
  if (!streampoiCircuit.open && streampoiCircuit.failures >= STREAMPOI_CIRCUIT_THRESHOLD) {
    streampoiCircuit.open = true;
    streampoiCircuit.openedAt = Date.now();
    streampoiCircuit.totalOpened += 1;
    console.error(
      `[Streampoi] 🔴 CIRCUIT DIBUKA setelah ${streampoiCircuit.failures} gagal berturut-turut. ` +
        `Request ditolak cepat selama ${STREAMPOI_CIRCUIT_COOLDOWN_MS / 1000}s ` +
        `(hemat ~${STREAMPOI_TIMEOUT_MS / 1000}s CPU per request).`,
    );
  }
}

// true = boleh coba resolve; false = circuit terbuka (fast-fail).
function streampoiCircuitAllows() {
  if (!streampoiCircuit.open) return true;
  if (Date.now() - streampoiCircuit.openedAt < STREAMPOI_CIRCUIT_COOLDOWN_MS) {
    streampoiCircuit.totalFastFail += 1;
    return false;
  }
  // Cooldown habis → half-open: coba sekali lagi untuk deteksi sumber pulih.
  console.log("[Streampoi] 🟡 Half-open: mencoba resolve sekali untuk cek sumber.");
  streampoiCircuit.open = false;
  streampoiCircuit.failures = 0;
  return true;
}

/**
 * Resolve a streampoi.com embed URL to direct m3u8 stream info
 * @param {string} embedUrl - e.g. "https://streampoi.com/embed-xxxxx.html"
 * @returns {Promise<object|null>}
 */
async function resolveStreampoi(embedUrl) {
  try {
    // Token m3u8 streampoi terikat ke User-Agent yang meminta halaman embed:
    // UA berbeda saat mengambil playlist = 403. Simpan UA ini dan pakai ulang
    // di stream-proxy.
    const ua = randomUA();
    const response = await axios.get(embedUrl, {
      headers: {
        "User-Agent": ua,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
        Referer: "https://nekopoi.care/",
      },
      timeout: STREAMPOI_TIMEOUT_MS,
    });

    const html = typeof response.data === "string" ? response.data : "";
    if (!html) {
      streampoiRecordFailure();
      return null;
    }

    const unpackedJs = extractPackedScript(html);
    if (!unpackedJs) {
      console.warn("[Streampoi] Packed script tidak ditemukan di:", embedUrl);
      streampoiRecordFailure();
      return null;
    }

    const streamInfo = extractStreamInfo(unpackedJs);
    if (!streamInfo) {
      console.warn("[Streampoi] m3u8 URL tidak ditemukan di unpacked script:", embedUrl);
      streampoiRecordFailure();
      return null;
    }

    // Embed streampoi men-set cookie lewat JS ($.cookie(...)). Tanpa cookie ini
    // CDN m3u8 membalas 403, jadi nilainya ikut dibawa ke proxy.
    const cookiePairs = [...html.matchAll(/\$\.cookie\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]*)['"]/g)]
      .map((m) => `${m[1]}=${m[2]}`);
    const cookie = cookiePairs.join("; ");

    streampoiRecordSuccess();
    return { ...streamInfo, cookie, ua };
  } catch (err) {
    console.error("[Streampoi] Resolve error:", err.message);
    streampoiRecordFailure();
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STREAMPOI ROUTES
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /nekopoi/resolve-streampoi?url=https://streampoi.com/embed-xxx.html
 * Returns the direct m3u8 URL and stream metadata
 */
app.get("/nekopoi/resolve-streampoi", async (req, res) => {
  const { url } = req.query;
  if (!url || !url.includes("streampoi.com")) {
    return res.status(400).json({
      success: false,
      message: "Parameter 'url' harus berupa URL streampoi.com yang valid",
    });
  }

  const cacheKey = `streampoi_resolve_${url}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  // Negative cache: hasil gagal disimpan singkat supaya request berulang
  // (user refresh / buka ulang episode) tidak memicu scrape baru.
  const failKey = `streampoi_fail_${url}`;
  if (getCache(failKey)) {
    return res.status(502).json({
      success: false,
      message: "Sumber streampoi sedang tidak tersedia (cache kegagalan)",
    });
  }

  // Circuit breaker: kalau sumber sudah terbukti mati, tolak cepat tanpa
  // menunggu timeout. Ini yang menghentikan banjir log & pemborosan CPU.
  if (!streampoiCircuitAllows()) {
    const sisa = Math.ceil(
      (STREAMPOI_CIRCUIT_COOLDOWN_MS - (Date.now() - streampoiCircuit.openedAt)) / 1000,
    );
    return res.status(503).json({
      success: false,
      message: `Sumber streampoi sedang mati (circuit terbuka). Coba lagi dalam ${sisa}s.`,
    });
  }

  const streamInfo = await resolveStreampoi(url);
  if (!streamInfo) {
    // Simpan kegagalan agar request berikutnya langsung ditolak.
    setCache(failKey, { failed: true, at: Date.now() }, STREAMPOI_NEGATIVE_TTL);
    return res.status(502).json({
      success: false,
      message: "Gagal mengekstrak stream dari streampoi",
    });
  }

  // Rewrite m3u8 URL to go through our proxy (to handle CORS)
  const baseUrl = getRequestBaseUrl(req);
  const cookieParam = streamInfo.cookie || streamInfo.ua
    ? `?ck=${Buffer.from(JSON.stringify({ c: streamInfo.cookie || "", u: streamInfo.ua || "" })).toString("base64url")}`
    : "";
  const proxiedM3u8 = `${baseUrl}/nekopoi/stream-proxy/${encodeURIComponent(streamInfo.m3u8)}${cookieParam}`;

  const result = {
    success: true,
    data: {
      m3u8: streamInfo.m3u8,
      m3u8_proxy: proxiedM3u8,
      image: streamInfo.image,
      duration: streamInfo.duration,
      qualityLabels: streamInfo.qualityLabels,
      vtt: streamInfo.vtt,
    },
  };

  // Cache 4 jam (token biasanya valid ~9 jam berdasarkan parameter 'e' di URL)
  setCache(cacheKey, result, 60 * 60); // 1 jam (dulu 4 jam)
  res.json(result);
});

/**
 * GET /nekopoi/stream-proxy/:encodedUrl
 * Proxies m3u8 playlists and rewrites internal URLs so the frontend player
 * can fetch sub-playlists and .ts segments through this same proxy.
 */
app.get("/nekopoi/stream-proxy/:encodedUrl", async (req, res) => {
  const encodedUrl = req.params.encodedUrl;
  if (!encodedUrl) return res.status(400).send("URL required");

  const targetUrl = decodeURIComponent(encodedUrl);
  const ck = typeof req.query.ck === "string" ? req.query.ck : "";
  let cookie = "";
  let pinnedUA = "";
  try {
    if (ck) {
      const raw = Buffer.from(ck, "base64url").toString("utf8");
      if (raw.startsWith("{")) {
        const parsed = JSON.parse(raw);
        cookie = parsed.c || "";
        pinnedUA = parsed.u || "";
      } else {
        cookie = raw;
      }
    }
  } catch {
    cookie = "";
  }

  try {
    const response = await axios.get(targetUrl, {
      headers: {
        "User-Agent": pinnedUA || randomUA(),
        Referer: "https://streampoi.com/",
        // CDN streampoi menolak (403) bila Accept-Language tidak sama dengan
        // saat halaman embed diambil, meski token & cookie benar.
        Accept: "*/*",
        "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      timeout: 15000,
      // responseType depends on content — m3u8 is text, .ts is binary
      responseType: targetUrl.includes(".m3u8") ? "text" : "arraybuffer",
    });

    const baseUrl = getRequestBaseUrl(req);

    if (targetUrl.includes(".m3u8")) {
      // Rewrite internal URLs in the playlist to go through our proxy
      let playlist = response.data;

      // Replace absolute URLs (https://...)
      const suffix = ck ? `?ck=${ck}` : "";
      playlist = playlist.replace(/(https?:\/\/[^\s]+)/g, (match) => {
        return `${baseUrl}/nekopoi/stream-proxy/${encodeURIComponent(match)}${suffix}`;
      });

      res.set("Content-Type", "application/vnd.apple.mpegurl");
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "no-cache");
      res.send(playlist);
    } else {
      // Binary content (.ts segments, .key files, etc.)
      res.set("Content-Type", response.headers["content-type"] || "video/mp2t");
      if (response.headers["content-length"]) {
        res.set("Content-Length", response.headers["content-length"]);
      }
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "public, max-age=86400");
      res.send(Buffer.from(response.data));
    }
  } catch (err) {
    console.error("[Streampoi Proxy] Error:", targetUrl, err.message);
    res.status(502).send("Gagal mengambil stream");
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// STREAMASIA RESOLVER — HLS langsung tanpa iklan (pengganti streampoi)
//
// Alur: halaman embed → iframe /player/?src=<encoded /api/tg-stream?...> →
// endpoint itu mengembalikan master playlist m3u8. Playlist & segmen
// diproksikan lewat backend supaya bebas CORS dan tanpa iklan player.
// ─────────────────────────────────────────────────────────────────────────────
async function resolveStreamasia(embedUrl) {
  const ua = randomUA();
  const page = await axios.get(embedUrl, {
    headers: { "User-Agent": ua, Referer: "https://nekopoi.online/", Accept: "text/html,application/xhtml+xml" },
    timeout: 15000,
    responseType: "text",
    validateStatus: () => true,
  });
  if (page.status !== 200) return null;

  const html = String(page.data || "");
  const iframeMatch = html.match(/\/player\/\?[^"'\s>]+/);
  if (!iframeMatch) return null;

  const iframeUrl = new URL(iframeMatch[0], "https://streamasia.live");
  const inner = iframeUrl.searchParams.get("src");
  if (!inner) return null;

  const masterUrl = new URL(decodeURIComponent(inner), "https://streamasia.live").toString();
  const master = await axios.get(masterUrl, {
    headers: { "User-Agent": ua, Referer: embedUrl, Accept: "*/*" },
    timeout: 15000,
    responseType: "text",
    validateStatus: () => true,
  });
  if (master.status !== 200 || !String(master.data).startsWith("#EXTM3U")) return null;

  return { ua, referer: embedUrl, masterUrl };
}

app.get("/nekopoi/resolve-streamasia", async (req, res) => {
  const url = String(req.query.url || "");
  if (!url || !url.includes("streamasia.live")) {
    return res.status(400).json({
      success: false,
      message: "Parameter 'url' harus berupa URL streamasia.live yang valid",
    });
  }

  const cacheKey = `streamasia_resolve_${url}`;

  try {
    // Yang di-cache HANYA hasil resolusi (host-independent). URL proxy harus
    // dibangun per request, kalau tidak request pertama dari localhost akan
    // menyimpan base 127.0.0.1 dan dipakai semua pengunjung.
    let info = getCache(cacheKey);
    if (!info) {
      info = await resolveStreamasia(url);
      if (!info) {
        return res.status(502).json({ success: false, message: "Gagal mengekstrak stream dari streamasia" });
      }
      setCache(cacheKey, info, 60 * 20);
    }

    const ck = Buffer.from(JSON.stringify({ u: info.ua, r: info.referer })).toString("base64url");
    const baseUrl = getRequestBaseUrl(req);
    return res.json({
      success: true,
      data: {
        m3u8: info.masterUrl,
        m3u8_proxy: `${baseUrl}/nekopoi/streamasia-proxy/${encodeURIComponent(info.masterUrl)}?ck=${ck}`,
      },
    });
  } catch (err) {
    return res.status(502).json({ success: false, message: `Gagal mengekstrak stream: ${err.message}` });
  }
});

app.get("/nekopoi/streamasia-proxy/:encodedUrl", async (req, res) => {
  const target = decodeURIComponent(req.params.encodedUrl || "");
  if (!/^https?:\/\//.test(target)) return res.status(400).send("URL invalid");

  let ua = randomUA();
  let referer = "https://streamasia.live/";
  const ck = typeof req.query.ck === "string" ? req.query.ck : "";
  try {
    const parsed = JSON.parse(Buffer.from(ck, "base64url").toString("utf8"));
    if (parsed.u) ua = parsed.u;
    if (parsed.r) referer = parsed.r;
  } catch {
    // tanpa ck: pakai UA acak + referer default, biasanya masih cukup.
  }

  const baseUrl = getRequestBaseUrl(req);
  const suffix = ck ? `?ck=${ck}` : "";

  try {
    const upstream = await axios.get(target, {
      headers: {
        "User-Agent": ua,
        Referer: referer,
        Accept: "*/*",
        "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
        ...(req.headers.range ? { Range: req.headers.range } : {}),
      },
      timeout: 20000,
      responseType: "arraybuffer",
      maxRedirects: 5,
      validateStatus: () => true,
    });

    const buf = Buffer.from(upstream.data);
    const head = buf.toString("utf8", 0, Math.min(buf.length, 200));

    if (head.startsWith("#EXTM3U")) {
      const proxify = (value) => {
        let abs = String(value).trim();
        if (!abs) return abs;
        if (!abs.startsWith("http")) {
          abs = abs.startsWith("/")
            ? `https://streamasia.live${abs}`
            : new URL(abs, target).toString();
        }
        return `${baseUrl}/nekopoi/streamasia-proxy/${encodeURIComponent(abs)}${suffix}`;
      };

      const playlist = buf
        .toString("utf8")
        .split("\n")
        .map((line) => {
          if (line.startsWith("#")) {
            return line.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${proxify(uri)}"`);
          }
          if (!line.trim()) return line;
          return proxify(line);
        })
        .join("\n");

      res.set("Content-Type", "application/vnd.apple.mpegurl");
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "no-cache");
      return res.send(playlist);
    }

    res.status(upstream.status === 206 ? 206 : 200);
    res.set("Content-Type", String(upstream.headers["content-type"] || "video/mp2t"));
    if (upstream.headers["content-range"]) res.set("Content-Range", String(upstream.headers["content-range"]));
    if (upstream.headers["content-length"]) res.set("Content-Length", String(upstream.headers["content-length"]));
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Cache-Control", "public, max-age=86400");
    return res.send(buf);
  } catch (err) {
    console.error("[StreamAsia Proxy] Error:", target.slice(0, 120), err.message);
    return res.status(502).send("Gagal mengambil stream");
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// OTAKUDESU ROUTES (sumber: otakudesu.blog — tidak pakai Cloudflare challenge)
// ─────────────────────────────────────────────────────────────────────────────
require("./otakudesu")(app, { getCache, setCache });

// DRACIN ROUTES (sumber: huangguodrama.ai/id/library/ — drama pendek AI Sub Indo)
require("./dracin")(app, { getCache, setCache, getRequestBaseUrl });
// DRACIN source baru: guo.watch ("guo") & huang.guo.xxx ("huang") — kontrak sama
// (pinedrama didaftarkan lebih dulu karena route-nya literal /dracin/pinedrama/*)
require("./dracin-pine")(app, { getCache, setCache });
require("./dracin-guo")(app, { getCache, setCache });

// ─────────────────────────────────────────────────────────────────────────────
// STREAM RESOLVER (mode "ryu-lokal": ambil video mentah dari player, buang iklan)
// Saat ini hanya filedon yang berhasil (lihat catatan di stream-resolver.js).
// ─────────────────────────────────────────────────────────────────────────────
require("./stream-resolver").registerRoutes(app, { getCache, setCache, getRequestBaseUrl });

app.listen(3014, "0.0.0.0", () => {
  console.log("🚀 Server jalan di http://localhost:3014");
});
