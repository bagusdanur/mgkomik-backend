/**
 * =====================================================
 * 📚 SCRAPER KOMIKU v2 (komiku.to - SvelteKit __data.json)
 * =====================================================
 * Menggantikan scraper HTML lama komiku.org (yang sudah redirect ke komiku.to).
 * Semua endpoint memakai data SSR publik SvelteKit (__data.json) + endpoint
 * daftar chapter publik (/api/comics/:slug/chapters), langsung HTTP 200 JSON.
 */

const axios = require("axios");

const KOMIKU_BASE_URL = "https://komiku.to";

const KOMIKU_V2_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
  Referer: `${KOMIKU_BASE_URL}/`,
};

function decodeDevalue(node) {
  if (!node || !Array.isArray(node.data)) return null;
  const arr = node.data;
  const cache = new Map();
  function resolve(idx) {
    if (typeof idx !== "number" || idx < 0) return idx;
    if (cache.has(idx)) return cache.get(idx);
    const val = arr[idx];
    if (val === null || typeof val !== "object") return val;
    if (Array.isArray(val)) {
      const out = [];
      cache.set(idx, out);
      for (const item of val) out.push(resolve(item));
      return out;
    }
    const out = {};
    cache.set(idx, out);
    for (const [k, v] of Object.entries(val)) out[k] = resolve(v);
    return out;
  }
  return resolve(0);
}

async function fetchKomikuSvelte(pathWithQuery, depth = 0) {
  if (depth > 3) throw new Error("Komiku redirect terlalu dalam");
  const normalized = pathWithQuery.startsWith("http")
    ? pathWithQuery
    : `${KOMIKU_BASE_URL}${pathWithQuery.startsWith("/") ? "" : "/"}${pathWithQuery}`;

  const { data } = await axios.get(normalized, {
    headers: KOMIKU_V2_HEADERS,
    timeout: 15000,
    maxRedirects: 5,
  });

  if (data && data.type === "redirect" && data.location) {
    const loc = String(data.location);
    const [p, qs] = loc.split("?");
    const cleanPath = p.replace(/\/+$/, "");
    const nextUrl = `${cleanPath}/__data.json${qs ? `?${qs}` : ""}`;
    return fetchKomikuSvelte(nextUrl, depth + 1);
  }

  if (!data || !Array.isArray(data.nodes)) {
    throw new Error("Format __data.json Komiku tidak valid");
  }

  // Node terakhir berisi data halaman (leaf route)
  for (let i = data.nodes.length - 1; i >= 0; i--) {
    const decoded = decodeDevalue(data.nodes[i]);
    if (decoded && typeof decoded === "object") {
      return decoded;
    }
  }
  return null;
}

function pickThumbnail(thumb) {
  if (!thumb) return "";
  if (typeof thumb === "string") return thumb;
  const variants = thumb.variants || {};
  const preferred = ["w640", "w480", "w360", "w250", "w214", "original"];
  for (const key of preferred) {
    if (typeof variants[key] === "string" && variants[key]) {
      return variants[key];
    }
  }
  const first = Object.values(variants).find((v) => typeof v === "string" && v);
  return first || "";
}

function formatRelativeId(isoStr) {
  if (!isoStr) return "";
  const ts = Date.parse(isoStr);
  if (Number.isNaN(ts)) return String(isoStr);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec} detik lalu`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} menit lalu`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} jam lalu`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} hari lalu`;
  const diffMonth = Math.floor(diffDay / 30);
  if (diffMonth < 12) return `${diffMonth} bulan lalu`;
  const diffYear = Math.floor(diffMonth / 12);
  return `${diffYear} tahun lalu`;
}

function originFromType(typeName = "") {
  const t = String(typeName).toLowerCase();
  if (t.includes("manhwa")) return "KR";
  if (t.includes("manhua")) return "CN";
  if (t.includes("manga")) return "JP";
  return "";
}

