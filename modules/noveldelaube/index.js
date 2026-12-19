"use strict";

(() => {
  const BASE_URL = "https://noveldelaube.com";
  const CATALOGUE_PATH = "/notre_catalogue";
  const ORIGINALS_PATH = "/creations_originales";
  const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
  const MAX_TEXT_BYTES = 1024 * 1024;
  const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
  const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.~-]{0,120}$/;
  const CHAPTER_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.~%-]{0,160}$/;
  const SOURCE_ID_PREFIXES = ["ney73.noveldelaube-v1", "ney73.noveldelaube", "noveldelaube-v1", "noveldelaube"];
  // Tokens that identify the source or the record type, never a novel slug.
  // They must be ignored when a library key glues them next to the slug.
  const IDENTITY_TOKENS = new Set([
    "ney73.noveldelaube-v1", "ney73.noveldelaube", "ney73", "noveldelaube-v1", "noveldelaube",
    "novel", "novels", "work", "book", "title", "source",
    "notre_catalogue", "creations_originales",
  ]);
  const EDITION_TOKENS = new Set([
    "default", "original", "main", "none", "null", "undefined",
    "fr", "en", "ja", "ko", "zh", "es", "pt", "it", "de", "ru",
  ]);
  // Library rows are sometimes keyed by a local UUID or a composite key such
  // as "<source>|<slug>|<uuid>". A UUID alone cannot identify a novel on the
  // site, so the last validated novel of this runtime is used for that reload
  // case.
  const OPAQUE_LIBRARY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let lastNovelSlug = "";
  const knownSlugs = new Set();
  const knownChapters = new Map();
  const DEFAULT_HEADERS = {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.5",
    Referer: `${BASE_URL}/`,
  };
  // Explicit sexual-content markers only (same doctrine as the NovelFrance
  // module): broad maturity/romance-subgenre tags are not blocked, the
  // module stays rated "suggestive", never "safe".
  const UNSAFE_MARKERS = [
    "18",
    "r 18",
    "x rated",
    "nsfw",
    "hentai",
    "porn",
    "pornographique",
    "smut",
    "explicit",
    "erotic",
    "erotique",
    "erotisme",
    "sexuel",
    "sexuelle",
    "sexual",
    "lemon",
    "lime",
  ];
  const STATUS_MAP = { "terminé": "Completed", "en cours": "Ongoing", "en attente": "On hold" };
  // Display-title aliases: when a catalogue title contains the match text,
  // readers see the alias instead. Matching is accent-insensitive.
  const TITLE_ALIASES = [
    { match: "saijo no osewa", title: "Rich Girl Caretaker" },
  ];

  function displayTitle(rawTitle) {
    const folded = fold(rawTitle);
    for (const alias of TITLE_ALIASES) {
      if (folded.includes(alias.match)) return alias.title;
    }
    return rawTitle;
  }
  const FEEDS = { all: "Catalogue", originals: "Originals" };
  const FEED_PATHS = { all: CATALOGUE_PATH, originals: ORIGINALS_PATH };

  function resolveFeed(feedID) {
    // The catalogue is the default feed: whatever feed name a client asks
    // for ("all", "catalogue", "popular", ...), it receives the full novel
    // list instead of an empty screen. Feed names are routing hints, and a
    // wrong hint must never cost the user their library.
    const feed = String(feedID || "").trim().toLowerCase();
    if (feed === "catalogue") return "all";
    if (Object.prototype.hasOwnProperty.call(FEEDS, feed)) return feed;
    return "all";
  }
  const detailsCache = new Map();
  const chaptersCache = new Map();
  // Slugs proven to live under /creations_originales/ (feed rows hand bare
  // slugs, which carry no path).
  const originalSlugs = new Set();

  function decodeSegment(segment) {
    try {
      return decodeURIComponent(segment);
    } catch (_) {
      return segment;
    }
  }

  function rememberSlug(slug) {
    if (!slug) return "";
    if (knownSlugs.size > 200) knownSlugs.clear();
    knownSlugs.add(slug.toLowerCase());
    lastNovelSlug = slug;
    return slug;
  }

  function rememberChapter(novelSlug, chapterSlug, href) {
    if (!novelSlug || !chapterSlug || !href) return;
    if (knownChapters.size > 2000) knownChapters.clear();
    const novel = String(novelSlug).toLowerCase();
    const chapter = String(chapterSlug).toLowerCase();
    knownChapters.set(`${novel}|${chapter}`, href);
    knownChapters.set(chapter, href);
  }

  function sleep(milliseconds) {
    return new Promise((resolve) => {
      if (typeof globalThis.setTimeout === "function") globalThis.setTimeout(resolve, milliseconds);
      else resolve();
    });
  }

  function decodeEntities(value) {
    const named = { amp: "&", apos: "'", gt: ">", lt: "<", nbsp: " ", quot: '"' };
    return String(value || "")
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#([0-9]+);/g, (_, decimal) => String.fromCodePoint(parseInt(decimal, 10)))
      .replace(/&([a-z]+);/gi, (match, name) => named[name.toLowerCase()] || match);
  }

  function cleanText(value) {
    if (typeof value !== "string") return "";
    return decodeEntities(value
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "))
      .replace(/[ \t]+/g, " ")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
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

  function allowedHost(hostname) {
    const host = String(hostname || "").toLowerCase();
    return host === "noveldelaube.com" || host.endsWith(".noveldelaube.com");
  }

  function absoluteURL(value, base) {
    if (typeof value !== "string") return "";
    const input = value.trim();
    if (!input) return "";
    try {
      const url = new URL(input, base || BASE_URL);
      if (url.protocol !== "https:" || !allowedHost(url.hostname)) return "";
      url.hash = "";
      return url.toString();
    } catch (_) {
      return "";
    }
  }

  function novelURL(slug) {
    return `${BASE_URL}${CATALOGUE_PATH}/${slug}`;
  }

  // Library rows can wrap the saved identifier in a plain string, a quoted
  // string, a JSON object, a percent-encoded URL or a source-prefixed value.
  // Unwrap these forms without ever trusting them as a request URL.
  function unwrapIdentifier(value) {
    let current = value;
    for (let depth = 0; depth < 4; depth += 1) {
      if (current && typeof current === "object" && !Array.isArray(current)) {
        const next = [current.id, current.href, current.url, current.slug, current.key, current.value]
          .find((candidate) => typeof candidate === "string" && candidate.trim());
        if (!next) return "";
        current = next;
        continue;
      }
      if (typeof current !== "string") return "";
      const text = current.trim();
      if (!text) return "";
      if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("{") && text.endsWith("}"))) {
        try {
          const parsed = JSON.parse(text);
          if (parsed !== current && (typeof parsed === "string" || (parsed && typeof parsed === "object"))) {
            current = parsed;
            continue;
          }
        } catch (_) {
          // Not a JSON envelope; keep the raw text.
        }
      }
      if (/%3a/i.test(text) && /%2f/i.test(text)) {
        try {
          const decoded = decodeURIComponent(text).trim();
          if (decoded && decoded !== text) {
            current = decoded;
            continue;
          }
        } catch (_) {
          // Not a percent-encoded URL; keep the raw text.
        }
      }
      return text;
    }
    return "";
  }

  function isNovelSlugCandidate(part) {
    if (!SLUG_PATTERN.test(part)) return false;
    if (OPAQUE_LIBRARY_ID.test(part)) return false;
    const lowered = part.toLowerCase();
    if (IDENTITY_TOKENS.has(lowered) || EDITION_TOKENS.has(lowered)) return false;
    return !/^(?:tome|chapitre|chapter)[-_]/i.test(part);
  }

  function slugFromURL(url) {
    const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);
    if (segments.length === 0) return "";
    const first = segments[0].toLowerCase();
    // /notre_catalogue/<slug>[/<tome>/<chapter>] and
    // /creations_originales/<slug>[/<tome>/<chapter>]: a novel URL and any of
    // its chapter URLs resolve to the same novel slug.
    if (first === "notre_catalogue" || first === "creations_originales") {
      const slug = segments[1] || "";
      return SLUG_PATTERN.test(slug) && !IDENTITY_TOKENS.has(slug.toLowerCase()) ? slug : "";
    }
    // /<slug>
    if (segments.length === 1 && SLUG_PATTERN.test(segments[0]) && !IDENTITY_TOKENS.has(segments[0].toLowerCase())) {
      return segments[0];
    }
    return "";
  }

  function normalizeNovelSlug(value) {
    const input = unwrapIdentifier(value);
    if (!input) {
      // A Library reload can drop the identifier it was given with; the last
      // validated novel of this runtime is then the only safe answer.
      if (lastNovelSlug) return lastNovelSlug;
      throw new Error("NovelDeLAube identifier is invalid.");
    }
    const lowered = input.toLowerCase();
    if (IDENTITY_TOKENS.has(lowered)) {
      if (lastNovelSlug) return lastNovelSlug;
      throw new Error("NovelDeLAube identifier is invalid.");
    }
    for (const prefix of SOURCE_ID_PREFIXES) {
      for (const separator of ["::", ":", "/", "|"]) {
        const head = prefix + separator;
        if (lowered.startsWith(head)) {
          const rest = input.slice(head.length).trim();
          if (rest && rest.toLowerCase() !== lowered) return normalizeNovelSlug(rest);
        }
      }
    }
    // Some saved keys prefix the type of the record: "novel:<slug>".
    const typed = input.match(/^(?:novel|novels|work|book|title)[:/|]+(.+)$/i);
    if (typed && typed[1].trim() && typed[1].trim().toLowerCase() !== lowered) {
      return normalizeNovelSlug(typed[1]);
    }
    const base = input.split(/[?#]/, 1)[0].trim();
    if (!base) {
      if (lastNovelSlug) return lastNovelSlug;
      throw new Error("NovelDeLAube identifier is invalid.");
    }
    // Opaque Library keys (local UUIDs) cannot name a novel.
    if (OPAQUE_LIBRARY_ID.test(base)) {
      if (lastNovelSlug) return lastNovelSlug;
      throw new Error("NovelDeLAube identifier is invalid.");
    }
    if (SLUG_PATTERN.test(base)) {
      const loweredBase = base.toLowerCase();
      if (/^(?:tome|chapitre|chapter)[-_]/i.test(base)) {
        // A bare chapter or tome token is never a novel slug and must never
        // replace the last remembered novel slug.
        if (lastNovelSlug) return lastNovelSlug;
        throw new Error("NovelDeLAube identifier is invalid.");
      }
      if (IDENTITY_TOKENS.has(loweredBase) || EDITION_TOKENS.has(loweredBase)) {
        if (lastNovelSlug) return lastNovelSlug;
        throw new Error("NovelDeLAube identifier is invalid.");
      }
      return base;
    }
    // A novel URL can sit inside a longer library key. Accept it only when
    // the host is exactly noveldelaube.com (or one of its subdomains).
    const embedded = input.match(/(?:^|[^a-z0-9.-])(?:https?:\/\/)?(?:[a-z0-9-]+\.)*noveldelaube\.com(?::\d+)?\/(?:notre_catalogue|creations_originales)\/([A-Za-z0-9][A-Za-z0-9_.~-]{0,120})/i);
    if (embedded) return embedded[1];
    const parts = input.split(/[|,;]+/).map((part) => part.trim()).filter(Boolean);
    if (parts.length > 1) {
      const candidates = parts.filter(isNovelSlugCandidate);
      // A slug already validated by this runtime always wins over unknown
      // tokens glued next to it by a Library key.
      const knownPart = candidates.find((part) => knownSlugs.has(part.toLowerCase()));
      if (knownPart) return knownPart;
      // Otherwise take the last plausible slug, skipping trailing edition or
      // language tokens such as "noveldelaube-v1|slug|default".
      const slugPart = [...candidates].reverse()[0];
      if (slugPart) return slugPart;
      for (const part of parts) {
        const embeddedPart = part.match(/noveldelaube\.com(?::\d+)?\/(?:notre_catalogue|creations_originales)\/([A-Za-z0-9][A-Za-z0-9_.~-]{0,120})/i);
        if (embeddedPart) return embeddedPart[1];
      }
      if (parts.some((part) => OPAQUE_LIBRARY_ID.test(part)) && lastNovelSlug) return lastNovelSlug;
    }
    // Relative chapter reference: "<slug>/tome_1/chapitre-un" or "<slug>/chapitre-un".
    const relativeChapter = base.match(/^([A-Za-z0-9][A-Za-z0-9_.~-]{0,120})\/(?:(?:tome_\d+|(?:chapitre|chapter)[-_][^/]+)\/)*(?:tome_\d+|(?:chapitre|chapter)[-_][^/]+)\/?$/i);
    if (relativeChapter) return relativeChapter[1];
    let candidate = input;
    if (candidate.startsWith("//")) candidate = `https:${candidate}`;
    else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) && /^(?:www\.)?noveldelaube\.com(?:\/|$)/i.test(candidate)) {
      candidate = `https://${candidate}`;
    }
    let url;
    try {
      url = new URL(candidate, BASE_URL);
    } catch (_) {
      throw new Error("NovelDeLAube identifier is invalid.");
    }
    if (url.protocol !== "https:" || !allowedHost(url.hostname)) {
      throw new Error("NovelDeLAube identifier host or URL is not allowed.");
    }
    url.hash = "";
    const slug = slugFromURL(url);
    if (slug) return slug;
    throw new Error("NovelDeLAube identifier is not a novel URL.");
  }

  function novelPageURL(value) {
    const slug = normalizeNovelSlug(value);
    const input = unwrapIdentifier(value);
    if (input.includes(ORIGINALS_PATH) || originalSlugs.has(slug.toLowerCase())) {
      return `${BASE_URL}${ORIGINALS_PATH}/${slug}`;
    }
    return novelURL(slug);
  }

  // The identity we hand back must match what the caller stored: the Library,
  // the title screen and the reader key their rows by it. A caller that passes
  // a novel URL gets that URL back; a caller that passes the bare slug keeps
  // the slug.
  function novelIdentity(value, slug) {
    const input = unwrapIdentifier(value);
    if (!input) return slug;
    if (/^(?:https?:)?\/\//i.test(input) || /^(?:www\.)?noveldelaube\.com(?:\/|$)/i.test(input)) {
      const candidate = input.startsWith("//") ? `https:${input}`
        : /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`;
      const absolute = absoluteURL(candidate);
      if (absolute) {
        try {
          if (slugFromURL(new URL(absolute)).toLowerCase() === slug.toLowerCase()) return absolute;
        } catch (_) {
          // Not a novel URL; keep the slug.
        }
      }
    }
    return slug;
  }

  async function fetchNovelPage(id) {
    const slug = normalizeNovelSlug(id);
    const pageURL = novelPageURL(id);
    try {
      return { slug, pageURL, html: await requestHTML(pageURL) };
    } catch (error) {
      const originalURL = `${BASE_URL}${ORIGINALS_PATH}/${slug}`;
      // "Créations originales" pages live under /creations_originales/, but a
      // bare slug identifier carries no path: retry there once before failing.
      if (pageURL !== originalURL && /HTTP 404/.test(String(error && error.message))) {
        const html = await requestHTML(originalURL);
        originalSlugs.add(slug.toLowerCase());
        return { slug, pageURL: originalURL, html };
      }
      throw error;
    }
  }

  function chapterReferenceFromURL(url) {
    if (url.protocol !== "https:" || !allowedHost(url.hostname)) {
      throw new Error("NovelDeLAube chapter host or URL is not allowed.");
    }
    const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);
    if (segments.length < 3 || (segments[0] !== "notre_catalogue" && segments[0] !== "creations_originales")) {
      throw new Error("NovelDeLAube identifier is not a chapter URL.");
    }
    const novelSlug = segments[1] || "";
    const chapterSlug = segments[segments.length - 1];
    if (!SLUG_PATTERN.test(novelSlug) || IDENTITY_TOKENS.has(novelSlug.toLowerCase()) || !CHAPTER_SLUG_PATTERN.test(chapterSlug)) {
      throw new Error("NovelDeLAube chapter identifier is invalid.");
    }
    return { novelSlug, chapterSlug, href: url.toString().split("#")[0] };
  }

  // Library rows, route parameters and saved references can hand back the
  // chapter URL as a plain string, a quoted JSON string, a JSON object, a
  // percent-encoded URL, a composite key or a relative path. All of these
  // resolve to the same chapter reference.
  function normalizeChapterReference(value) {
    const input = unwrapIdentifier(value);
    if (!input) throw new Error("NovelDeLAube chapter identifier is invalid.");
    const clean = input.split(/[?#]/, 1)[0].trim();
    if (!clean) throw new Error("NovelDeLAube chapter identifier is invalid.");
    const parseURL = (candidate) => {
      let url;
      try {
        url = new URL(candidate, `${BASE_URL}/`);
      } catch (_) {
        throw new Error("NovelDeLAube chapter identifier is invalid.");
      }
      url.hash = "";
      return chapterReferenceFromURL(url);
    };
    if (/^(?:https?:)?\/\//i.test(clean) || /^(?:www\.)?noveldelaube\.com(?:\/|$)/i.test(clean)) {
      const candidate = clean.startsWith("//") ? `https:${clean}`
        : /^[a-z][a-z0-9+.-]*:\/\//i.test(clean) ? clean : `https://${clean}`;
      return parseURL(candidate);
    }
    // A chapter URL can sit inside a composite Library key such as
    // "noveldelaube-v1|<uuid>|https://noveldelaube.com/.../chapitre-un".
    const embedded = clean.match(/(?:www\.)?noveldelaube\.com(?::\d+)?\/(?:notre_catalogue|creations_originales)\/[A-Za-z0-9][A-Za-z0-9_.~%-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.~%-]*){2,}/i);
    if (embedded) return parseURL(`https://${embedded[0]}`);
    const parts = clean.split(/[|,;]+/).map((part) => part.trim()).filter(Boolean);
    if (parts.length > 1) {
      for (const part of parts) {
        if (/^(?:https?:)?\/\//i.test(part) || /^(?:www\.)?noveldelaube\.com(?:\/|$)/i.test(part)) {
          const candidate = part.startsWith("//") ? `https:${part}`
            : /^[a-z][a-z0-9+.-]*:\/\//i.test(part) ? part : `https://${part}`;
          return parseURL(candidate);
        }
      }
      for (const part of parts) {
        if (/^\/?(?:notre_catalogue|creations_originales)\//i.test(part)) return parseURL(part);
      }
      const novelIndex = parts.findIndex((part) => isNovelSlugCandidate(part));
      if (novelIndex >= 0) {
        const novelSlug = parts[novelIndex];
        const tail = parts.slice(novelIndex + 1).filter((part) => {
          const lower = part.toLowerCase();
          return !IDENTITY_TOKENS.has(lower) && !EDITION_TOKENS.has(lower) &&
            !OPAQUE_LIBRARY_ID.test(part) && !SOURCE_ID_PREFIXES.includes(lower);
        });
        if (tail.length > 0 && tail.every((part) => CHAPTER_SLUG_PATTERN.test(part))) {
          const chapterSlug = tail[tail.length - 1];
          const known = knownChapters.get(`${novelSlug.toLowerCase()}|${chapterSlug.toLowerCase()}`);
          if (known) return parseURL(known);
          const prefix = clean.includes(ORIGINALS_PATH) || originalSlugs.has(novelSlug.toLowerCase())
            ? ORIGINALS_PATH
            : CATALOGUE_PATH;
          try {
            return parseURL(`${prefix}/${novelSlug}/${tail.join("/")}`);
          } catch (_) {
            // Fall through to the generic error below.
          }
        }
      }
    }
    // Root-relative or plain catalogue path:
    // "notre_catalogue/<slug>/tome_1/chapitre-un".
    if (!/^[a-z][a-z0-9+.-]*:/i.test(clean) && /^\/?(?:notre_catalogue|creations_originales)\//i.test(clean)) {
      return parseURL(clean);
    }
    // Relative chapter reference without the catalogue prefix:
    // "<slug>/tome_1/chapitre-un" or "<slug>/chapitre-un".
    const relative = clean.match(/^([A-Za-z0-9][A-Za-z0-9_.~-]{0,120})\/(.+)$/);
    if (relative && SLUG_PATTERN.test(relative[1]) && !IDENTITY_TOKENS.has(relative[1].toLowerCase())) {
      const novelSlug = relative[1];
      const prefix = clean.includes(ORIGINALS_PATH) || originalSlugs.has(novelSlug.toLowerCase())
        ? ORIGINALS_PATH
        : CATALOGUE_PATH;
      try {
        return parseURL(`${prefix}/${novelSlug}/${relative[2]}`);
      } catch (_) {
        // Fall through to the generic error below.
      }
    }
    // A bare chapter slug ("chapitre-un") resolves only if this runtime has
    // already seen its chapter URL.
    if (CHAPTER_SLUG_PATTERN.test(clean)) {
      const known = knownChapters.get(clean.toLowerCase());
      if (known) return parseURL(known);
    }
    throw new Error("NovelDeLAube chapter identifier is invalid.");
  }

  function isChallengePage(body) {
    return /(?:cf-chl-|cf-turnstile|challenge-platform|just a moment|access denied|verify you are human)/i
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
    if (typeof globalThis.fetchv2 !== "function") throw new Error("NovelDeLAube requires the fetchv2 bridge.");
    const requestURL = absoluteURL(url);
    if (!requestURL) throw new Error("NovelDeLAube request URL is not public or host-confined.");
    // Some clients resolve or redirect the apex and www hosts differently.
    // When the first host fails, retry the same path on the other host
    // before giving up: one extra request, only on failure.
    const candidates = [requestURL];
    try {
      const parsed = new URL(requestURL);
      if (parsed.hostname === "noveldelaube.com") {
        parsed.hostname = "www.noveldelaube.com";
        const alternate = parsed.toString();
        if (alternate !== requestURL) candidates.push(alternate);
      }
    } catch (_) {
      // Fall through with the single validated candidate.
    }
    let lastError = null;
    for (const candidate of candidates) {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (attempt > 1) await sleep(700 * (attempt - 1));
        try {
          const response = await globalThis.fetchv2(
            candidate,
            { ...DEFAULT_HEADERS },
            "GET",
            null,
            { followRedirects: true, maxBytesHint: MAX_RESPONSE_BYTES, responseClass: "html" },
          );
          const status = Number(response && response.status);
          if (!response || response.bodyDropped) throw new Error("NovelDeLAube response exceeded the module limit.");
          const finalURL = response.finalUrl || response.url;
          if (finalURL && !absoluteURL(finalURL)) {
            throw new Error("NovelDeLAube redirected to a non-public or unapproved host.");
          }
          if (response.ok === false || (status && (status < 200 || status >= 300))) {
            lastError = new Error(`NovelDeLAube request failed with HTTP ${status || "error"}.`);
            if (!RETRYABLE_STATUS.has(status)) break;
            continue;
          }
          const body = await responseBody(response);
          if (!body) throw new Error("NovelDeLAube returned an empty response.");
          if (isChallengePage(body)) throw new Error("NovelDeLAube returned a browser challenge.");
          return body;
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          if (/challenge|exceeded the module limit/i.test(lastError.message)) break;
        }
      }
      if (lastError && /challenge|exceeded the module limit/i.test(lastError.message)) break;
    }
    throw lastError || new Error("NovelDeLAube request failed.");
  }

  function parseCatalogueList(html) {
    const items = [];
    const seen = new Set();
    const pattern = /\{"@type":"ListItem","position":\d+,"url":"((?:[^"\\]|\\.)*)","name":"((?:[^"\\]|\\.)*)"\}/g;
    let match;
    while ((match = pattern.exec(html)) !== null) {
      let rawURL = "";
      let rawName = "";
      try {
        rawURL = JSON.parse(`"${match[1]}"`);
        rawName = JSON.parse(`"${match[2]}"`);
      } catch (_) {
        continue;
      }
      const href = absoluteURL(rawURL);
      if (!href) continue;
      let slug = "";
      try {
        slug = normalizeNovelSlug(href);
      } catch (_) {
        continue;
      }
      const title = cleanText(rawName).replace(/^📕\s*/, "");
      if (!title || seen.has(slug)) continue;
      seen.add(slug);
      items.push({ slug, href, title });
    }
    return items;
  }

  function parseCards(html, pageURL) {
    // Catalogue cards observed live: <div class="card kado_project ...">
    // carrying the cover <img>, an <h3> title, labelled fields, and a
    // "voirplus-project" link. Cards are split on the container opener so
    // one malformed card can never poison its neighbours.
    const items = [];
    const seen = new Set();
    const segments = String(html || "").split('<div class="card kado_project');
    for (let index = 1; index < segments.length; index += 1) {
      const card = segments[index];
      const link = card.match(/<a[^>]*class="[^"]*voirplus-project[^"]*"[^>]*href="([^"]+)"[^>]*>/i)
        || card.match(/<a[^>]*href="([^"]+)"[^>]*class="[^"]*voirplus-project[^"]*"[^>]*>/i);
      if (!link) continue;
      const href = absoluteURL(decodeEntities(link[1]).trim(), pageURL);
      if (!href) continue;
      let slug = "";
      try {
        slug = normalizeNovelSlug(href);
      } catch (_) {
        continue;
      }
      if (seen.has(slug)) continue;
      const title = cleanText((card.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i) || [])[1] || "").replace(/^📕\s*/, "");
      if (!title) continue;
      const imageTag = card.match(/<img[^>]*src="([^"]+)"[^>]*>/i);
      const image = imageTag ? absoluteURL(decodeEntities(imageTag[1]).trim(), pageURL) : "";
      const author = fieldValue(card, "Auteur") || fieldValue(card, "Artiste");
      const genreText = fieldValue(card, "Genre");
      const genres = genreText ? genreText.split(",").map((genre) => cleanText(genre)).filter(Boolean) : [];
      const rawStatus = fieldValue(card, "État du projet") || fieldValue(card, "Etat du projet");
      const entry = { slug, href, title, image, author, genres, status: rawStatus };
      const item = safeCatalogueItem(entry);
      if (!item) continue;
      seen.add(slug);
      items.push(item);
    }
    return items;
  }

  function parseLooseList(html, pageURL) {
    // Last-resort heuristic, documented as such: every catalogue card
    // carries exactly one <h3> title followed by its "voirplus" link, so
    // titles and links are zipped in document order. Items carry no cover
    // here; a title without a cover still beats an empty Browse screen.
    const titles = [];
    const titlePattern = /<h3[^>]*>([\s\S]*?)<\/h3>/gi;
    let titleMatch;
    while ((titleMatch = titlePattern.exec(String(html || ""))) !== null) {
      const title = cleanText(titleMatch[1]).replace(/^📕\s*/, "");
      if (title) titles.push(title);
    }
    const hrefs = [];
    const linkPattern = /<a[^>]*href="([^"]+)"[^>]*>\s*Voir plus[^<]*<\/a>/gi;
    let linkMatch;
    while ((linkMatch = linkPattern.exec(String(html || ""))) !== null) {
      hrefs.push(decodeEntities(linkMatch[1]).trim());
    }
    const items = [];
    const seen = new Set();
    const count = Math.min(titles.length, hrefs.length);
    for (let index = 0; index < count; index += 1) {
      const href = absoluteURL(hrefs[index], pageURL);
      if (!href) continue;
      let slug = "";
      try {
        slug = normalizeNovelSlug(href);
      } catch (_) {
        continue;
      }
      if (seen.has(slug)) continue;
      const entry = { slug, href, title: titles[index], image: "", genres: [] };
      const item = safeCatalogueItem(entry);
      if (!item) continue;
      seen.add(slug);
      items.push(item);
    }
    return items;
  }

  function safeCatalogueItem(entry) {
    if (!entry || typeof entry !== "object") return null;
    try {
      const rawTitle = cleanText(entry.title);
      if (!rawTitle) return null;
      const slug = normalizeNovelSlug(entry.slug);
      const href = absoluteURL(entry.href);
      if (!href) return null;
      // Explicit sexual markers are excluded everywhere, including title
      // and genre labels. Broad maturity/romance-subgenre tags (Ecchi,
      // Harem, Yuri, Mature, Romance, Fantasy, School Life) are mainstream
      // on this catalogue and never block a title on their own.
      const genres = Array.isArray(entry.genres)
        ? [...new Set(entry.genres.map((genre) => cleanText(genre)).filter(Boolean))]
        : [];
      if ([...genres, rawTitle].some(hasUnsafeMarker)) return null;
      const title = displayTitle(rawTitle);
      const author = cleanText(entry.author);
      const rawStatus = cleanText(entry.status);
      const image = absoluteURL(entry.image) || "";
      const item = {
        id: slug,
        href,
        url: href,
        title,
        image,
        cover: image,
        author,
        authors: author ? [author] : [],
        genres,
        status: STATUS_MAP[rawStatus.toLowerCase()] || rawStatus,
        language: "fr",
      };
      return item;
    } catch (_) {
      return null;
    }
  }

  async function feedPage(feed, page = 1) {
    // Page numbers are coerced, never rejected: some clients paginate from
    // zero and a crash here would take down the whole Discover screen.
    const requestedPage = Math.max(1, Number(page) || 1);
    if (!Object.prototype.hasOwnProperty.call(FEEDS, feed)) {
      throw new Error("NovelDeLAube discovery feed is unknown.");
    }
    // The catalogue lives on a single page; only page 1 carries items.
    if (requestedPage !== 1) return { items: [], hasMore: false };
    // Browsing must never crash the source screen: any fetch or parse
    // failure degrades to an empty list. Challenge, login and malformed
    // content on detail/chapter paths still fail closed elsewhere.
    try {
      const pageURL = `${BASE_URL}${FEED_PATHS[feed]}`;
      const html = await requestHTML(pageURL);
      const cards = parseCards(html, pageURL);
      if (cards.length > 0) return { items: cards, hasMore: false };
      const loose = parseLooseList(html, pageURL);
      if (loose.length > 0) return { items: loose, hasMore: false };
      const listed = parseCatalogueList(html)
        .map((listedEntry) => safeCatalogueItem({ ...listedEntry, image: "", genres: [] }))
        .filter(Boolean);
      return { items: listed, hasMore: false };
    } catch (_) {
      return { items: [], hasMore: false };
    }
  }

  async function safeFeed(feed, page) {
    try {
      return await feedPage(feed, page);
    } catch (_) {
      return { items: [], hasMore: false };
    }
  }

  async function discoveryHome() {
    try {
      const [all, originals] = await Promise.all([safeFeed("all", 1), safeFeed("originals", 1)]);
      return {
        sections: [
          { id: "all", title: FEEDS.all, items: all.items },
          { id: "originals", title: FEEDS.originals, items: originals.items },
        ],
      };
    } catch (_) {
      return { sections: [] };
    }
  }

  async function discoveryFeed(feedID, page = 1) {
    try {
      return await feedPage(resolveFeed(feedID), page);
    } catch (_) {
      return { items: [], hasMore: false };
    }
  }

  async function searchResults(query, page = 1) {
    const text = String(query || "").trim();
    const requestedPage = Math.max(1, Number(page) || 1);
    if (!text || requestedPage !== 1) return { items: [], hasMore: false };
    // The site exposes no search endpoint: filter the full catalogue
    // client-side with an accent-insensitive substring match.
    const folded = fold(text);
    if (!folded) return { items: [], hasMore: false };
    try {
      const [catalogue, originals] = await Promise.all([safeFeed("all", 1), safeFeed("originals", 1)]);
      const seen = new Set();
      const items = [];
      for (const item of [...catalogue.items, ...originals.items]) {
        // Match the display title as well as the source slug, so an aliased
        // novel is found under both its original and its display title.
        if (seen.has(item.id) || (!fold(item.title).includes(folded) && !fold(item.id).includes(folded))) continue;
        seen.add(item.id);
        items.push(item);
      }
      return { items, hasMore: false };
    } catch (_) {
      return { items: [], hasMore: false };
    }
  }

  function fieldValue(html, label) {
    // Labels render as "Genre<!-- -->:" on novel pages and "Genre :" on
    // catalogue cards; both shapes are accepted.
    const pattern = new RegExp(
      `<div[^>]*>\\s*${label}\\s*(?:<!-- -->)?\\s*:</div>\\s*<div[^>]*>([\\s\\S]*?)</div>`,
      "i",
    );
    const match = String(html || "").match(pattern);
    return match ? cleanText(match[1]) : "";
  }

  function metaContent(html, attribute, name) {
    const tag = String(html || "").match(
      new RegExp(`<meta[^>]*${attribute}=["']${name}["'][^>]*>`, "i"),
    );
    if (!tag) return "";
    const content = tag[0].match(/content=(["'])((?:[^"'\\]|\\.)*)\1/i);
    return content ? decodeEntities(content[2]) : "";
  }

  function assertSafeGenres(genres, title) {
    if (!Array.isArray(genres) || genres.length === 0) {
      throw new Error("NovelDeLAube safety metadata is missing.");
    }
    const values = [...genres, title];
    if (values.some(hasUnsafeMarker)) throw new Error("NovelDeLAube title failed the safety filter.");
    return genres;
  }

  async function extractDetails(id) {
    const slug = normalizeNovelSlug(id);
    const identity = novelIdentity(id, slug);
    rememberSlug(slug);
    const cacheKey = slug.toLowerCase();
    if (detailsCache.has(cacheKey)) {
      const cached = detailsCache.get(cacheKey);
      return identity === slug ? cached : { ...cached, id: identity };
    }
    const { html, pageURL } = await fetchNovelPage(id);
    const pageTitle = cleanText((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || "")
      .replace(/\s*[|-]\s*Novel de l'Aube.*$/i, "")
      .replace(/^📕\s*/, "");
    const rawTitle = pageTitle || cleanText(slug.replace(/_/g, " "));
    if (!rawTitle) throw new Error("NovelDeLAube title is empty after cleaning.");
    const author = fieldValue(html, "Auteur") || fieldValue(html, "Artiste");
    const genreText = fieldValue(html, "Genre");
    const genres = genreText ? genreText.split(",").map((genre) => cleanText(genre)).filter(Boolean) : [];
    assertSafeGenres(genres, rawTitle);
    const title = displayTitle(rawTitle);
    const rawStatus = fieldValue(html, "État du projet") || fieldValue(html, "Etat du projet");
    const status = STATUS_MAP[rawStatus.toLowerCase()] || rawStatus;
    let description = "";
    const synopsis = html.match(/Synopsis<\/[^>]*>([\s\S]{0,4000}?)(?:<h[1-6][^>]*>|Présentation des personnages|Trailer)/i);
    if (synopsis) description = cleanText(synopsis[1]);
    if (!description) description = metaContent(html, "name", "description") || metaContent(html, "property", "og:description");
    let image = absoluteURL(metaContent(html, "property", "og:image"), pageURL);
    if (!image) {
      const projectImage = html.match(/<img[^>]*src="((?:\/images\/(?:projets|image_project)\/[^"]+)|https:\/\/[^"]+)"[^>]*>/i);
      if (projectImage) image = absoluteURL(decodeEntities(projectImage[1]), pageURL);
    }
    const href = absoluteURL(pageURL);
    const details = {
      id: slug,
      href,
      url: href,
      title,
      description,
      image,
      cover: image,
      author,
      authors: author ? [author] : [],
      genres: [...new Set(genres)],
      status,
      language: "fr",
    };
    detailsCache.set(cacheKey, details);
    return identity === slug ? details : { ...details, id: identity };
  }

  function parseTomeChapters(html, pageURL) {
    const segments = [];
    const heading = /Tome\s+(\d+)\s*-\s*([^<]{1,200})</gi;
    let match;
    let lastIndex = 0;
    let currentTome = null;
    const flush = (end) => {
      segments.push({ tome: currentTome, html: String(html).slice(lastIndex, end) });
    };
    while ((match = heading.exec(html)) !== null) {
      flush(match.index);
      currentTome = { number: Number(match[1]), title: cleanText(match[2]) };
      lastIndex = match.index + match[0].length;
    }
    flush(html.length);
    const chapters = [];
    for (const segment of segments) {
      const anchor = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let link;
      while ((link = anchor.exec(segment.html)) !== null) {
        const href = absoluteURL(decodeEntities(link[1]).trim(), pageURL);
        if (!href) continue;
        let ref = null;
        try {
          ref = normalizeChapterReference(href);
        } catch (_) {
          continue;
        }
        if (ref.chapterSlug.toLowerCase() === "illustrations") continue;
        const title = cleanText(link[2]);
        if (!title) continue;
        chapters.push({ ref, title, tome: segment.tome });
      }
    }
    return chapters;
  }

  // Fallback volume detector for flat chapter lists without Tome headings.
  // A new volume starts at 1 and increments when a volume opener (Prologue,
  // Chapitre 1, ...) follows a volume closer (Postface, Épilogue, Bonus),
  // or when chapter numbers reset/decrease. "Fin du ..." style mid-volume
  // titles are deliberately NOT closers.
  const VOLUME_START = /^(prologue|chapitre\s*1\b|chapter\s*1\b|life\s*0\b|acte\s*1\b|partie\s*1\b)/i;
  const VOLUME_END = /^(postface|epilogue|extra|bonus|conclusion|afterword)/i;

  function chapterTrailingNumber(title) {
    const match = String(title || "").match(/(\d+)(?!.*\d)/);
    return match ? Number(match[1]) : null;
  }

  function assignFallbackVolumes(chapters) {
    let volume = 1;
    let prevEnd = false;
    let prevNumber = null;
    return chapters.map((chapter, index) => {
      const title = chapter.title;
      const isStart = VOLUME_START.test(title);
      const isEnd = VOLUME_END.test(title);
      const number = chapterTrailingNumber(title);
      if (index > 0 && isStart && prevEnd) {
        volume += 1;
      } else if (index > 0 && prevNumber !== null && number !== null && number < prevNumber) {
        volume += 1;
      }
      prevEnd = isEnd;
      prevNumber = number;
      return { ref: chapter.ref, title, volume };
    });
  }

  function withVolumePrefix(title, volume) {
    if (/^\s*tome\s*\d+\s*-/i.test(title)) return title;
    return `Tome ${volume} - ${title}`;
  }

  async function extractChapters(id) {
    const slug = normalizeNovelSlug(id);
    rememberSlug(slug);
    const cacheKey = slug.toLowerCase();
    if (chaptersCache.has(cacheKey)) return chaptersCache.get(cacheKey);
    await extractDetails(id);
    const pageURL = novelPageURL(id);
    const html = await requestHTML(pageURL);
    const parsed = parseTomeChapters(html, pageURL);
    if (parsed.length === 0) throw new Error("NovelDeLAube returned no chapter list.");
    // Chapters under a Tome heading use its number; runs without any
    // heading (flat lists, or a leading run before the first heading) go
    // through the fallback detector starting at volume 1.
    const withVolumes = [];
    let run = [];
    const flushRun = () => {
      if (run.length === 0) return;
      for (const chapter of assignFallbackVolumes(run)) {
        withVolumes.push({ ref: chapter.ref, title: withVolumePrefix(chapter.title, chapter.volume) });
      }
      run = [];
    };
    for (const chapter of parsed) {
      if (chapter.tome) {
        flushRun();
        withVolumes.push({ ref: chapter.ref, title: withVolumePrefix(chapter.title, chapter.tome.number) });
      } else {
        run.push(chapter);
      }
    }
    flushRun();
    const seen = new Set();
    const output = [];
    let number = 0;
    for (const chapter of withVolumes) {
      if (seen.has(chapter.ref.href)) continue;
      seen.add(chapter.ref.href);
      number += 1;
      rememberChapter(chapter.ref.novelSlug, chapter.ref.chapterSlug, chapter.ref.href);
      output.push({
        id: chapter.ref.href,
        href: chapter.ref.href,
        url: chapter.ref.href,
        number,
        title: chapter.title,
        language: "fr",
      });
    }
    chaptersCache.set(cacheKey, output);
    return output;
  }

  function unescapeFlightPayload(payload) {
    try {
      return JSON.parse(`"${payload}"`);
    } catch (_) {
      return payload.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }

  function flightParagraphs(html) {
    let stream = "";
    for (const match of String(html || "").matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)) {
      stream += `${unescapeFlightPayload(match[1])}\n`;
    }
    const found = [];
    // Live chapter pages key <p> payloads with React flight keys such as
    // ".$root.props.children[5]..." and carry a NovelParagraph className
    // after "children". The site-wide 404 template ("Cette page n'existe
    // pas.") uses the legacy null key on every page, so both shapes must be
    // accepted here; 404 lines are filtered as boilerplate in extractText.
    const pattern = /\["\$","p",(?:null|"(?:[^"\\]|\\.)*"),\{"children":("(?:[^"\\]|\\.)*"|\[(?:[^\[\]]|\[[^\[\]]*\])*\])/g;
    let match;
    while ((match = pattern.exec(stream)) !== null) {
      const raw = match[1];
      if (raw.startsWith('"')) {
        try {
          found.push({ index: match.index, text: JSON.parse(raw) });
        } catch (_) {
          continue;
        }
      } else {
        const parts = [];
        for (const text of raw.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
          if (["$", "p", "br", "u", "i", "b", "em", "strong", "span"].includes(text[1])) continue;
          if (/^\$/.test(text[1])) continue;
          try {
            parts.push(JSON.parse(`"${text[1]}"`));
          } catch (_) {
            continue;
          }
        }
        const text = cleanText(parts.join(" "));
        if (text) found.push({ index: match.index, text });
      }
    }
    return found.map((entry) => ({ ...entry, text: cleanText(entry.text) })).filter((entry) => entry.text);
  }

  function longestRun(paragraphs, maxGap) {
    let best = [];
    let current = [];
    let lastIndex = -Infinity;
    for (const paragraph of paragraphs) {
      if (paragraph.index - lastIndex > maxGap) {
        if (current.length > best.length) best = current;
        current = [];
      }
      current.push(paragraph.text);
      lastIndex = paragraph.index;
    }
    if (current.length > best.length) best = current;
    return best;
  }

  function hasNotFoundTemplate(html) {
    // Every page embeds the Next.js 404 template (title "404 - Page
    // introuvable", ara_ara.webp, "perdu dans une autre dimension"). Its
    // presence alone means nothing; it only signals a soft-404 when no real
    // chapter markup accompanies it.
    return /(404\s*-\s*page introuvable|perdu dans une autre dimension|ara_ara\.webp)/i
      .test(String(html || ""));
  }

  function hasChapterContent(html) {
    return /(NovelParagraph|novel-paragraphs|chapter-heading-title|chapter-heading-volume)/i
      .test(String(html || ""));
  }

  function chapterHeading(html, reference) {
    const source = String(html || "");
    const heading = source.match(/class=(['"])[^'"]*chapter-heading-title[^'"]*\1[^>]*>([\s\S]*?)<\/(?:div|h[1-6]|p|span)>/i);
    let title = heading ? cleanText(heading[2]) : "";
    if (!title) {
      title = cleanText((source.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || "")
        .replace(/\s*[|-]\s*Novel de l['’]Aube.*$/i, "")
        .replace(/^📕\s*/, "")
        .trim();
    }
    return title || reference.chapterSlug;
  }

  async function extractText(reference) {
    const ref = normalizeChapterReference(reference);
    if (ref.href.includes(ORIGINALS_PATH)) originalSlugs.add(ref.novelSlug.toLowerCase());
    rememberSlug(ref.novelSlug);
    rememberChapter(ref.novelSlug, ref.chapterSlug, ref.href);
    await extractDetails(ref.novelSlug);
    const html = await requestHTML(ref.href);
    if (!html.includes(ref.chapterSlug)) throw new Error("NovelDeLAube returned mismatched chapter content.");
    // Soft-404 pages return HTTP 200 with the 404 template and no chapter
    // markup. Never return "Tu t'es peut-être perdu dans une autre
    // dimension..." as chapter text: fail closed so the reader shows an
    // error instead of the website's 404 page.
    if (hasNotFoundTemplate(html) && !hasChapterContent(html)) {
      throw new Error("NovelDeLAube chapter was not found (website 404 page).");
    }
    const paragraphs = longestRun(flightParagraphs(html), 2000);
    if (paragraphs.length < 3) throw new Error("NovelDeLAube chapter text is unavailable.");
    const boilerplate = /^(cette page n'existe pas\.?|tu t['’]es peut.+perdu dans une autre dimension|erreur 404\.?|retour (à|a) l'accueil\.?|copyright ©|aurora fantrad|tous droits réservés)/i;
    const content = paragraphs.filter((text) => !boilerplate.test(text)).join("\n\n").trim();
    if (!content) throw new Error("NovelDeLAube chapter text was empty.");
    // A page that yielded only the embedded 404 template is a soft-404,
    // even when the slug echoed in flight params passed the check above.
    if (!hasChapterContent(html) && /perdu dans une autre dimension/i.test(content)) {
      throw new Error("NovelDeLAube chapter was not found (website 404 page).");
    }
    if (new TextEncoder().encode(content).byteLength > MAX_TEXT_BYTES) {
      throw new Error("NovelDeLAube chapter text exceeds the app size limit.");
    }
    // Official text modules return { title, content }: the reader shows the
    // title and reads the content.
    return { title: chapterHeading(html, ref), content };
  }

  const handlers = { searchResults, extractDetails, extractChapters, extractText, discoveryHome, discoveryFeed };
  globalThis.SynthetiqModule = handlers;
  Object.assign(globalThis, handlers);
})();
