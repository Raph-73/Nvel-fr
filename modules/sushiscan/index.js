"use strict";

// Sushi Scan (https://sushiscan.net) — French scan catalogue and online
// reader (manga / manhwa / manhua). Catalogue entries live at
// "/catalogue/{slug}/" (cover, fiche table, genres, synopsis, complete
// chapter list); chapters live at "/{slug}-chapitre-{N}/" (or
// "-volume-{N}/") with their page images embedded as JSON
// (ts_reader.run payload, "Server 1" sources on c.sushiscan.net).
(() => {
  const BASE_URL = "https://sushiscan.net";
  const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
  const MAX_DESCRIPTION_CHARS = 1500;
  const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
  // Reader images are hotlink-protected: the app downloads them from the
  // image hosts with the chapter page as Referer. A desktop UA is attached to
  // those image requests only; fetchv2 page requests stay UA-free.
  const IMAGE_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  const WORDPRESS_THUMBNAIL_SUFFIX = /-\d{1,5}x\d{1,5}(?=\.[a-z0-9]{2,5}$)/i;
  // Library and Continue Reading rows always need a renderable poster, even
  // when a listing card has no usable image. Sushi Scan's own logo file is
  // hotlink-protected like its covers, so use the module icon from GitHub.
  const DEFAULT_POSTER_URL = "https://raw.githubusercontent.com/Raph-73/Nvel-fr/main/modules/sushiscan/icon.png";
  // Sushi Scan covers are hotlink-protected (no Referer reaches them from the
  // library). MangaDex finds the exact series across language titles; Kitsu
  // supplies the cover image because its CDN accepts plain HTTPS image
  // requests without a Referer or User-Agent. MangaUpdates, AniList and the
  // Marvel/DC Fandom wikis cover the remaining French titles, manhwa and
  // comics with the same plain image request. No proxy is used.
  const MANGA_DEX_API = "https://api.mangadex.org/manga";
  const KITSU_API = "https://kitsu.io/api/edge/manga";
  const MANGA_UPDATES_API = "https://api.mangaupdates.com/v1/series";
  const ANILIST_API = "https://graphql.anilist.co";
  const ANILIST_QUERY = "query ($search: String) { Page(perPage: 5) { media(search: $search, type: MANGA) { id title { romaji english native } synonyms isAdult coverImage { large } } } }";
  const FANDOM_WIKIS = ["marvel.fandom.com", "dc.fandom.com", "imagecomics.fandom.com", "comics.fandom.com"];
  const GOOGLE_BOOKS_FEED = "https://books.google.com/books/feeds/volumes";
  const COVER_REQUEST_SPACING_MS = 240;
  const KITSU_REQUEST_SPACING_MS = 120;
  const FALLBACK_REQUEST_SPACING_MS = 150;
  const FANDOM_REQUEST_SPACING_MS = 110;
  const COVER_MAX_FAILURES = 2;
  const COVER_RESULTS_LIMIT = 10;
  const COVER_CACHE_LIMIT = 400;
  const COVER_REJECT_PATTERN = /\b(?:doujinshi|dj|anthology|fan colored|official colored|colored|oneshot|one shot|pre serialization|spin off|spinoff|gaiden|prototype|webtoon)\b/i;
  const coverCache = new Map();
  let lastCoverRequestAt = 0;
  let lastKitsuRequestAt = 0;
  let lastFallbackRequestAt = 0;
  let lastFandomRequestAt = 0;
  const DEFAULT_HEADERS = {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.5",
    Referer: `${BASE_URL}/`,
  };
  // Explicit sexual-content markers only. "Erotique"/"Erotisme" are
  // deliberately absent: on this source they are mainstream taxonomy tags
  // applied to ordinary romance/drama series, so blocking them would gut the
  // catalogue. The module stays rated "suggestive".
  const UNSAFE_MARKERS = [
    "r 18",
    "x rated",
    "nsfw",
    "hentai",
    "porn",
    "pornographique",
    "smut",
    "explicit",
    "sexuel",
    "sexuelle",
    "sexual",
    "lemon",
    "lime",
  ];
  const STATUS_RULES = [
    ["en cours", "Ongoing"],
    ["termin", "Completed"],
    ["en pause", "On hold"],
    ["abandonn", "Dropped"],
  ];
  // Discovery feeds observed in the site navigation. Unknown feed names fall
  // back to the latest-releases feed instead of an empty Browse screen.
  const FEEDS = {
    latest: { title: "Dernières sorties", path: "/" },
    catalogue: { title: "Catalogue", path: "/catalogue/" },
    updates: { title: "Mis à jour", path: "/catalogue/?order=update" },
  };
  const DEFAULT_FEED = "latest";
  // Catalogue slugs that are never series (genres are feeds, not items).
  const NON_SERIES_PREFIXES = ["genres/"];

  function permanent(message) {
    const error = new Error(message);
    error.sushiscanPermanent = true;
    return error;
  }

  function sleep(milliseconds) {
    return new Promise((resolve) => {
      if (typeof globalThis.setTimeout === "function") globalThis.setTimeout(resolve, milliseconds);
      else resolve();
    });
  }

  const NAMED_ENTITIES = {
    amp: "&", apos: "'", gt: ">", lt: "<", quot: '"', nbsp: " ",
    rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201D", ldquo: "\u201C",
    sbquo: "\u201A", bdquo: "\u201E", hellip: "\u2026", mdash: "\u2014",
    ndash: "\u2013", middot: "\u00B7", bull: "\u2022", laquo: "\u00AB",
    raquo: "\u00BB", copy: "\u00A9", reg: "\u00AE", trade: "\u2122",
    euro: "\u20AC", eacute: "\u00E9", egrave: "\u00E8", ecirc: "\u00EA",
    agrave: "\u00E0", acirc: "\u00E2", ccedil: "\u00E7", icirc: "\u00EE",
    ocirc: "\u00F4", ucirc: "\u00FB", Eacute: "\u00C9",
  };

  function decodeEntities(value) {
    return String(value || "")
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#([0-9]+);/g, (_, decimal) => String.fromCodePoint(parseInt(decimal, 10)))
      .replace(/&([a-z]+);/gi, (match, name) => NAMED_ENTITIES[name] || NAMED_ENTITIES[name.toLowerCase()] || match);
  }

  function cleanText(value) {
    if (typeof value !== "string") return "";
    return decodeEntities(value
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " "))
      .replace(/<[^>]+>/g, " ")
      .replace(/[\u00A0\s]+/g, " ")
      .trim();
  }

  function fold(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function hasUnsafeMarker(value) {
    const normalized = fold(value);
    return UNSAFE_MARKERS.some((marker) => (` ${normalized} `).includes(` ${marker} `));
  }

  function coverKind(value) {
    const label = fold(cleanText(value));
    if (!label) return "";
    if (/^(?:comics?|bd|bande dessinee|global manga)$/.test(label)) return "comic";
    if (/\b(?:manga|manhwa|manhua|webtoon|novel)\b/.test(label)) return "manga";
    return "";
  }

  function allowedHost(hostname) {
    // Smallest observed allowlist: catalogue, series and chapter pages live
    // on the apex host while covers and page images are served from the
    // numbered image hosts observed in reader payloads (c, c1, ...). The
    // alternate sushiscan.fr domain serves the same media and is accepted so
    // those image URLs are never dropped.
    const host = String(hostname || "").toLowerCase();
    return host === "sushiscan.net"
      || host.endsWith(".sushiscan.net")
      || host === "sushiscan.fr"
      || host.endsWith(".sushiscan.fr");
  }

  function absoluteURL(value, base, stripSearch = false) {
    if (typeof value !== "string") return "";
    const input = decodeEntities(value).trim();
    if (!input || input.startsWith("#")) return "";
    try {
      const url = new URL(input, base || BASE_URL);
      if (url.protocol !== "https:" || !allowedHost(url.hostname)) return "";
      url.hash = "";
      // Covers carry a cache-busting "?ver=" query: callers that need a
      // stable file identity strip it, page URLs keep their query string.
      if (stripSearch) url.search = "";
      return url.toString();
    } catch (_) {
      return "";
    }
  }

  function coverURL(value, base) {
    // Normalize every cover through the URL parser so relative paths
    // ("/wp-content/uploads/...") become absolute HTTPS URLs. Optimizer
    // parameters ("?w=300", "?resize=300,400", "?ssl=1", "?strip=all"...)
    // and fragments are always removed before the URL is returned, so list
    // views always receive the raw source asset. The host also enforces its
    // own Referer policy at the image-loader level.
    // WordPress generated thumbnails ("Cover-150x150.jpg") are reduced to
    // their original file too.
    if (typeof value !== "string") return "";
    const input = decodeEntities(value).trim();
    if (!input || input.startsWith("#") || /^(?:data|blob|about):/i.test(input)) return "";
    // Cut the query/fragment from the raw value first: this also covers
    // malformed values where the query was glued after a thumbnail suffix.
    const raw = input.split(/[?#]/)[0];
    if (!raw) return "";
    try {
      const url = new URL(raw, base || BASE_URL);
      if (url.protocol !== "https:" || !allowedHost(url.hostname)) return "";
      url.search = "";
      url.hash = "";
      url.pathname = url.pathname
        .replace(/(\.(?:jpe?g|png|webp|avif|gif))(?:\/.*)?$/i, "$1")
        .replace(WORDPRESS_THUMBNAIL_SUFFIX, "");
      return url.href;
    } catch (_) {
      return "";
    }
  }

  function coverOrDefault(value, base) {
    return coverURL(value, base) || DEFAULT_POSTER_URL;
  }

  function externalCoverURL(value) {
    if (typeof value !== "string") return "";
    try {
      const url = new URL(decodeEntities(value).trim());
      if (url.protocol !== "https:") return "";
      const host = url.hostname.toLowerCase();
      if (host === "media.kitsu.app") {
        if (!/^\/manga\/(?:poster_images\/\d+|\d+\/poster_image)\/[A-Za-z0-9][A-Za-z0-9._-]{0,90}\.(?:jpe?g|png|webp)$/i.test(url.pathname)) return "";
        url.search = "";
        url.hash = "";
        return url.href;
      }
      if (host === "cdn.mangaupdates.com") {
        if (url.pathname.includes("..") || !/^\/image\/(?:thumb\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(?:jpe?g|png|gif|webp)$/i.test(url.pathname)) return "";
        url.search = "";
        url.hash = "";
        return url.href;
      }
      if (host === "s4.anilist.co") {
        if (url.pathname.includes("..") || !/^\/file\/anilistcdn\/media\/manga\/cover\/[A-Za-z0-9._/-]{1,180}\.(?:jpe?g|png|webp)$/i.test(url.pathname)) return "";
        url.search = "";
        url.hash = "";
        return url.href;
      }
      if (host === "books.google.com") {
        if (url.pathname !== "/books/content") return "";
        const id = url.searchParams.get("id") || "";
        if (!/^[A-Za-z0-9_-]{6,40}$/.test(id)) return "";
        return `https://books.google.com/books/content?id=${id}&printsec=frontcover&img=1&zoom=1`;
      }
      if (host === "static.wikia.nocookie.net") {
        if (url.pathname.includes("..") || !/^\/[A-Za-z0-9-]+\/images\/[0-9a-fA-F]\/[0-9a-fA-F]{2}\/[^/]+\.(?:jpe?g|png|gif|webp)\/revision\/latest(?:\/scale-to-width-down\/\d+)?$/i.test(url.pathname)) return "";
        url.pathname = url.pathname.replace(/\/revision\/latest(?:\/scale-to-width-down\/\d+)?$/i, "/revision/latest/scale-to-width-down/400");
        url.search = "";
        url.hash = "";
        return url.href;
      }
      if (host === "raw.githubusercontent.com") {
        if (url.pathname !== "/Raph-73/Nvel-fr/main/modules/sushiscan/icon.png") return "";
        url.search = "";
        url.hash = "";
        return url.href;
      }
      return "";
    } catch (_) {
      return "";
    }
  }

  // Reader/library screens in the app do not all read the same cover key.
  // Official page-image modules expose "image"; some library surfaces probe
  // "thumbnail"/"cover". Every alias carries the exact same absolute HTTPS
  // URL so any of those lookups renders the real poster. Re-sanitizing here
  // guarantees no caller can leak a query string into a list view.
  function posterFields(value) {
    const image = externalCoverURL(value) || coverOrDefault(value);
    return {
      image,
      imageUrl: image,
      imageURL: image,
      thumbnail: image,
      thumbnailUrl: image,
      thumbnailURL: image,
      cover: image,
      coverUrl: image,
      coverURL: image,
      poster: image,
      posterImage: image,
      posterUrl: image,
      posterURL: image,
    };
  }

  function coverQueryTitles(value) {
    let title = cleanText(value);
    title = title
      .replace(/\s*[–—:-]\s*(?:perfect edition|edition deluxe|deluxe|official colored|colored|perfect)\s*$/i, "")
      .replace(/\s+(?:volume|vol\.?|tome)\s*\d+\s*$/i, "")
      .trim();
    const queries = [];
    if (title) queries.push(title.slice(0, 120));
    const base = title.split(/\s*[–—:]\s*|\s+-\s+/)[0].trim();
    if (base && base.length >= 3 && base !== title) queries.push(base.slice(0, 120));
    return [...new Set(queries)];
  }

  function coverFallbackQuery(value) {
    const queries = coverQueryTitles(value);
    return queries.length ? queries[0] : "";
  }

  function titleMatchesQuery(candidate, queryFolded) {
    if (!queryFolded) return false;
    const text = cleanText(candidate);
    if (!text) return false;
    if (fold(text) === queryFolded) return true;
    const withoutParentheses = fold(text.replace(/\([^)]*\)/g, " "));
    return Boolean(withoutParentheses) && withoutParentheses === queryFolded;
  }

  function primaryMangaTitle(attributes) {
    const titles = attributes && attributes.title && typeof attributes.title === "object" ? attributes.title : {};
    for (const lang of ["en", "fr", "ja-ro", "ja"]) {
      if (typeof titles[lang] === "string" && titles[lang].trim()) return titles[lang].trim();
    }
    for (const value of Object.values(titles)) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  }

  function pickMangaDexMatch(data, query) {
    const queryFolded = fold(query);
    const rows = data && Array.isArray(data.data) ? data.data : [];
    let best = null;
    let bestScore = 0;
    if (!queryFolded) return null;
    for (const manga of rows) {
      if (!manga || typeof manga !== "object") continue;
      const attributes = manga.attributes && typeof manga.attributes === "object" ? manga.attributes : {};
      const primary = attributes.title && typeof attributes.title === "object" ? attributes.title : {};
      const alternatives = Array.isArray(attributes.altTitles) ? attributes.altTitles : [];
      const names = [];
      for (const [lang, name] of Object.entries(primary)) {
        if (typeof name === "string" && name.trim()) names.push({ name, primary: true, lang });
      }
      for (const entry of alternatives) {
        if (!entry || typeof entry !== "object") continue;
        for (const [lang, name] of Object.entries(entry)) {
          if (typeof name === "string" && name.trim()) names.push({ name, primary: false, lang });
        }
      }
      let score = 0;
      for (const { name, primary: isPrimary, lang } of names) {
        if (COVER_REJECT_PATTERN.test(name)) continue;
        const folded = fold(name);
        if (!folded) continue;
        let current = 0;
        if (folded === queryFolded) current = isPrimary ? 100 : 92;
        else if (queryFolded.length >= 4 && folded.startsWith(`${queryFolded} `)) current = isPrimary ? 72 : 62;
        if (!current) continue;
        if (lang === "fr" || lang === "en") current += 2;
        if (current > score) score = current;
      }
      if (score < 60) continue;
      const links = attributes.links && typeof attributes.links === "object" ? attributes.links : {};
      const kitsuId = /^\d{1,12}$/.test(String(links.kt || "")) ? String(links.kt) : "";
      if (kitsuId) score += 1;
      if (score > bestScore) {
        bestScore = score;
        best = { kitsuId, title: primaryMangaTitle(attributes) };
      }
    }
    return best;
  }

  function coverRequestURL(query) {
    const params = new URLSearchParams();
    params.set("title", query);
    params.set("limit", String(COVER_RESULTS_LIMIT));
    params.append("contentRating[]", "safe");
    params.append("contentRating[]", "suggestive");
    params.append("contentRating[]", "erotica");
    params.set("order[relevance]", "desc");
    return `${MANGA_DEX_API}?${params.toString()}`;
  }

  function kitsuBatchURL(ids) {
    const params = new URLSearchParams();
    params.set("filter[id]", ids.join(","));
    params.set("page[limit]", "20");
    return `${KITSU_API}?${params.toString()}`;
  }

  function kitsuSearchURL(query) {
    const params = new URLSearchParams();
    params.set("filter[text]", query);
    params.set("page[limit]", "10");
    return `${KITSU_API}?${params.toString()}`;
  }

  function kitsuPosterURL(manga) {
    const poster = manga && manga.attributes && manga.attributes.posterImage && typeof manga.attributes.posterImage === "object"
      ? manga.attributes.posterImage
      : {};
    for (const key of ["large", "medium", "small", "original"]) {
      const candidate = externalCoverURL(poster[key]);
      if (candidate) return candidate;
    }
    return "";
  }

  function pickKitsuSearchCover(data, query) {
    const queryFolded = fold(query);
    const rows = data && Array.isArray(data.data) ? data.data : [];
    let bestURL = "";
    let bestScore = 0;
    if (!queryFolded) return "";
    for (const manga of rows) {
      if (!manga || typeof manga !== "object") continue;
      const attributes = manga.attributes && typeof manga.attributes === "object" ? manga.attributes : {};
      const titles = attributes.titles && typeof attributes.titles === "object" ? attributes.titles : {};
      const names = new Set();
      if (typeof attributes.canonicalTitle === "string") names.add(attributes.canonicalTitle);
      for (const value of Object.values(titles)) if (typeof value === "string") names.add(value);
      let score = 0;
      for (const name of names) {
        if (!name.trim() || COVER_REJECT_PATTERN.test(name)) continue;
        const folded = fold(name);
        if (!folded) continue;
        let current = 0;
        if (folded === queryFolded) current = 100;
        else if (queryFolded.length >= 4 && folded.startsWith(`${queryFolded} `)) current = 70;
        if (current > score) score = current;
      }
      if (score < 60) continue;
      const candidate = kitsuPosterURL(manga);
      if (!candidate) continue;
      if (score > bestScore) {
        bestScore = score;
        bestURL = candidate;
      }
    }
    return bestURL;
  }

  function mangaUpdatesCoverURL(image) {
    const urls = image && typeof image === "object" && image.url && typeof image.url === "object" ? image.url : {};
    for (const key of ["original", "thumb"]) {
      const candidate = externalCoverURL(urls[key]);
      if (candidate) return candidate;
    }
    return "";
  }

  function fandomSearchURL(host, query) {
    const params = new URLSearchParams();
    params.set("action", "query");
    params.set("format", "json");
    params.set("generator", "search");
    params.set("gsrsearch", query);
    params.set("gsrlimit", "5");
    params.set("prop", "pageimages");
    params.set("piprop", "thumbnail");
    params.set("pithumbsize", "400");
    return `https://${host}/api.php?${params.toString()}`;
  }

  function googleBooksSearchURL(query) {
    const params = new URLSearchParams();
    params.set("q", query.slice(0, 160));
    params.set("max-results", "10");
    return `${GOOGLE_BOOKS_FEED}?${params.toString()}`;
  }

  function googleBookCoverURL(value) {
    try {
      const raw = String(value || "").trim();
      const url = new URL(raw.startsWith("//") ? `https:${raw}` : raw);
      if ((url.protocol !== "https:" && url.protocol !== "http:") || url.hostname.toLowerCase() !== "books.google.com") return "";
      const id = url.searchParams.get("id") || "";
      if (!/^[A-Za-z0-9_-]{6,40}$/.test(id)) return "";
      return `https://books.google.com/books/content?id=${id}&printsec=frontcover&img=1&zoom=1`;
    } catch (_) {
      return "";
    }
  }

  function pickGoogleBooksCover(xml, query) {
    const queryFolded = fold(query);
    if (!queryFolded) return "";
    const entries = String(xml || "").match(/<entry\b[^>]*>[\s\S]*?<\/entry>/gi) || [];
    let bestURL = "";
    let bestScore = 0;
    for (const entry of entries) {
      const titleMatch = entry.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const title = titleMatch ? decodeEntities(titleMatch[1]).trim() : "";
      if (!title || COVER_REJECT_PATTERN.test(title)) continue;
      const linkMatch = entry.match(/<link\b[^>]*rel=['"]http:\/\/schemas\.google\.com\/books\/2008\/thumbnail['"][^>]*href=['"]([^'"]+)['"][^>]*>/i)
        || entry.match(/<link\b[^>]*href=['"]([^'"]+)['"][^>]*rel=['"]http:\/\/schemas\.google\.com\/books\/2008\/thumbnail['"][^>]*>/i);
      if (!linkMatch) continue;
      const cover = googleBookCoverURL(decodeEntities(linkMatch[1]));
      if (!cover) continue;
      const full = fold(title);
      const withoutParentheses = fold(title.replace(/\([^)]*\)/g, " "));
      let score = 0;
      if (full === queryFolded) score = 100;
      else if (withoutParentheses === queryFolded) score = 96;
      else if (withoutParentheses.startsWith(`${queryFolded} `)) score = 88;
      else if (full.startsWith(`${queryFolded} `)) score = 86;
      if (score < 80) continue;
      if (score > bestScore) {
        bestScore = score;
        bestURL = cover;
      }
    }
    return bestURL;
  }

  function pickFandomCover(data, query) {
    const queryFolded = fold(query);
    if (!queryFolded) return "";
    const pages = data && data.query && data.query.pages && typeof data.query.pages === "object" ? data.query.pages : {};
    const rows = Object.values(pages)
      .filter((page) => page && typeof page === "object")
      .sort((a, b) => (Number(a.index) || 99) - (Number(b.index) || 99));
    let bestURL = "";
    let bestScore = 0;
    for (const page of rows) {
      const title = typeof page.title === "string" ? page.title : "";
      if (!title || /\(disambiguation\)/i.test(title)) continue;
      const full = fold(title);
      const base = fold(title.replace(/\s*\([^)]*\)\s*$/, " "));
      let score = 0;
      if (full === queryFolded) score = 100;
      else if (base === queryFolded) score = 94;
      else if (base.startsWith(`${queryFolded} vol `) || base.startsWith(`${queryFolded} volume `)) score = 84;
      if (score < 80) continue;
      const candidate = externalCoverURL(page.thumbnail && page.thumbnail.source);
      if (!candidate) continue;
      if (score > bestScore) {
        bestScore = score;
        bestURL = candidate;
      }
    }
    return bestURL;
  }

  async function responseJSON(response) {
    if (!response) return null;
    if (typeof response.json === "function") {
      try {
        const value = await response.json();
        if (value && typeof value === "object") return value;
      } catch (_) {}
    }
    const body = await responseBody(response);
    if (body && typeof body === "object") return body;
    if (typeof body !== "string" || !body.trim()) return null;
    try {
      return JSON.parse(body);
    } catch (_) {
      return null;
    }
  }

  async function requestCoverJSON(url, request = {}) {
    if (typeof globalThis.fetchv2 !== "function") throw new Error("Sushi Scan requires the fetchv2 bridge.");
    const accept = request.accept || (String(url).startsWith(KITSU_API) ? "application/vnd.api+json" : "application/json");
    const headers = { Accept: accept };
    if (request.contentType) headers["Content-Type"] = request.contentType;
    const response = await globalThis.fetchv2(
      url,
      headers,
      request.method || "GET",
      request.body === undefined ? null : request.body,
      {
        followRedirects: false,
        maxBytesHint: request.maxBytesHint || 768 * 1024,
        responseClass: "json",
      },
    );
    const status = Number(response && response.status) || 0;
    if (!response || response.bodyDropped) throw new Error("Cover lookup exceeded the module limit.");
    if (response.ok === false || (status && (status < 200 || status >= 300))) {
      throw new Error(`Cover lookup failed with HTTP ${status || "error"}.`);
    }
    const finalURL = typeof response.finalUrl === "string" ? response.finalUrl : "";
    if (finalURL) {
      let host = "";
      try {
        const parsed = new URL(finalURL);
        if (parsed.protocol === "https:") host = parsed.hostname.toLowerCase();
      } catch (_) {}
      const allowed = Array.isArray(request.hosts) && request.hosts.length
        ? request.hosts
        : ["api.mangadex.org", "kitsu.io"];
      if (!allowed.includes(host)) {
        throw new Error("Cover lookup redirected to an unapproved host.");
      }
    }
    const data = await responseJSON(response);
    if (!data || typeof data !== "object") throw new Error("Cover lookup returned malformed JSON.");
    return data;
  }

  async function waitForRequestSlot(kind) {
    if (kind === "kitsu") {
      const wait = lastKitsuRequestAt + KITSU_REQUEST_SPACING_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastKitsuRequestAt = Date.now();
      return;
    }
    if (kind === "fallback") {
      const wait = lastFallbackRequestAt + FALLBACK_REQUEST_SPACING_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastFallbackRequestAt = Date.now();
      return;
    }
    if (kind === "fandom") {
      const wait = lastFandomRequestAt + FANDOM_REQUEST_SPACING_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastFandomRequestAt = Date.now();
      return;
    }
    const wait = lastCoverRequestAt + COVER_REQUEST_SPACING_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCoverRequestAt = Date.now();
  }

  async function lookupMangaDexMatch(title, state) {
    if (state.failed) return { error: true };
    const queries = coverQueryTitles(title);
    if (queries.length === 0) return { missing: true };
    for (const query of queries) {
      if (state.failed) return { error: true };
      await waitForRequestSlot("mangadex");
      try {
        const data = await requestCoverJSON(coverRequestURL(query));
        state.consecutiveFailures = 0;
        const match = pickMangaDexMatch(data, query);
        if (match) return { match };
      } catch (_) {
        state.consecutiveFailures += 1;
        if (state.consecutiveFailures >= COVER_MAX_FAILURES) state.failed = true;
        return { error: true };
      }
    }
    return { missing: true };
  }

  async function fetchKitsuPostersByIds(ids, state) {
    const posters = new Map();
    const unique = [...new Set(ids.filter((id) => /^\d{1,12}$/.test(String(id))))];
    for (let index = 0; index < unique.length; index += 20) {
      const chunk = unique.slice(index, index + 20);
      if (state.failed) break;
      await waitForRequestSlot("kitsu");
      try {
        const data = await requestCoverJSON(kitsuBatchURL(chunk));
        state.consecutiveFailures = 0;
        for (const manga of (data && Array.isArray(data.data) ? data.data : [])) {
          const id = String(manga && manga.id || "");
          const url = kitsuPosterURL(manga);
          if (/^\d+$/.test(id) && url) posters.set(id, url);
        }
      } catch (_) {
        state.consecutiveFailures += 1;
        if (state.consecutiveFailures >= COVER_MAX_FAILURES) state.failed = true;
      }
    }
    return posters;
  }

  async function lookupKitsuSearch(query, state) {
    if (!query || state.failed) return { error: true };
    await waitForRequestSlot("kitsu");
    try {
      const data = await requestCoverJSON(kitsuSearchURL(query));
      state.consecutiveFailures = 0;
      const url = pickKitsuSearchCover(data, query);
      return url ? { url } : { missing: true };
    } catch (_) {
      state.consecutiveFailures += 1;
      if (state.consecutiveFailures >= COVER_MAX_FAILURES) state.failed = true;
      return { error: true };
    }
  }

  function markFallbackFailure(state) {
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= COVER_MAX_FAILURES) state.failed = true;
  }

  async function lookupMangaUpdates(query, state) {
    if (!query || state.failed) return { error: true };
    const queryFolded = fold(query);
    if (!queryFolded) return { missing: true };
    await waitForRequestSlot("fallback");
    let data;
    try {
      data = await requestCoverJSON(`${MANGA_UPDATES_API}/search`, {
        method: "POST",
        body: JSON.stringify({ search: query.slice(0, 120), perpage: 5 }),
        contentType: "application/json",
        accept: "application/json",
        hosts: ["api.mangaupdates.com"],
        maxBytesHint: 512 * 1024,
      });
      state.consecutiveFailures = 0;
    } catch (_) {
      markFallbackFailure(state);
      return { error: true };
    }
    const rows = data && Array.isArray(data.results) ? data.results.slice(0, 5) : [];
    let detailsChecked = 0;
    for (const row of rows) {
      const record = row && row.record && typeof row.record === "object" ? row.record : null;
      if (!record) continue;
      const id = String(record.series_id || "");
      const searchCover = mangaUpdatesCoverURL(record.image);
      if (searchCover && titleMatchesQuery(record.title, queryFolded)) return { url: searchCover };
      if (!/^\d{1,20}$/.test(id) || detailsChecked >= 2) continue;
      detailsChecked += 1;
      await waitForRequestSlot("fallback");
      try {
        const detail = await requestCoverJSON(`${MANGA_UPDATES_API}/${id}`, {
          accept: "application/json",
          hosts: ["api.mangaupdates.com"],
          maxBytesHint: 512 * 1024,
        });
        state.consecutiveFailures = 0;
        const names = [];
        if (typeof detail.title === "string") names.push(detail.title);
        if (Array.isArray(detail.associated)) {
          for (const item of detail.associated) {
            if (item && typeof item.title === "string") names.push(item.title);
          }
        }
        const cover = mangaUpdatesCoverURL(detail.image) || searchCover;
        if (cover && names.some((name) => titleMatchesQuery(name, queryFolded))) return { url: cover };
      } catch (_) {
        markFallbackFailure(state);
        if (state.failed) return { error: true };
      }
    }
    return { missing: true };
  }

  async function lookupAniList(query, state) {
    if (!query || state.failed) return { error: true };
    const queryFolded = fold(query);
    if (!queryFolded) return { missing: true };
    await waitForRequestSlot("fallback");
    let data;
    try {
      data = await requestCoverJSON(ANILIST_API, {
        method: "POST",
        body: JSON.stringify({ query: ANILIST_QUERY, variables: { search: query.slice(0, 120) } }),
        contentType: "application/json",
        accept: "application/json",
        hosts: ["graphql.anilist.co"],
        maxBytesHint: 512 * 1024,
      });
      state.consecutiveFailures = 0;
    } catch (_) {
      markFallbackFailure(state);
      return { error: true };
    }
    const media = data && data.data && data.data.Page && Array.isArray(data.data.Page.media) ? data.data.Page.media : [];
    let bestURL = "";
    let bestScore = 0;
    for (const row of media) {
      if (!row || row.isAdult === true) continue;
      const names = [];
      if (row.title && typeof row.title === "object") {
        for (const key of ["romaji", "english", "native"]) {
          if (typeof row.title[key] === "string") names.push(row.title[key]);
        }
      }
      if (Array.isArray(row.synonyms)) {
        for (const synonym of row.synonyms) if (typeof synonym === "string") names.push(synonym);
      }
      let score = 0;
      for (const name of names) {
        if (!name.trim() || COVER_REJECT_PATTERN.test(name)) continue;
        if (!titleMatchesQuery(name, queryFolded)) continue;
        const current = fold(name) === queryFolded ? 100 : 90;
        if (current > score) score = current;
      }
      if (score < 85) continue;
      const candidate = externalCoverURL(row.coverImage && row.coverImage.large);
      if (!candidate) continue;
      if (score > bestScore) {
        bestScore = score;
        bestURL = candidate;
      }
    }
    return bestURL ? { url: bestURL } : { missing: true };
  }

  async function lookupFandom(query, state) {
    if (!query || state.failed) return { error: true };
    if (!fold(query)) return { missing: true };
    for (const host of FANDOM_WIKIS) {
      if (state.failed) return { error: true };
      await waitForRequestSlot("fandom");
      try {
        const data = await requestCoverJSON(fandomSearchURL(host, query.slice(0, 120)), {
          accept: "application/json",
          hosts: [host],
          maxBytesHint: 512 * 1024,
        });
        state.consecutiveFailures = 0;
        const url = pickFandomCover(data, query);
        if (url) return { url };
      } catch (_) {
        markFallbackFailure(state);
        if (state.failed) return { error: true };
      }
    }
    return { missing: true };
  }

  async function lookupKitsuComic(title, state) {
    const queries = coverQueryTitles(title);
    const fullQuery = queries.length ? queries[0] : "";
    if (!fullQuery || state.failed) return { error: true };
    const fullFolded = fold(fullQuery);
    const baseFolded = queries.length > 1 ? fold(queries[1]) : "";
    await waitForRequestSlot("kitsu");
    let data;
    try {
      data = await requestCoverJSON(kitsuSearchURL(fullQuery));
      state.consecutiveFailures = 0;
    } catch (_) {
      state.consecutiveFailures += 1;
      if (state.consecutiveFailures >= COVER_MAX_FAILURES) state.failed = true;
      return { error: true };
    }
    const rows = data && Array.isArray(data.data) ? data.data : [];
    let bestURL = "";
    let bestScore = 0;
    for (const manga of rows) {
      const attributes = manga && manga.attributes && typeof manga.attributes === "object" ? manga.attributes : {};
      const names = new Set();
      if (typeof attributes.canonicalTitle === "string") names.add(attributes.canonicalTitle);
      const titles = attributes.titles && typeof attributes.titles === "object" ? attributes.titles : {};
      for (const value of Object.values(titles)) if (typeof value === "string") names.add(value);
      let score = 0;
      for (const name of names) {
        const folded = fold(name);
        if (!folded || COVER_REJECT_PATTERN.test(name)) continue;
        if (folded === fullFolded) score = Math.max(score, 100);
        else if (baseFolded && folded === baseFolded) score = Math.max(score, 80);
      }
      if (score < 80) continue;
      const candidate = kitsuPosterURL(manga);
      if (!candidate) continue;
      if (score > bestScore) {
        bestScore = score;
        bestURL = candidate;
      }
    }
    return bestURL ? { url: bestURL } : { missing: true };
  }

  async function lookupGoogleBooks(query, state) {
    if (!query || state.failed) return { error: true };
    if (!fold(query)) return { missing: true };
    await waitForRequestSlot("fallback");
    try {
      const response = await globalThis.fetchv2(
        googleBooksSearchURL(query),
        { Accept: "application/atom+xml,application/xml;q=0.9,*/*;q=0.8" },
        "GET",
        null,
        { followRedirects: false, maxBytesHint: 512 * 1024, responseClass: "html" },
      );
      state.consecutiveFailures = 0;
      if (!response || response.bodyDropped) throw new Error("Google Books lookup exceeded the module limit.");
      const status = Number(response.status) || 0;
      if (response.ok === false || (status && (status < 200 || status >= 300))) {
        throw new Error(`Google Books lookup failed with HTTP ${status || "error"}.`);
      }
      const finalURL = typeof response.finalUrl === "string" ? response.finalUrl : "";
      if (finalURL) {
        const parsed = new URL(finalURL);
        if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "books.google.com") {
          throw new Error("Google Books lookup redirected to an unapproved host.");
        }
      }
      const body = await responseBody(response);
      const url = pickGoogleBooksCover(body, query);
      return url ? { url } : { missing: true };
    } catch (_) {
      markFallbackFailure(state);
      return { error: true };
    }
  }

  async function resolveCover(title, fallback, kind) {
    const item = { title, image: fallback };
    if (kind === "comic") Object.defineProperty(item, "_coverKind", { value: "comic", enumerable: false });
    const resolved = await withExternalCovers([item]);
    return resolved[0].image || fallback || DEFAULT_POSTER_URL;
  }

  async function withExternalCovers(items) {
    if (!Array.isArray(items) || items.length === 0) return items;
    const output = items.slice();
    const state = { failed: false, consecutiveFailures: 0 };
    const work = [];
    for (let index = 0; index < output.length; index += 1) {
      const item = output[index];
      if (!item || !item.title) continue;
      const queries = coverQueryTitles(item.title);
      const kind = item._coverKind === "comic" ? "comic" : "manga";
      const key = queries.length ? `${kind}:${fold(queries[0])}` : "";
      if (!key) continue;
      if (coverCache.has(key)) {
        const cached = coverCache.get(key);
        output[index] = { ...item, ...posterFields(cached || DEFAULT_POSTER_URL) };
        continue;
      }
      work.push({ index, item, key, kind });
    }
    if (work.length === 0) return output;
    let matchCursor = 0;
    async function matchWorker() {
      while (matchCursor < work.length) {
        const entry = work[matchCursor];
        matchCursor += 1;
        if (entry.kind === "comic") {
          entry.matchResult = { missing: true };
          continue;
        }
        entry.matchResult = await lookupMangaDexMatch(entry.item.title, state);
      }
    }
    await Promise.all([matchWorker(), matchWorker()]);
    const kitsuIds = work
      .filter((entry) => entry.matchResult && entry.matchResult.match && entry.matchResult.match.kitsuId)
      .map((entry) => entry.matchResult.match.kitsuId);
    const kitsuPosters = kitsuIds.length && !state.failed
      ? await fetchKitsuPostersByIds(kitsuIds, state)
      : new Map();
    let searchCursor = 0;
    async function searchWorker() {
      while (searchCursor < work.length) {
        const entry = work[searchCursor];
        searchCursor += 1;
        if (entry.kind === "comic") {
          entry.pendingFallback = true;
          continue;
        }
        const result = entry.matchResult || { error: true };
        let coverURL = "";
        let confirmed = false;
        if (result.match) {
          const kitsuId = result.match.kitsuId;
          if (kitsuId && kitsuPosters.has(kitsuId)) {
            coverURL = kitsuPosters.get(kitsuId);
            confirmed = true;
          } else if (!state.failed) {
            const searchTitle = result.match.title || coverQueryTitles(entry.item.title)[0] || entry.item.title;
            const search = await lookupKitsuSearch(searchTitle, state);
            if (search.url) coverURL = search.url;
            confirmed = true;
          } else {
            confirmed = true;
          }
        } else if (result.missing) {
          if (!state.failed) {
            const queries = coverQueryTitles(entry.item.title);
            const searchTitle = queries.length ? queries[queries.length - 1] : entry.item.title;
            const search = await lookupKitsuSearch(searchTitle, state);
            if (search.url) coverURL = search.url;
          }
          confirmed = true;
        } else {
          // A MangaDex request failure keeps the parsed source cover. This is
          // also the deterministic fallback used when tests deny the API host.
          confirmed = false;
        }
        if (confirmed) {
          if (coverURL) {
            coverCache.set(entry.key, coverURL);
            if (coverCache.size > COVER_CACHE_LIMIT) coverCache.delete(coverCache.keys().next().value);
            output[entry.index] = { ...entry.item, ...posterFields(coverURL) };
          } else {
            entry.pendingFallback = true;
          }
        }
      }
    }
    await Promise.all([searchWorker(), searchWorker()]);
    const fallbackEntries = work.filter((entry) => entry.pendingFallback);
    if (fallbackEntries.length === 0) return output;
    const fallbackStates = {
      mangaUpdates: { failed: false, consecutiveFailures: 0 },
      aniList: { failed: false, consecutiveFailures: 0 },
      kitsu: { failed: false, consecutiveFailures: 0 },
      google: { failed: false, consecutiveFailures: 0 },
      fandom: { failed: false, consecutiveFailures: 0 },
    };
    let fallbackCursor = 0;
    async function fallbackWorker() {
      while (fallbackCursor < fallbackEntries.length) {
        const entry = fallbackEntries[fallbackCursor];
        fallbackCursor += 1;
        const query = coverFallbackQuery(entry.item.title);
        let coverURL = "";
        if (entry.kind === "comic") {
          // Comic albums use Google Books and the Fandom comic wikis first so a
          // manga entry with a similar name ("X-Men: The Manga") never wins.
          const google = await lookupGoogleBooks(query, fallbackStates.google);
          if (google.url) coverURL = google.url;
          if (!coverURL) {
            const fandom = await lookupFandom(query, fallbackStates.fandom);
            if (fandom.url) coverURL = fandom.url;
          }
          if (!coverURL) {
            const kitsu = await lookupKitsuComic(entry.item.title, fallbackStates.kitsu);
            if (kitsu.url) coverURL = kitsu.url;
          }
        } else {
          const mangaUpdates = await lookupMangaUpdates(query, fallbackStates.mangaUpdates);
          if (mangaUpdates.url) coverURL = mangaUpdates.url;
          if (!coverURL) {
            const aniList = await lookupAniList(query, fallbackStates.aniList);
            if (aniList.url) coverURL = aniList.url;
          }
          if (!coverURL) {
            const fandom = await lookupFandom(query, fallbackStates.fandom);
            if (fandom.url) coverURL = fandom.url;
          }
        }
        coverCache.set(entry.key, coverURL);
        if (coverCache.size > COVER_CACHE_LIMIT) coverCache.delete(coverCache.keys().next().value);
        output[entry.index] = { ...entry.item, ...posterFields(coverURL || DEFAULT_POSTER_URL) };
      }
    }
    await Promise.all([fallbackWorker(), fallbackWorker()]);
    return output;
  }

  // RFC 6761 reserves ".invalid": such a name can never resolve, so an app
  // executor reporting it is saying "no destination was reached" rather than
  // reporting a redirect to a live unapproved host.
  function isReservedPlaceholderURL(value) {
    try {
      const url = new URL(String(value));
      return url.hostname === "invalid" || url.hostname.endsWith(".invalid");
    } catch (_) {
      return false;
    }
  }

  function isChallengePage(body) {
    return /(?:cf-chl-|cf-turnstile|challenge-platform|just a moment|attention required|access denied|verify you are human|checking your browser|enable javascript and cookies)/i
      .test(String(body || "").slice(0, 65536));
  }

  async function responseBody(response) {
    if (!response) return "";
    if (typeof response.text === "function") {
      const body = await response.text();
      if (typeof body === "string") return body;
    }
    return typeof response.body === "string" ? response.body : "";
  }

  async function requestHTML(url) {
    if (typeof globalThis.fetchv2 !== "function") throw new Error("Sushi Scan requires the fetchv2 bridge.");
    const requestURL = absoluteURL(url);
    if (!requestURL) throw permanent("Sushi Scan request URL is not public or host-confined.");
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (attempt > 1) await sleep(600);
      try {
        const response = await globalThis.fetchv2(
          requestURL,
          { ...DEFAULT_HEADERS },
          "GET",
          null,
          { followRedirects: true, maxBytesHint: MAX_RESPONSE_BYTES, responseClass: "html" },
        );
        if (!response) throw permanent("Sushi Scan returned no response.");
        if (response.bodyDropped) throw permanent("Sushi Scan response exceeded the module limit.");
        const status = Number(response.status) || 0;
        const finalURL = typeof response.finalUrl === "string" ? response.finalUrl : "";
        if (finalURL && !isReservedPlaceholderURL(finalURL) && !absoluteURL(finalURL)) {
          throw permanent("Sushi Scan redirected to a non-public or unapproved host.");
        }
        if (status && (status < 200 || status >= 300)) {
          const message = `Sushi Scan request failed with HTTP ${status}.`;
          if (RETRYABLE_STATUS.has(status)) {
            lastError = new Error(message);
            continue;
          }
          throw permanent(message);
        }
        const headerType = response.headers && (response.headers["content-type"] || response.headers["Content-Type"]);
        const contentType = String(response.contentType || headerType || "").toLowerCase();
        if (contentType && !/text\/html|application\/xhtml\+xml/.test(contentType)) {
          throw permanent("Sushi Scan returned a non-HTML response.");
        }
        const body = await responseBody(response);
        if (!body) throw permanent("Sushi Scan returned an empty response.");
        if (isChallengePage(body)) throw permanent("Sushi Scan returned a browser challenge.");
        return body;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (lastError.sushiscanPermanent) throw lastError;
        if (attempt >= 2) throw lastError;
      }
    }
    throw lastError || new Error("Sushi Scan request failed.");
  }

  function metaContent(html, attribute, name) {
    const tag = String(html || "").match(
      new RegExp(`<meta[^>]*${attribute}=["']${name}["'][^>]*>`, "i"),
    );
    if (!tag) return "";
    const content = tag[0].match(/content=(["'])((?:[^"'\\]|\\.)*)\1/i);
    return content ? decodeEntities(content[2]) : "";
  }

  const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,160}$/;

  // Catalogue entries live at "/catalogue/{slug}/".
  function parseSeriesRef(href) {
    let url;
    try {
      url = new URL(href);
    } catch (_) {
      return null;
    }
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "sushiscan.net") return null;
    const match = url.pathname.match(/^\/catalogue\/([^/]+)\/?$/);
    if (!match) return null;
    const slug = match[1];
    if (!SLUG_PATTERN.test(slug)) return null;
    const lowered = slug.toLowerCase();
    if (NON_SERIES_PREFIXES.some((prefix) => lowered.startsWith(prefix))) return null;
    return { id: slug, href: `${BASE_URL}/catalogue/${slug}/` };
  }

  function humanizeSlug(slug) {
    return String(slug || "")
      .replace(/[_~.]+/g, " ")
      .replace(/-+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
  }

  function coverFromVicinity(imageTag, pageURL) {
    if (!imageTag) return "";
    // Covers are lazy-loaded: data-* attributes carry the real file while
    // src holds a placeholder (or nothing). Priority: data-src,
    // data-lazy-src, data-original (observed on this source), data-cfsrc,
    // then srcset / data-srcset (first URL), then src. The first usable
    // source-hosted file wins; placeholders never count as covers.
    const attributes = [];
    for (const name of ["data-src", "data-lazy-src", "data-original", "data-cfsrc"]) {
      const found = imageTag.match(new RegExp(`\\s${name}=(["'])(.*?)\\1`, "i"));
      if (found) attributes.push(found[2]);
    }
    const srcset = imageTag.match(/\ssrcset=(["'])(.*?)\1/i);
    if (srcset) {
      for (const candidate of srcset[2].split(",")) {
        const url = candidate.trim().split(/\s+/)[0];
        if (url) attributes.push(url);
      }
    }
    const dataSrcset = imageTag.match(/\sdata-srcset=(["'])(.*?)\1/i);
    if (dataSrcset) {
      for (const candidate of dataSrcset[2].split(",")) {
        const url = candidate.trim().split(/\s+/)[0];
        if (url) attributes.push(url);
      }
    }
    const source = imageTag.match(/\ssrc=(["'])(.*?)\1/i);
    if (source) attributes.push(source[2]);
    for (const candidate of attributes) {
      // Inline base64 placeholders ("data:image/...") are never covers.
      if (/^\s*data:/i.test(candidate)) continue;
      const absolute = coverURL(candidate, pageURL);
      if (!absolute) continue;
      if (/\/lazy_[^/]*$/i.test(absolute)) continue;
      if (!/\/(wp-content|uploads|media|cover|img)\//i.test(absolute)) continue;
      return absolute;
    }
    return "";
  }

  function cleanSeriesTitle(value) {
    // Listing anchors carry site labels around the real series name
    // ("Manga One Piece Chapitre 1180"). The leading category prefix and a
    // trailing chapter reference are stripped; a trailing "Volume N" is kept
    // because it can genuinely belong to the series title.
    let title = cleanText(value);
    title = title.replace(/^(?:manga|manhwa|manhua|novel|webtoon|bd|comics?|artbook|fanbook)\s*[:\-–—]?\s+/i, "").trim();
    title = title.replace(/\s+(?:chapitre|ch\.?)\s*\d+(?:[.,]\d+)?\s*$/i, "").trim();
    return title;
  }

  const CATEGORY_WORD = /^(?:manga|manhwa|manhua|novel|webtoon|bd|comics?|artbook|fanbook)$/i;

  function withoutBadges(inner) {
    // Type badges ("Manga", "Manhwa"...) must never become the item title.
    return String(inner || "")
      .replace(/<span\b[^>]*class="[^"]*(?:typename|type|mtype)[^"]*"[^>]*>[\s\S]*?<\/span>/gi, " ");
  }

  function ttText(inner) {
    const tt = String(inner || "").match(/<div\b[^>]*class="[^"]*\btt\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    return tt ? cleanText(tt[1]) : "";
  }

  function tagAttribute(tag, name) {
    const found = String(tag || "").match(new RegExp(`\\s${name}=(["'])(.*?)\\1`, "i"));
    return found ? decodeEntities(found[2]).trim() : "";
  }

  function resolveTitle(entry, slug) {
    // Explicit title sources first (anchor title attribute, .tt block, image
    // alt text), raw anchor text last. A bare category word is never a
    // title: the chain falls through to the humanized slug instead.
    const candidates = [
      entry.titleAttr,
      ttText(entry.inner),
      cleanSeriesTitle(withoutBadges(entry.inner)),
      entry.imgAlt,
    ];
    for (const candidate of candidates) {
      const title = cleanSeriesTitle(candidate);
      if (title && !CATEGORY_WORD.test(title) && !hasUnsafeMarker(title)) return title;
    }
    const fallback = humanizeSlug(slug);
    return fallback && !CATEGORY_WORD.test(fallback) ? fallback : "";
  }

  function safeItem(entry) {
    if (!entry || typeof entry !== "object") return null;
    try {
      const ref = parseSeriesRef(absoluteURL(entry.href) || "");
      if (!ref) return null;
      const title = resolveTitle(entry, ref.id);
      if (!title || hasUnsafeMarker(title)) return null;
      const rawImage = entry.image || "";
      if (rawImage && hasUnsafeMarker(rawImage)) return null;
      // Every item carries a renderable absolute poster. A failed thumbnail
      // parse falls back to the site poster instead of an empty string, which
      // is what makes Library/Continue Reading rows show blank placeholders.
      const image = coverOrDefault(rawImage, BASE_URL);
      // "poster"/"posterImage" duplicate the cover under the other names
      // reader apps and library screens look up. Every URL here is absolute
      // HTTPS.
      const item = {
        id: ref.id,
        href: ref.href,
        url: ref.href,
        title,
        ...posterFields(image),
        language: "fr",
      };
      if (coverKind(entry.type) === "comic") {
        Object.defineProperty(item, "_coverKind", { value: "comic", enumerable: false });
      }
      return item;
    } catch (_) {
      return null;
    }
  }

  function parseSeriesAnchors(html, pageURL) {
    // Container-independent: series anchors carry class="series" and point
    // at "/catalogue/{slug}/". The cover is the image inside the anchor, or
    // the closest image right before it (latest-releases rows render the
    // cover first, then the links).
    const items = [];
    const seen = new Set();
    const text = String(html || "");
    const pattern = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const href = absoluteURL(match[1], pageURL);
      if (!href || !parseSeriesRef(href)) continue;
      const openTag = (match[0].match(/^<a\b[^>]*>/i) || [])[0] || "";
      const innerImage = (match[2].match(/<img\b[^>]*>/i) || [])[0] || "";
      let imageTag = innerImage;
      let image = coverFromVicinity(imageTag, pageURL);
      if (!image) {
        const behind = text.slice(Math.max(0, match.index - 1200), match.index);
        const tags = [...behind.matchAll(/<img\b[^>]*>/gi)];
        for (let index = tags.length - 1; index >= 0 && !image; index -= 1) {
          const gap = behind.slice((tags[index].index || 0) + tags[index][0].length);
          if (/\/catalogue\/[^/"]+\/?["']/i.test(gap)) continue;
          imageTag = tags[index][0];
          image = coverFromVicinity(imageTag, pageURL);
        }
      }
      const typeTag = match[2].match(/<span\b[^>]*class="[^"]*(?:typename|mtype|type)[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
      const item = safeItem({
        inner: match[2],
        titleAttr: tagAttribute(openTag, "title"),
        imgAlt: tagAttribute(imageTag, "alt") || tagAttribute(imageTag, "title"),
        href,
        image,
        type: typeTag ? cleanText(typeTag[1]) : "",
      });
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    return items;
  }

  function hasNextPageLink(html) {
    const text = String(html || "");
    if (/<link[^>]+rel=(["'])next\1/i.test(text)) return true;
    if (/<a\b[^>]*class="[^"]*page-numbers next[^"]*"[^>]*href=/i.test(text)) return true;
    if (/<a\b[^>]*rel=(["'])next\1[^>]*href=/i.test(text)) return true;
    if (/>Suivant</i.test(text)) return true;
    return false;
  }

  function searchURL(query, page) {
    // Standard WordPress search, declared by the site's own SearchAction.
    const encoded = `?s=${encodeURIComponent(query)}`;
    if (page <= 1) return `${BASE_URL}/${encoded}`;
    return `${BASE_URL}/page/${page}/${encoded}`;
  }

  function feedURL(feed, page) {
    const base = `${BASE_URL}${feed.path}`;
    if (page <= 1) return base;
    if (feed.path === "/") return `${BASE_URL}/page/${page}/`;
    if (feed.path.includes("?")) return `${base}&paged=${page}`;
    return `${base}page/${page}/`;
  }

  function resolveFeed(feedID) {
    const key = String(feedID || "").trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(FEEDS, key)) return FEEDS[key];
    if (key === "all" || key === "home" || key === "updates-latest") return FEEDS[DEFAULT_FEED];
    return FEEDS[DEFAULT_FEED];
  }

  async function safeFeed(feed, page) {
    try {
      const requestedPage = Math.max(1, Number(page) || 1);
      const pageURL = feedURL(feed, requestedPage);
      const html = await requestHTML(pageURL);
      const items = await withExternalCovers(parseSeriesAnchors(html, pageURL));
      // Browsing degrades to an empty list instead of crashing the source
      // screen: a malformed listing page never takes the reader nowhere.
      if (items.length === 0) return { items: [], hasMore: false };
      return { items, hasMore: hasNextPageLink(html) };
    } catch (_) {
      return { items: [], hasMore: false };
    }
  }

  async function discoveryHome() {
    try {
      const pageURL = feedURL(FEEDS[DEFAULT_FEED], 1);
      const html = await requestHTML(pageURL);
      const items = await withExternalCovers(parseSeriesAnchors(html, pageURL));
      if (items.length === 0) return { sections: [] };
      return { sections: [{ id: "latest", title: FEEDS.latest.title, items }] };
    } catch (_) {
      return { sections: [] };
    }
  }

  async function discoveryFeed(feedID, page = 1) {
    return safeFeed(resolveFeed(feedID), page);
  }

  async function searchResults(query, page = 1) {
    const text = (typeof query === "object" && query !== null ? String(query.text || "") : String(query || "")).trim();
    const requestedPage = Math.max(1, Number(page) || 1);
    if (!text || hasUnsafeMarker(text)) return { items: [], hasMore: false };
    try {
      const pageURL = searchURL(text, requestedPage);
      const html = await requestHTML(pageURL);
      const items = await withExternalCovers(parseSeriesAnchors(html, pageURL));
      return { items, hasMore: items.length > 0 && hasNextPageLink(html) };
    } catch (_) {
      return { items: [], hasMore: false };
    }
  }

  function pageTitle(html) {
    const text = String(html || "");
    const heading = text.match(/<h1\b[^>]*class="[^"]*entry-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i);
    if (heading) {
      const title = cleanText(heading[1]);
      if (title) return title;
    }
    const title = cleanText((text.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || "");
    return title.replace(/\s*[-|｜]\s*Sushiscan.*$/i, "").trim();
  }

  function coverImage(html, pageURL) {
    const text = String(html || "");
    const fromMeta = coverURL(metaContent(text, "property", "og:image"), pageURL);
    if (fromMeta) return fromMeta;
    const featured = text.match(/<img[^>]*class="[^"]*wp-post-image[^"]*"[^>]*>/i)
      || text.match(/<img[^>]*\/wp-content\/uploads\/[^>]*>/i);
    if (!featured) return "";
    return coverFromVicinity(featured[0], pageURL);
  }

  function infoTable(html) {
    // The fiche table renders parallel label/value rows; values are matched
    // to labels by position.
    const table = (String(html || "").match(/<table\b[^>]*class="[^"]*infotable[^"]*"[^>]*>([\s\S]*?)<\/table>/i) || [])[1] || "";
    const rows = [];
    const pattern = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let row;
    while ((row = pattern.exec(table)) !== null) {
      const cells = [];
      const cellPattern = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
      let cell;
      while ((cell = cellPattern.exec(row[1])) !== null) cells.push(cell[1]);
      if (cells.length >= 2) rows.push(cells);
    }
    const map = new Map();
    for (const [label, value] of rows) {
      const key = fold(label);
      if (key && !map.has(key)) map.set(key, value);
    }
    return map;
  }

  function infoValue(rows, ...names) {
    for (const name of names) {
      const folded = fold(name);
      for (const [key, value] of rows) {
        if (key === folded) return value;
      }
    }
    return "";
  }

  function linkLabels(html) {
    const output = [];
    const pattern = /<a\b[^>]*>([^<>]+)<\/a>/gi;
    let match;
    while ((match = pattern.exec(String(html || ""))) !== null) {
      const label = cleanText(match[1]);
      if (label && label.length <= 40) output.push(label);
    }
    return [...new Set(output)];
  }

  function parseStatus(value) {
    const normalized = fold(value);
    for (const [marker, status] of STATUS_RULES) {
      if (normalized.includes(marker)) return status;
    }
    return "";
  }

  function pageDescription(html) {
    const block = (String(html || "").match(/<div\b[^>]*itemprop="description"[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || "";
    const paragraphs = [];
    const pattern = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
    let match;
    while ((match = pattern.exec(block)) !== null) {
      const text = cleanText(match[1]);
      if (text.replace(/\s/g, "").length >= 24) paragraphs.push(text);
    }
    let joined = paragraphs.join("\n\n").trim();
    if (!joined) joined = cleanText(metaContent(html, "property", "og:description"));
    if (joined.length > MAX_DESCRIPTION_CHARS) joined = `${joined.slice(0, MAX_DESCRIPTION_CHARS).trim()}...`;
    return joined;
  }

  const detailsCache = new Map();
  const chaptersCache = new Map();

  async function extractDetails(id) {
    const ref = seriesRefFromID(id);
    const cacheKey = ref.id.toLowerCase();
    if (detailsCache.has(cacheKey)) return detailsCache.get(cacheKey);
    const html = await requestHTML(ref.href);
    const title = pageTitle(html);
    if (!title) throw new Error("Sushi Scan title is empty after cleaning.");
    if (hasUnsafeMarker(title)) throw new Error("Sushi Scan title failed the safety filter.");
    const rows = infoTable(html);
    const authors = linkLabels(infoValue(rows, "auteur", "auteurs", "artiste"));
    const author = authors.join(", ");
    const genreBlock = (String(html || "").match(/<div\b[^>]*class="[^"]*seriestugenre[^"]*"[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || "";
    const genres = linkLabels(genreBlock);
    if ([title, ...genres].some(hasUnsafeMarker)) {
      throw new Error("Sushi Scan details failed the safety filter.");
    }
    const parsedCover = coverOrDefault(coverImage(html, ref.href), ref.href);
    const image = await resolveCover(title, parsedCover, coverKind(infoValue(rows, "type")));
    const details = {
      id: ref.id,
      href: ref.href,
      url: ref.href,
      title,
      description: pageDescription(html),
      ...posterFields(image),
      author,
      authors,
      genres,
      status: parseStatus(cleanText(infoValue(rows, "statut", "status"))),
      language: "fr",
    };
    detailsCache.set(cacheKey, details);
    return details;
  }

  function seriesRefFromID(value) {
    const raw = String(value || "").trim();
    if (!raw) throw new Error("Sushi Scan identifier is invalid.");
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
      const ref = parseSeriesRef(raw);
      if (!ref) throw new Error("Sushi Scan identifier host or URL is not allowed.");
      return ref;
    }
    if (raw.includes("//")) throw new Error("Sushi Scan identifier host or URL is not allowed.");
    const shaped = raw.startsWith("/") ? `${BASE_URL}${raw}` : `${BASE_URL}/catalogue/${raw}/`;
    const ref = parseSeriesRef(shaped);
    if (!ref) throw new Error("Sushi Scan identifier is not a series path.");
    return ref;
  }

  function chapterNumber(title) {
    const match = String(title || "").match(/(?:chapitre|ch\.?|volume|vol\.?)\s*(\d+(?:[.,]\d+)?)/i);
    if (!match) return null;
    const value = Number(match[1].replace(",", "."));
    return Number.isFinite(value) ? value : null;
  }

  function escapeRegExp(value) {
    return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function parseChapterEntries(html, pageURL, seriesSlug) {
    // Container-independent: chapter anchors are collected wherever they
    // render (#chapterlist, .eplister, .clstyle rows, collapsible volumes).
    // Ownership is enforced on the URL stem. Catalogue slugs sometimes carry
    // a numeric disambiguation prefix ("1-blue-lock") that chapter URLs drop
    // ("blue-lock-chapitre-345"), and a catalogue slug can even mismatch its
    // chapter stem outright ("pluuto" vs "pluto-vol-8"). Both shapes own
    // chapters. When nothing matches the catalogue slug, the page's dominant
    // chapter family is adopted only if unambiguous (3+ links, or a stem
    // textually overlapping the slug); related-series sidebars stay out.
    // Early chapters ship as compiled volumes under "-vol-" URLs, which are
    // equally owned and readable.
    const text = String(html || "");
    const bases = [...new Set([seriesSlug, seriesSlug.replace(/^\d+-/, "")])].map(escapeRegExp);
    const owned = new RegExp(`^/(${bases.join("|")})-(chapitre|volume|vol)-\\d+(?:-\\d+)?/?$`, "i");
    const shaped = /^\/([^/]+)-(chapitre|volume|vol)-\d+(?:-\d+)?\/?$/i;
    const slugFolded = fold(seriesSlug);
    const candidates = [];
    const pattern = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const href = absoluteURL(match[1], pageURL, true);
      if (!href) continue;
      let pathname = "";
      try {
        pathname = new URL(href).pathname;
      } catch (_) {
        continue;
      }
      const shape = pathname.match(shaped);
      if (!shape) continue;
      const numbered = (match[2].match(/<span\b[^>]*class="[^"]*chapternum[^"]*"[^>]*>([\s\S]*?)<\/span>/i) || [])[1];
      const behind = text.slice(Math.max(0, match.index - 600), match.index);
      const dataNum = (behind.match(/<li\b[^>]*data-num="([^"]+)"[^>]*>(?!.*<li\b[^>]*data-num=)/is) || [])[1];
      const title = cleanText(numbered || dataNum || match[2]);
      if (!title || hasUnsafeMarker(title)) continue;
      candidates.push({ href, title, stem: shape[1].toLowerCase(), direct: owned.test(pathname) });
    }
    const direct = candidates.filter((entry) => entry.direct);
    let kept = direct;
    if (direct.length === 0) {
      const groups = new Map();
      for (const entry of candidates) {
        if (!groups.has(entry.stem)) groups.set(entry.stem, []);
        groups.get(entry.stem).push(entry);
      }
      let adopted = [];
      for (const [stem, entries] of groups) {
        const overlaps = slugFolded.includes(fold(stem)) || fold(stem).includes(slugFolded);
        if (entries.length >= 3 || (overlaps && entries.length >= 1)) {
          if (entries.length > adopted.length) adopted = entries;
        }
      }
      kept = adopted;
    }
    // Deduplicate by URL, preserving document order.
    const seen = new Set();
    const entries = [];
    for (const { href, title } of kept) {
      if (seen.has(href)) continue;
      seen.add(href);
      entries.push({ href, title });
    }
    return entries;
  }

  function chapterID(href) {
    return new URL(href).pathname.split("/").filter(Boolean).pop();
  }

  async function extractChapters(id) {
    const ref = seriesRefFromID(id);
    const cacheKey = ref.id.toLowerCase();
    if (chaptersCache.has(cacheKey)) return chaptersCache.get(cacheKey);
    const html = await requestHTML(ref.href);
    // The series page carries its complete chapter list: every kept row is
    // returned oldest-first, never capped to a UI-sized window. The series
    // cover rides along on each chapter — flat fields plus a nested manga
    // object — so "Continue Reading" and library screens can always display
    // it whatever property name they read.
    const parsedCover = coverOrDefault(coverImage(html, ref.href), ref.href);
    const seriesTitle = pageTitle(html) || humanizeSlug(ref.id);
    const cover = await resolveCover(seriesTitle, parsedCover, coverKind(infoValue(infoTable(html), "type")));
    const manga = {
      id: ref.id,
      href: ref.href,
      url: ref.href,
      title: seriesTitle,
      ...posterFields(cover),
    };
    const collected = parseChapterEntries(html, ref.href, ref.id).map((entry) => ({
      id: chapterID(entry.href),
      href: entry.href,
      url: entry.href,
      title: entry.title,
      number: chapterNumber(entry.title),
      ...posterFields(cover),
      manga,
    }));
    collected.sort((a, b) => {
      if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
      return 0;
    });
    chaptersCache.set(cacheKey, collected);
    return collected;
  }

  function chapterRefFromID(value) {
    const raw = String(value || "").trim();
    if (!raw) throw new Error("Sushi Scan chapter identifier is invalid.");
    let href = "";
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
      href = absoluteURL(raw);
    } else if (!raw.includes("//")) {
      const shaped = raw.startsWith("/") ? raw : `/${raw}`;
      href = absoluteURL(shaped.endsWith("/") ? shaped : `${shaped}/`);
    }
    if (!href) throw new Error("Sushi Scan chapter identifier host or URL is not allowed.");
    let pathname = "";
    try {
      pathname = new URL(href).pathname;
    } catch (_) {
      throw new Error("Sushi Scan chapter identifier is invalid.");
    }
    if (!/^\/[^/]+-(chapitre|volume|vol)-\d+(?:-\d+)?\/?$/i.test(pathname)) {
      throw new Error("Sushi Scan identifier is not a chapter path.");
    }
    return href;
  }

  function balancedJSON(text, start) {
    // Extracts the {...} payload starting at start, respecting strings and
    // escapes. Returns null on malformed input instead of guessing.
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
      } else if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
        if (depth === 0) return text.slice(start, index + 1);
      }
    }
    return null;
  }

  function readerSources(html) {
    const text = String(html || "");
    const marker = text.indexOf("ts_reader.run(");
    if (marker < 0) return null;
    const open = text.indexOf("{", marker);
    if (open < 0) return null;
    const payload = balancedJSON(text, open);
    if (!payload) return null;
    try {
      return JSON.parse(payload);
    } catch (_) {
      return null;
    }
  }

  // Inline placeholders and theme spinners are never pages: data URIs,
  // SVG stubs, loading GIFs and lazy-loader images are all rejected.
  const IMAGE_PLACEHOLDER = /(?:^|\/)(?:lazy[-_]?(?:load(?:er|ing)?|placeholder)?|loader|loading|spinner|blank|placeholder|pixel|transparent|1x1)[^/]*\.(?:gif|png|jpe?g|webp|avif|svg)(?:[?#]|$)/i;

  function pageImageURL(value, pageURL) {
    const candidate = decodeEntities(String(value || "")).trim();
    if (!candidate) return "";
    if (/^(?:data|blob|about):/i.test(candidate)) return "";
    if (/base64/i.test(candidate)) return "";
    if (/\.svg(?:[?#]|$)/i.test(candidate)) return "";
    if (IMAGE_PLACEHOLDER.test(candidate)) return "";
    return absoluteURL(candidate, pageURL);
  }

  function bestSrcsetURL(value) {
    let best = "";
    let bestScore = -1;
    for (const part of String(value || "").split(",")) {
      const fields = part.trim().split(/\s+/);
      const url = fields[0];
      if (!url) continue;
      const width = /^(\d+)w$/i.exec(fields[1] || "");
      const density = /^([\d.]+)x$/i.exec(fields[1] || "");
      const score = width ? Number(width[1]) : density ? Number(density[1]) * 1000 : 0;
      if (score > bestScore) {
        best = url;
        bestScore = score;
      }
    }
    return best;
  }

  function imageFromTag(tag, pageURL) {
    const text = String(tag || "");
    // Lazy-loading attributes first, then srcset (highest candidate), then
    // the plain src fallback.
    const candidates = [];
    for (const name of ["data-src", "data-lazy-src"]) {
      const found = text.match(new RegExp(`\\s${name}=(["'])(.*?)\\1`, "i"));
      if (found) candidates.push(found[2]);
    }
    const srcset = text.match(/\ssrcset=(["'])(.*?)\1/i);
    if (srcset) candidates.push(bestSrcsetURL(srcset[2]));
    const source = text.match(/\ssrc=(["'])(.*?)\1/i);
    if (source) candidates.push(source[2]);
    for (const candidate of candidates) {
      const absolute = pageImageURL(candidate, pageURL);
      if (absolute) return absolute;
    }
    return "";
  }

  function readerMarkup(html) {
    const text = String(html || "");
    const start = text.search(/<div\b[^>]*id=["']readerarea["']/i);
    if (start < 0) return "";
    let end = Math.min(text.length, start + 512 * 1024);
    const script = text.indexOf("ts_reader.run(", start);
    if (script > start) end = Math.min(end, script);
    const article = text.indexOf("</article>", start);
    if (article > start) end = Math.min(end, article);
    return text.slice(start, end);
  }

  function normalizePageImages(candidates, pageURL) {
    const seen = new Set();
    const images = [];
    for (const candidate of candidates) {
      const absolute = pageImageURL(candidate, pageURL);
      if (!absolute || seen.has(absolute)) continue;
      let pathname = "";
      try {
        pathname = new URL(absolute).pathname;
      } catch (_) {
        continue;
      }
      if (!/\.(?:jpe?g|png|gif|webp|avif)(?:[?#]|$)/i.test(pathname)) continue;
      seen.add(absolute);
      images.push(absolute);
    }
    return images;
  }

  function payloadImageCandidates(data) {
    const sources = data && Array.isArray(data.sources) ? data.sources : [];
    const withImages = sources.filter((source) => source && Array.isArray(source.images) && source.images.length > 0);
    // Prefer the reader's default source, but never an empty one: fall back
    // to the first source that actually carries images.
    const wanted = withImages.find((source) => source.source === data.defaultSource) || withImages[0];
    return wanted ? wanted.images : [];
  }

  async function extractImages(id) {
    const pageURL = chapterRefFromID(id);
    const html = await requestHTML(pageURL);
    // Newer reader pages render lazy-loaded <img> tags directly in
    // #readerarea; older ones keep the same images in the ts_reader JSON
    // payload. Use whichever source yields the richer list.
    const htmlCandidates = [];
    for (const match of readerMarkup(html).matchAll(/<img\b[^>]*>/gi)) {
      const image = imageFromTag(match[0], pageURL);
      if (image) htmlCandidates.push(image);
    }
    const htmlImages = normalizePageImages(htmlCandidates, pageURL);
    const payloadImages = normalizePageImages(payloadImageCandidates(readerSources(html)), pageURL);
    const candidates = payloadImages.length > htmlImages.length ? payloadImages : htmlImages;
    if (candidates.length === 0) throw new Error("Sushi Scan returned no page images.");
    const headers = { Referer: pageURL, "User-Agent": IMAGE_USER_AGENT };
    return candidates.map((url) => ({ url, headers: { ...headers } }));
  }

  const handlers = {
    searchResults,
    searchResultsPage: searchResults,
    extractDetails,
    extractChapters,
    extractImages,
    discoveryHome,
    discoveryFeed,
  };
  globalThis.SynthetiqModule = handlers;
  Object.assign(globalThis, handlers);
})();