function extractComicSlug(urlOrSlug = "") {
  return String(urlOrSlug)
    .replace(/^https?:\/\/(?:www\.)?komiku\.(?:org|to)\/?/i, "")
    .replace(/^manga\//i, "")
    .replace(/^\/+|\/+$/g, "");
}

function extractChapterSlug(urlOrSlug = "") {
  return String(urlOrSlug)
    .replace(/^https?:\/\/(?:www\.)?komiku\.(?:org|to)\/?/i, "")
    .replace(/^\/+|\/+$/g, "");
}

function mapListingItem(item) {
  const slug = String(item.slug || "").trim();
  const title = String(item.title || "").trim();
  const image = pickThumbnail(item.thumbnail);
  const typeName = item.type?.name || "";
  const firstGenre = Array.isArray(item.genres) && item.genres[0]?.name ? item.genres[0].name : "";
  const typeGenre = [typeName, firstGenre].filter(Boolean).join(" ");
  const latestCh = item.latest_chapter;
  const chapterTerbaru = latestCh
    ? `Chapter ${latestCh.number ?? String(latestCh.slug || "").replace(/^chapter-/i, "")}`
    : "";
  const chapterLink =
    slug && latestCh?.slug ? `${KOMIKU_BASE_URL}/${slug}-${latestCh.slug}/` : "";
  const info = formatRelativeId(latestCh?.published_at || item.published_at);

  return {
    title,
    slug,
    image,
    detail_link: `${KOMIKU_BASE_URL}/manga/${slug}/`,
    link: `${KOMIKU_BASE_URL}/manga/${slug}/`,
    description: item.synopsis || "",
    type_genre: typeGenre,
    type: typeName,
    genre: firstGenre,
    info,
    waktu: info,
    origin: originFromType(typeName),
    chapter_awal: item.stats?.chapter_count ? "Chapter 1" : "",
    chapter_terbaru: chapterTerbaru,
    chapter_link: chapterLink,
    up: "",
  };
}

async function scrapeKomikuTerbaru() {
  try {
    const home = await fetchKomikuSvelte("/__data.json");
    const items = home?.home?.blocks?.["latest-updates"]?.tabs?.[0]?.items || [];
    if (Array.isArray(items) && items.length > 0) {
      return items.map(mapListingItem).filter((x) => x.slug && x.title);
    }
    // Fallback ke pustaka halaman 1
    const pustaka = await fetchKomikuSvelte("/pustaka/__data.json");
    const list = pustaka?.listing?.items || [];
    return list.map(mapListingItem).filter((x) => x.slug && x.title);
  } catch (err) {
    console.error("❌ [Komiku v2] Gagal scrape terbaru:", err.message);
    return [];
  }
}

async function scrapeKomikuPopuler(tipe = "semua") {
  try {
    const t = String(tipe || "semua").toLowerCase();
    const qs = t && t !== "semua" ? `?tipe=${encodeURIComponent(t)}` : "";
    const data = await fetchKomikuSvelte(`/pustaka/popular/__data.json${qs}`);
    const items = data?.listing?.items || [];
    return items
      .map((item) => {
        const mapped = mapListingItem(item);
        return {
          title: mapped.title,
          slug: mapped.slug,
          link: mapped.link,
          image: mapped.image,
          genre: mapped.genre,
          views: item.stats?.views_total ? String(item.stats.views_total) : "",
          tipe: item.type?.name || (t !== "semua" ? tipe : ""),
          origin: mapped.origin,
          chapter_terbaru: mapped.chapter_terbaru,
          chapter_link: mapped.chapter_link,
        };
      })
      .filter((x) => x.slug && x.title);
  } catch (err) {
    console.error(`❌ [Komiku v2] Gagal scrape populer (${tipe}):`, err.message);
    return [];
  }
}

async function scrapeKomikuPustaka(page = 1) {
  try {
    const p = Math.max(1, parseInt(page) || 1);
    const path = p === 1 ? "/pustaka/__data.json" : `/pustaka/page/${p}/__data.json`;
    const data = await fetchKomikuSvelte(path);
    const items = data?.listing?.items || [];
    return items.map(mapListingItem).filter((x) => x.slug && x.title);
  } catch (err) {
    console.error("❌ [Komiku v2] Gagal scrape pustaka:", err.message);
    return [];
  }
}

async function scrapeKomikuFilters() {
  try {
    const home = await fetchKomikuSvelte("/__data.json");
    const lib = home?.home?.blocks?.library || {};

    const types = Array.isArray(lib.types) ? lib.types : [];
    const statuses = Array.isArray(lib.statuses) ? lib.statuses : [];
    const genres = Array.isArray(lib.genres) ? lib.genres : [];

    const genreOptions = [
      { value: "", label: "Semua Genre" },
      ...genres.map((g) => ({ value: String(g.slug || ""), label: String(g.name || "") })),
    ];

    return {
      orderby: [
        { value: "modified", label: "Terbaru" },
        { value: "meta_value_num", label: "Populer" },
        { value: "trending", label: "Trending" },
        { value: "date", label: "Rilis Baru" },
      ],
      tipe: [
        { value: "", label: "Semua Tipe" },
        ...types.map((t) => ({ value: String(t.slug || ""), label: String(t.name || "") })),
      ],
      genre: genreOptions,
      genre2: genreOptions,
      status: [
        { value: "", label: "Semua Status" },
        ...statuses.map((s) => ({ value: String(s.slug || ""), label: String(s.name || "") })),
      ],
    };
  } catch (err) {
    console.error("❌ [Komiku v2] Gagal scrape filters:", err.message);
    return {
      orderby: [
        { value: "modified", label: "Terbaru" },
        { value: "meta_value_num", label: "Populer" },
      ],
      tipe: [
        { value: "", label: "Semua Tipe" },
        { value: "manga", label: "Manga" },
        { value: "manhwa", label: "Manhwa" },
        { value: "manhua", label: "Manhua" },
      ],
      genre: [{ value: "", label: "Semua Genre" }],
      genre2: [{ value: "", label: "Semua Genre" }],
      status: [
        { value: "", label: "Semua Status" },
        { value: "ongoing", label: "Ongoing" },
        { value: "completed", label: "Completed" },
      ],
    };
  }
}

async function scrapeKomikuPustakaFilter({
  orderby = "modified",
  tipe = "",
  genre = "",
  genre2 = "",
  status = "",
  page = 1,
} = {}) {
  try {
    const p = Math.max(1, parseInt(page) || 1);
    const sortMap = {
      meta_value_num: "popular",
      popular: "popular",
      trending: "trending",
    };
    const pathSort = sortMap[String(orderby || "").toLowerCase()] || "";

    const params = new URLSearchParams();
    if (tipe) params.set("tipe", String(tipe).toLowerCase());
    if (status) params.set("status", String(status).toLowerCase());
    if (genre && genre2) {
      params.set("genre", `${String(genre).toLowerCase()},${String(genre2).toLowerCase()}`);
    } else if (genre) {
      params.set("genre", String(genre).toLowerCase());
    } else if (genre2) {
      params.set("genre", String(genre2).toLowerCase());
    }

    const segments = ["/pustaka"];
    if (pathSort) segments.push(pathSort);
    if (p > 1) segments.push("page", String(p));
    const qs = params.toString();
    const path = `${segments.join("/")}/__data.json${qs ? `?${qs}` : ""}`;

    const res = await fetchKomikuSvelte(path);
    const listing = res?.listing || {};
    const items = Array.isArray(listing.items) ? listing.items : [];
    const results = items.map(mapListingItem).filter((x) => x.slug && x.title);

    const perPage = Number(listing.per_page || 24);
    const total = Number(listing.total || results.length);
    const totalPages = Math.max(1, Math.ceil(total / perPage));

    return {
      meta: {
        currentPage: p,
        totalPages,
        totalItems: results.length,
        hasNextPage: p < totalPages && results.length > 0,
      },
      hasMore: p < totalPages && results.length > 0,
      data: results,
    };
  } catch (err) {
    console.error("❌ [Komiku v2] Gagal scrape pustaka-filter:", err.message);
    return {
      meta: { currentPage: page, totalPages: 1, totalItems: 0, hasNextPage: false },
      hasMore: false,
      data: [],
    };
  }
}

async function scrapeKomikuSearch(q) {
  try {
    const query = String(q || "").trim();
    if (!query) return [];
    const data = await fetchKomikuSvelte(`/search/__data.json?q=${encodeURIComponent(query)}`);
    const items = data?.result?.items || [];
    return items
      .map((item) => {
        const mapped = mapListingItem(item);
        return {
          title: mapped.title,
          slug: mapped.slug,
          image: mapped.image,
          detail_link: mapped.detail_link,
          update: mapped.chapter_terbaru || mapped.info || "",
          type_genre: mapped.type_genre,
          chapter_terbaru: mapped.chapter_terbaru,
        };
      })
      .filter((x) => x.slug && x.title);
  } catch (err) {
    console.error("❌ [Komiku v2] Gagal search:", err.message);
    return [];
  }
}

async function scrapeKomikuDetail(slugOrUrl) {
  try {
    const slug = extractComicSlug(slugOrUrl);
    if (!slug) {
      return { success: false, message: "Slug tidak valid." };
    }

    const [detailData, chaptersRes] = await Promise.all([
      fetchKomikuSvelte(`/manga/${encodeURIComponent(slug)}/__data.json`),
      axios
        .get(`${KOMIKU_BASE_URL}/api/comics/${encodeURIComponent(slug)}/chapters?limit=2500`, {
          headers: KOMIKU_V2_HEADERS,
          timeout: 15000,
        })
        .then((r) => r.data)
        .catch(() => null),
    ]);

    const comic = detailData?.comic;
    if (!comic || !comic.title) {
      return { success: false, message: "Komik tidak ditemukan di Komiku." };
    }

    const rawChapters =
      Array.isArray(chaptersRes?.chapters) && chaptersRes.chapters.length > 0
        ? chaptersRes.chapters
        : Array.isArray(detailData?.chapters)
          ? detailData.chapters
          : [];

    // Filter chapter premium yang terkunci (tidak ada gambar publik)
    const chapters = rawChapters
      .filter((ch) => ch && !ch.is_premium)
      .map((ch) => {
        const chSlugPart = String(ch.slug || `chapter-${ch.number}`).replace(/^\/+|\/+$/g, "");
        const fullSlug = chSlugPart.startsWith(`${slug}-`)
          ? chSlugPart
          : `${slug}-${chSlugPart}`;
        return {
          title: `Chapter ${ch.number ?? chSlugPart.replace(/^chapter-/i, "")}`,
          link: `${KOMIKU_BASE_URL}/${fullSlug}/`,
          slug: fullSlug,
          date: formatRelativeId(ch.published_at),
          _num: Number(ch.number ?? 0),
        };
      })
      // Urutkan terbaru -> terlama agar konsisten dengan tampilan daftar chapter Ryukomik
      .sort((a, b) => b._num - a._num)
      .map(({ _num, ...rest }) => rest);

    const genres = Array.isArray(comic.genres)
      ? comic.genres.map((g) => String(g.name || g)).filter(Boolean)
      : [];

    const fields = comic.fields || {};
    const terms = comic.terms || {};
    const tema = Array.isArray(terms.tema)
      ? terms.tema.map((t) => t.name).filter(Boolean).join(", ")
      : "";

    return {
      success: true,
      data: {
        title: String(comic.title || "Tidak ada judul"),
        thumbnail: pickThumbnail(comic.thumbnail),
        type: comic.type?.name || "Tidak diketahui",
        status: comic.status?.name || "Tidak diketahui",
        Pengarang: fields.author || fields.pengarang || "Tidak diketahui",
        Umur: comic.age_rating ? `${comic.age_rating}+` : "Semua Umur",
        Konsep: tema || "Tidak diketahui",
        genres,
        synopsis: String(comic.synopsis || "Tidak ada sinopsis."),
        total_chapter: chapters.length,
        chapters,
      },
    };
  } catch (err) {
    console.error("❌ [Komiku v2] Gagal scrape detail:", err.message);
    return {
      success: false,
      message: "Gagal mengambil data detail komik.",
    };
  }
}

async function scrapeKomikuChapter(slugOrUrl) {
  try {
    const chapterSlug = extractChapterSlug(slugOrUrl);
    if (!chapterSlug) {
      return { success: false, message: "Slug chapter tidak valid." };
    }

    const data = await fetchKomikuSvelte(`/${encodeURIComponent(chapterSlug)}/__data.json`);
    if (!data || !data.chapter) {
      return { success: false, message: "Chapter tidak ditemukan." };
    }

    if (data.locked || data.chapter.is_premium) {
      return { success: false, message: "Chapter ini terkunci/premium di sumber." };
    }

    const rawPages = data?.pages?.pages || [];
    const images = rawPages
      .map((p) => (typeof p === "string" ? p : p?.src || ""))
      .filter((src) => typeof src === "string" && /^https?:\/\//i.test(src) && !/\/asset\/img\//i.test(src));

    if (!images.length) {
      return { success: false, message: "Gambar chapter kosong." };
    }

    const mangaId = String(data.chapter.comic?.slug || chapterSlug.split("-chapter")[0] || "").trim();
    const toFullChSlug = (nav) => {
      if (!nav || !nav.slug || nav.is_premium) return null;
      const s = String(nav.slug).replace(/^\/+|\/+$/g, "");
      return s.startsWith(`${mangaId}-`) ? s : `${mangaId}-${s}`;
    };

    const currentNumber = data.chapter.number;
    const currentChapter =
      currentNumber !== undefined && currentNumber !== null
        ? `Chapter ${currentNumber}`
        : chapterSlug;

    return {
      success: true,
      title: data.chapter.comic?.title || "",
      mangaId,
      chapterSlug,
      currentChapter,
      prev: toFullChSlug(data.chapter.prev),
      next: toFullChSlug(data.chapter.next),
      back_to_detail: mangaId,
      images,
    };
  } catch (err) {
    return { success: false, message: err.message };
  }
}

async function scrapeGenreKomiku(genre, page = 1) {
  const res = await scrapeKomikuPustakaFilter({ genre, page: Number(page) || 1 });
  return (res.data || []).map((item) => ({
    title: item.title,
    slug: item.slug,
    description: item.description,
    link: item.detail_link,
    image: item.image,
    typeGenre: item.type_genre,
    chapterStart: item.chapter_awal,
    chapterLast: item.chapter_terbaru,
  }));
}

async function scrapeKomikuList({ page = 1, huruf = null, tipe = null } = {}) {
  const res = await scrapeKomikuPustakaFilter({
    tipe: tipe || "",
    page: Number(page) || 1,
  });
  let list = (res.data || []).map((item) => ({
    title: item.title,
    slug: item.slug,
    type: item.type,
    genre: item.genre,
    status: "",
    image: item.image,
    link: item.detail_link,
  }));
  if (huruf) {
    const prefix = String(huruf).toUpperCase();
    list = list.filter((item) => item.title.toUpperCase().startsWith(prefix));
  }
  return {
    meta: {
      totalKomik: res.meta?.totalItems || list.length,
      currentPage: res.meta?.currentPage || page,
      totalPages: res.meta?.totalPages || 1,
    },
    filters: { types: [], alphabet: [] },
    data: list,
  };
}

module.exports = {
  KOMIKU_BASE_URL,
  scrapeKomikuTerbaru,
  scrapeKomikuPopuler,
  scrapeKomikuDetail,
  scrapeKomikuChapter,
  scrapeKomikuList,
  scrapeGenreKomiku,
  scrapeKomikuPustaka,
  scrapeKomikuFilters,
  scrapeKomikuPustakaFilter,
  scrapeKomikuSearch,
};
