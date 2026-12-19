"use strict";

(() => {
  const BASE_URL = "https://novelfrance.fr";
  const API_URL = `${BASE_URL}/api`;
  const SEARCH_PAGE_SIZE = 20;
  // The site API caps pages at 100 chapters; larger asks are clamped to 100.
  // Long novels (3200+ chapters) need a bounded number of requests so the
  // chapter screen opens quickly, including when the app reloads it.
  const CHAPTER_PAGE_SIZE = 100;
  // Same bounded concurrency as the official text modules (lnori, novelfire):
  // two chapter pages per round keep the WebKit bridge below its native limit
  // while a 3000+ chapter list still loads well before the app deadline.
  const CHAPTER_FETCH_CONCURRENCY = 2;
  const MAX_CHAPTER_PAGES = 200;
  const SOURCE_ID_PREFIXES = ["ney73.nvl-fr", "ney73.novelfrance", "novelfrance"];
  // Tokens that identify the source or the record type, never a novel slug.
  // They must be ignored when a library key glues them next to the slug.
  const IDENTITY_TOKENS = new Set([
    "ney73.nvl-fr", "ney73.novelfrance", "ney73", "nvl-fr", "novelfrance",
    "novel", "novels", "work", "book", "title", "source",
  ]);
  // The app wraps Library chapter keys as
  // "books-edition-v1:<b64 family>.<b64 edition>.<b64 record>".
  // Unwrap it so a wrapped key never reaches a request URL.
  const EDITION_KEY_PREFIX = "books-edition-v1:";
  const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  // Library rows are sometimes keyed by a local UUID or a composite key such as
  // "<source>|<slug>|<uuid>". A UUID alone cannot identify a novel on the site,
  // so the last validated novel of this runtime is used for that reload case.
  const OPAQUE_LIBRARY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let lastNovelSlug = "";
  const STATUS_MAP = {
    ongoing: "Ongoing",
    publishing: "Ongoing",
    completed: "Completed",
    complete: "Completed",
    finished: "Completed",
    hiatus: "Hiatus",
    paused: "On hold",
    "on hold": "On hold",
    cancelled: "Cancelled",
    canceled: "Cancelled",
    dropped: "Cancelled",
  };
  const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
  // A bridge call that never settles (closed screen, dropped WebView reply,
  // cancelled native request) must not keep the chapter screen loading
  // forever. Every wait is bounded so the app always gets an answer.
  const REQUEST_TIMEOUT_MS = 10000;
  // Stay inside the manifest timeout (30 s): the app gets a real error before
  // its own native limit can cut the call and leave the screen loading.
  const CHAPTERS_DEADLINE_MS = 25000;
  const EDITION_TOKENS = new Set([
    "default", "original", "main", "none", "null", "undefined",
    "fr", "en", "ja", "ko", "zh", "es", "pt", "it", "de", "ru",
  ]);
  const RETRYABLE_STATUS = new Set([403, 408, 425, 429, 500, 502, 503, 504]);
  // A novel slug never starts with "chapter-": those are chapter slugs.
  const NOVEL_SLUG_PATTERN = /^(?!chapter-)[a-z0-9][a-z0-9-]{1,180}$/i;
  const CHAPTER_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,180}$/i;
  const DEFAULT_HEADERS = {
    Accept: "application/json",
    "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.5",
    Referer: `${BASE_URL}/`,
  };
  // Explicit sexual-content markers only. Broad audience-maturity and
  // romance-subgenre tags (mature, adulte, harem, ecchi, yaoi, yuri) are
  // deliberately NOT blocked: observed site usage tags mainstream,
  // non-explicit fiction with them (e.g. dark fantasy tagged "Mature",
  // action/romance tagged "Harem"). The module stays rated "unknown",
  // never "safe".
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
  const detailsCache = new Map();
  const detailsLoads = new Map();
  const chaptersCache = new Map();
  const chaptersLoads = new Map();
  const knownSlugs = new Set();

  function rememberSlug(slug) {
    const normalized = String(slug || "").trim().toLowerCase();
    if (!normalized) return "";
    lastNovelSlug = normalized;
    if (knownSlugs.size > 200) knownSlugs.clear();
    knownSlugs.add(normalized);
    return normalized;
  }

  function isNovelSlugCandidate(part) {
    if (!NOVEL_SLUG_PATTERN.test(part)) return false;
    if (/^chapter-/i.test(part)) return false;
    if (OPAQUE_LIBRARY_ID.test(part)) return false;
    const lowered = part.toLowerCase();
    if (IDENTITY_TOKENS.has(lowered) || EDITION_TOKENS.has(lowered)) return false;
    return !/^(?:edition|lang|language)(?:[-_:].*)?$/i.test(lowered);
  }

  function sleep(milliseconds) {
    return new Promise((resolve) => {
      if (typeof globalThis.setTimeout === "function") globalThis.setTimeout(resolve, milliseconds);
      else resolve();
    });
  }

  // Bounds a promise with a timer. Without timer support the promise is
  // returned untouched so the runtime keeps its own native timeout.
  function withTimeout(promise, milliseconds, message) {
    const schedule = globalThis.setTimeout;
    const cancel = globalThis.clearTimeout;
    if (typeof schedule !== "function" || typeof cancel !== "function" || !(milliseconds > 0)) return promise;
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = schedule(() => {
        if (settled) return;
        settled = true;
        reject(new Error(message));
      }, milliseconds);
      Promise.resolve(promise).then(
        (value) => {
          if (settled) return;
          settled = true;
          cancel(timer);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cancel(timer);
          reject(error);
        },
      );
    });
  }

  function decodeEntities(value) {
    const named = {
      amp: "&",
      apos: "'",
      gt: ">",
      lt: "<",
      nbsp: " ",
      quot: '"',
    };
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

  function allowedHost(hostname) {
    const host = String(hostname || "").toLowerCase();
    return host === "novelfrance.fr" || host.endsWith(".novelfrance.fr");
  }

  function absoluteURL(value) {
    if (typeof value !== "string") return "";
    const input = value.trim();
    if (!input) return "";
    try {
      const url = new URL(input, BASE_URL);
      if (url.protocol !== "https:" || !allowedHost(url.hostname)) return "";
      url.hash = "";
      return url.toString();
    } catch (_) {
      return "";
    }
  }

  function novelURL(slug) {
    return `${BASE_URL}/novel/${encodeURIComponent(slug)}`;
  }

  function chapterURL(slug, chapterSlug) {
    return `${novelURL(slug)}/${encodeURIComponent(chapterSlug)}`;
  }

  function decodeSegment(segment) {
    try {
      return decodeURIComponent(segment);
    } catch (_) {
      return segment;
    }
  }

  function decodeBase64Text(value) {
    const input = String(value || "").replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/=]/g, "");
    if (!input) return "";
    const bytes = [];
    let buffer = 0;
    let bits = 0;
    for (const char of input) {
      if (char === "=") break;
      const index = BASE64_ALPHABET.indexOf(char);
      if (index < 0) return "";
      buffer = (buffer << 6) | index;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buffer >> bits) & 0xff);
      }
    }
    if (!bytes.length) return "";
    try {
      if (typeof globalThis.TextDecoder === "function") {
        return new globalThis.TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes)).trim();
      }
    } catch (_) {
      // Fall through to the byte-by-byte decode.
    }
    return bytes.map((byte) => String.fromCharCode(byte)).join("").trim();
  }

  function unwrapEditionKey(value) {
    const text = String(value || "").trim();
    if (text.slice(0, EDITION_KEY_PREFIX.length).toLowerCase() !== EDITION_KEY_PREFIX) return "";
    const segments = text.slice(EDITION_KEY_PREFIX.length).split(".").filter(Boolean);
    // [familyID, editionID, recordID]: the record ID is the last segment.
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const decoded = decodeBase64Text(segments[index]);
      if (decoded) return decoded;
    }
    return "";
  }

  // Library rows can wrap the saved identifier in a plain string, a quoted
  // string, a JSON object, a percent-encoded URL or a source-prefixed value.
  // Unwrap these forms without ever trusting them as a request URL.
  function unwrapIdentifier(value) {
    let current = value;
    for (let depth = 0; depth < 6; depth += 1) {
      if (current && typeof current === "object" && !Array.isArray(current)) {
        const next = [
          current.id, current.href, current.url, current.slug, current.key, current.value,
          current.chapterID, current.remoteSectionID, current.remoteItemID, current.itemID,
          current.resourceURL, current.mangaID, current.remoteID,
        ].find((candidate) => typeof candidate === "string" && candidate.trim());
        if (!next) return "";
        current = next;
        continue;
      }
      if (typeof current !== "string") return "";
      const text = current.trim();
      if (!text) return "";
      if ((text.startsWith('\"') && text.endsWith('\"')) || (text.startsWith("{") && text.endsWith("}"))) {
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
      const editionKey = unwrapEditionKey(text);
      if (editionKey && editionKey !== text) {
        current = editionKey;
        continue;
      }
      if (/%[0-9a-f]{2}/i.test(text)) {
        try {
          const decoded = decodeURIComponent(text).trim();
          if (decoded && decoded !== text) {
            current = decoded;
            continue;
          }
        } catch (_) {
          // Not a percent-encoded value; keep the raw text.
        }
      }
      return text;
    }
    return "";
  }

  function slugFromURL(url) {
    const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);
    if (segments.length === 0) return "";
    const first = segments[0].toLowerCase();
    // /novel/<slug>[/<chapterSlug>]
    if (first === "novel" && segments[1] && NOVEL_SLUG_PATTERN.test(segments[1])) {
      return segments[1].toLowerCase();
    }
    // /api/novels/<slug> or /api/chapters/<slug>[/<chapterSlug>]
    if (first === "api" && segments.length >= 3 && ["novels", "chapters"].includes(segments[1].toLowerCase()) &&
      NOVEL_SLUG_PATTERN.test(segments[2])) {
      return segments[2].toLowerCase();
    }
    // /<slug>/<chapterSlug> or /<slug>
    if ((segments.length === 1 || (segments.length === 2 && /^chapter-[a-z0-9-]+$/i.test(segments[1]))) &&
      first !== "api" && NOVEL_SLUG_PATTERN.test(segments[0])) {
      return segments[0].toLowerCase();
    }
    return "";
  }

  function normalizeNovelSlug(value) {
    const input = unwrapIdentifier(value);
    if (!input) {
      // A Library reload can drop the identifier it was given with; the last
      // validated novel of this runtime is then the only safe answer.
      if (lastNovelSlug) return lastNovelSlug;
      throw new Error("NovelFrance identifier is invalid.");
    }
    const lowered = input.toLowerCase();
    for (const prefix of SOURCE_ID_PREFIXES) {
      for (const separator of ["::", ":", "/", "|", "-", "_"]) {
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
    // Opaque Library keys and bare chapter slugs ("chapter-12") cannot name a
    // novel and must never be remembered as the last novel slug.
    if (OPAQUE_LIBRARY_ID.test(base) || /^chapter-/i.test(base)) {
      if (lastNovelSlug) return lastNovelSlug;
      throw new Error("NovelFrance identifier is invalid.");
    }
    if (NOVEL_SLUG_PATTERN.test(base)) return rememberSlug(base);
    // A novel URL can sit inside a longer library key. Accept it only when
    // the host is exactly novelfrance.fr (or one of its subdomains).
    const embedded = input.match(/(?:^|[^a-z0-9.-])(?:https?:\/\/)?(?:[a-z0-9-]+\.)*novelfrance\.fr(?::\d+)?\/(?:novel|api\/novels|api\/chapters)\/([a-z0-9][a-z0-9-]{1,180})/i);
    if (embedded) return rememberSlug(embedded[1]);
    const parts = input.split(/[|,;]+/).map((part) => part.trim()).filter(Boolean);
    if (parts.length > 1) {
      const candidates = parts.filter(isNovelSlugCandidate);
      // A slug already validated by this runtime always wins over unknown
      // tokens glued next to it by a Library key.
      const knownPart = candidates.find((part) => knownSlugs.has(part.toLowerCase()));
      if (knownPart) return rememberSlug(knownPart);
      // Otherwise take the last plausible slug, skipping trailing edition or
      // language tokens such as "novelfrance|reverend-insanity|default".
      const slugPart = [...candidates].reverse()[0];
      if (slugPart) return rememberSlug(slugPart);
      for (const part of parts) {
        const embeddedPart = part.match(/novelfrance\.fr(?::\d+)?\/(?:novel|api\/novels|api\/chapters)\/([a-z0-9][a-z0-9-]{1,180})/i);
        if (embeddedPart) return rememberSlug(embeddedPart[1]);
      }
      if (parts.some((part) => OPAQUE_LIBRARY_ID.test(part)) && lastNovelSlug) return lastNovelSlug;
    }
    // Relative chapter reference such as "<slug>/chapter-12" or "<slug>:chapter-12".
    const relativeChapter = base.match(/^([a-z0-9][a-z0-9-]{1,180})(?::+|\/)(?:chapter-[a-z0-9-]+)\/?$/i);
    if (relativeChapter) return rememberSlug(relativeChapter[1]);
    let candidate = input;
    if (candidate.startsWith("//")) candidate = `https:${candidate}`;
    else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) && /^(?:www\.)?novelfrance\.fr(?:\/|$)/i.test(candidate)) {
      candidate = `https://${candidate}`;
    }
    let url;
    try {
      url = new URL(candidate, BASE_URL);
    } catch (_) {
      throw new Error("NovelFrance identifier is invalid.");
    }
    if (!["https:", "http:"].includes(url.protocol) || !allowedHost(url.hostname)) {
      throw new Error("NovelFrance identifier host or URL is not allowed.");
    }
    // Library rows and reader navigation can hand back the novel URL, an API
    // URL or one of its chapter URLs; all resolve to the same novel slug.
    const slug = slugFromURL(url);
    if (slug) return rememberSlug(slug);
    throw new Error("NovelFrance identifier is not a novel URL.");
  }

  function normalizeStatus(value) {
    const raw = cleanText(value);
    return STATUS_MAP[raw.toLowerCase()] || raw;
  }

  function chapterReferenceFromPath(pathname) {
    const segments = String(pathname || "").split("/").filter(Boolean).map(decodeSegment);
    const first = segments[0] ? segments[0].toLowerCase() : "";
    let slug = "";
    let chapterSlug = "";
    if (first === "novel" && segments.length === 3) {
      [, slug, chapterSlug] = segments;
    } else if (first === "api" && segments.length === 4 && segments[1].toLowerCase() === "chapters") {
      [, , slug, chapterSlug] = segments;
    } else if (segments.length === 2) {
      [slug, chapterSlug] = segments;
    } else if (segments.length === 1 && /^chapter-[a-z0-9-]+$/i.test(segments[0])) {
      slug = lastNovelSlug;
      chapterSlug = segments[0];
    }
    if (!slug || !NOVEL_SLUG_PATTERN.test(slug) || !CHAPTER_SLUG_PATTERN.test(chapterSlug)) return null;
    return { slug: slug.toLowerCase(), chapterSlug: chapterSlug.toLowerCase() };
  }

  function chapterReferenceFromText(input) {
    const match = input.match(/(?:^|[^a-z0-9.-])(?:https?:\/\/)?(?:[a-z0-9-]+\.)*novelfrance\.fr(?::\d+)?\/(?:novel|api\/chapters)\/([a-z0-9][a-z0-9-]{1,180})\/(chapter-[a-z0-9-]+)\/?/i);
    if (!match) return null;
    return { slug: match[1].toLowerCase(), chapterSlug: match[2].toLowerCase() };
  }

  // A chapter can be opened with the full chapter URL (the historical chapter
  // id kept for reading progress), but also with any relative or composite
  // shape a reader route or Library row can hand back.
  function normalizeChapterReference(value) {
    const input = unwrapIdentifier(value);
    if (!input) throw new Error("NovelFrance chapter identifier is invalid.");
    const clean = input.split(/[?#]/, 1)[0].trim();
    if (!clean) throw new Error("NovelFrance chapter identifier is invalid.");
    if (/^(?:https?:)?\/\//i.test(clean) || /^(?:www\.)?novelfrance\.fr(?:\/|$)/i.test(clean)) {
      const candidate = clean.startsWith("//") ? `https:${clean}`
        : /^[a-z][a-z0-9+.-]*:\/\//i.test(clean) ? clean : `https://${clean}`;
      let url;
      try {
        url = new URL(candidate);
      } catch (_) {
        throw new Error("NovelFrance chapter identifier is invalid.");
      }
      if (url.protocol !== "https:" || !allowedHost(url.hostname)) {
        throw new Error("NovelFrance chapter host or URL is not allowed.");
      }
      const pathReference = chapterReferenceFromPath(url.pathname);
      if (!pathReference) throw new Error("NovelFrance identifier is not a chapter URL.");
      return pathReference;
    }
    // A composite Library key can embed a full chapter URL after source or
    // edition tokens: "<familyID>|<novel>|<chapter URL>".
    const embeddedChapter = chapterReferenceFromText(clean);
    if (embeddedChapter) return embeddedChapter;
    // Composite Library keys: "novelfrance|<slug>|chapter-12", "<slug>|chapter-12".
    const parts = clean.split(/[|,;]+/).map((part) => part.trim()).filter(Boolean);
    if (parts.length > 1) {
      const chapterPart = [...parts].reverse().find((part) => /^chapter-[a-z0-9-]+$/i.test(part));
      if (!chapterPart) throw new Error("NovelFrance identifier is not a chapter URL.");
      const novelPart = parts.filter((part) => part !== chapterPart).join("|");
      const slug = novelPart ? normalizeNovelSlug(novelPart) : lastNovelSlug;
      if (!slug) throw new Error("NovelFrance chapter identifier is invalid.");
      return { slug, chapterSlug: chapterPart.toLowerCase() };
    }
    // Relative forms: "<slug>/chapter-12", "<slug>:chapter-12", "/novel/...".
    const paired = clean.match(/^(.*?)[:/](chapter-[a-z0-9-]+)\/?$/i);
    if (paired) {
      const slug = paired[1].trim() ? normalizeNovelSlug(paired[1]) : lastNovelSlug;
      if (slug) return { slug, chapterSlug: paired[2].toLowerCase() };
    }
    if (/^chapter-[a-z0-9-]+$/i.test(clean)) {
      if (lastNovelSlug) return { slug: lastNovelSlug, chapterSlug: clean.toLowerCase() };
      throw new Error("NovelFrance chapter identifier is invalid.");
    }
    // Root-relative or plain paths: "/novel/<slug>/<chapter>", "<slug>/<chapter>".
    if (!/^[a-z][a-z0-9+.-]*:/i.test(clean)) {
      const pathReference = chapterReferenceFromPath(`/${clean.replace(/^\/+/, "")}`);
      if (pathReference) return pathReference;
    }
    throw new Error("NovelFrance chapter identifier is invalid.");
  }

  function responseBody(response) {
    if (!response) return Promise.resolve("");
    if (typeof response.text === "function") return response.text();
    return Promise.resolve(typeof response.body === "string" ? response.body : response.body || "");
  }

  function isChallengePage(body) {
    return /(?:cf-chl-|cf-turnstile|challenge-platform|just a moment|access denied)/i.test(String(body || "").slice(0, 65536));
  }

  async function requestJSON(url, options = {}) {
    if (typeof globalThis.fetchv2 !== "function") throw new Error("NovelFrance requires the fetchv2 bridge.");
    const requestURL = absoluteURL(url);
    if (!requestURL) throw new Error("NovelFrance request URL is not public or host-confined.");
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (attempt > 1) await sleep(700 * (attempt - 1));
      try {
        const response = await withTimeout(
          globalThis.fetchv2(
            requestURL,
            { ...DEFAULT_HEADERS, ...(options.headers || {}) },
            "GET",
            null,
            {
              followRedirects: true,
              maxBytesHint: options.maxBytesHint || MAX_RESPONSE_BYTES,
              responseClass: "json",
            },
          ),
          REQUEST_TIMEOUT_MS,
          "NovelFrance request timed out.",
        );
        const status = Number(response && response.status);
        if (!response || response.bodyDropped) throw new Error("NovelFrance response exceeded the module limit.");
        const finalURL = response.finalUrl || response.url;
        if (finalURL && !absoluteURL(finalURL)) {
          throw new Error("NovelFrance redirected to a non-public or unapproved host.");
        }
        if (response.ok === false || (status && (status < 200 || status >= 300))) {
          lastError = new Error(`NovelFrance request failed with HTTP ${status || "error"}.`);
          if (!RETRYABLE_STATUS.has(status)) break;
          continue;
        }
        const body = await responseBody(response);
        if (!body) throw new Error("NovelFrance returned an empty response.");
        if (isChallengePage(body)) throw new Error("NovelFrance returned a browser challenge.");
        if (typeof body === "object") return body;
        try {
          return JSON.parse(body);
        } catch (_) {
          throw new Error("NovelFrance returned malformed JSON.");
        }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        // A timed-out bridge call is not retried: abort quickly so a closed
        // or cancelled screen cannot hold the title screen's loading state.
        if (/timed out|challenge|exceeded the module limit|malformed JSON/i.test(lastError.message)) break;
      }
    }
    throw lastError || new Error("NovelFrance request failed.");
  }

  function fold(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/\+/g, " plus ")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function hasUnsafeMarker(value) {
    const normalized = fold(value);
    return UNSAFE_MARKERS.some((marker) => {
      const token = fold(marker);
      return token && (` ${normalized} `).includes(` ${token} `);
    });
  }

  function structuredMetadataValues(novel) {
    const values = [];
    let hasSafetyField = false;
    for (const field of ["genres", "tags"]) {
      if (!Object.prototype.hasOwnProperty.call(novel || {}, field)) continue;
      hasSafetyField = true;
      if (!Array.isArray(novel[field])) throw new Error("NovelFrance safety metadata is malformed.");
      for (const item of novel[field]) {
        let value = "";
        if (typeof item === "string") {
          value = item;
        } else if (item && typeof item === "object" && !Array.isArray(item)) {
          const candidates = [item.name, item.slug].filter((candidate) => candidate !== undefined && candidate !== null);
          if (!candidates.length || candidates.some((candidate) => typeof candidate !== "string")) {
            throw new Error("NovelFrance safety metadata is malformed.");
          }
          value = candidates.find((candidate) => cleanText(candidate)) || "";
        } else {
          throw new Error("NovelFrance safety metadata is malformed.");
        }
        const cleaned = cleanText(value);
        if (!cleaned) throw new Error("NovelFrance safety metadata is empty.");
        values.push(cleaned);
      }
    }
    if (!hasSafetyField || !values.length) throw new Error("NovelFrance safety metadata is missing.");
    return [...new Set(values)];
  }

  function metadataValues(novel) {
    const values = structuredMetadataValues(novel);
    for (const field of ["contentRating", "ageRating"]) {
      if (!Object.prototype.hasOwnProperty.call(novel || {}, field) || novel[field] === null) continue;
      if (typeof novel[field] !== "string" || !cleanText(novel[field])) {
        throw new Error("NovelFrance safety metadata is malformed.");
      }
      values.push(cleanText(novel[field]));
    }
    const title = cleanText(novel && novel.title);
    if (!title) throw new Error("NovelFrance title is empty after cleaning.");
    values.push(title);
    return [...new Set(values)];
  }

  function assertSafeNovel(novel) {
    const values = metadataValues(novel);
    if (values.some(hasUnsafeMarker)) throw new Error("NovelFrance title failed the safety filter.");
    return structuredMetadataValues(novel);
  }

  function validateSearchIdentity(novel) {
    const slug = normalizeNovelSlug(novel && novel.slug);
    if (Object.prototype.hasOwnProperty.call(novel, "id")) {
      const sourceID = novel.id;
      const validStringID = typeof sourceID === "string" && sourceID.trim() && sourceID.length <= 256 && !/[/?#]/.test(sourceID);
      const validNumericID = Number.isSafeInteger(sourceID) && sourceID >= 0;
      if (!validStringID && !validNumericID) throw new Error("NovelFrance search identity is invalid.");
    }
    return slug;
  }

  function safeSearchItem(novel) {
    if (!novel || typeof novel !== "object" || Array.isArray(novel)) return null;
    try {
      const slug = validateSearchIdentity(novel);
      const title = cleanText(novel.title);
      if (!title) throw new Error("NovelFrance title is empty after cleaning.");
      const genres = assertSafeNovel(novel);
      const href = novelURL(slug);
      const author = cleanText(novel.author);
      const image = absoluteURL(novel.coverImage);
      return {
        id: slug,
        href,
        url: href,
        title,
        description: cleanText(novel.description),
        image,
        // Library and Continue Reading screens read different cover keys.
        cover: image,
        poster: image,
        thumbnail: image,
        author,
        authors: author ? [author] : [],
        genres,
        status: normalizeStatus(novel.status),
        language: "fr",
      };
    } catch (_) {
      return null;
    }
  }

  function collectSearchItems(novels) {
    const items = [];
    const seen = new Set();
    for (const novel of novels || []) {
      const item = safeSearchItem(novel);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    return items;
  }

  async function requestSearch(text, skip) {
    const payload = await requestJSON(`${API_URL}/search?q=${encodeURIComponent(text.slice(0, 160))}&skip=${skip}&take=${SEARCH_PAGE_SIZE}`);
    if (!payload || !Array.isArray(payload.novels)) throw new Error("NovelFrance search returned no novel list.");
    if (typeof payload.hasMore !== "boolean") throw new Error("NovelFrance search pagination metadata was invalid.");
    for (const field of ["skip", "total"]) {
      if (Object.prototype.hasOwnProperty.call(payload, field) && (!Number.isSafeInteger(payload[field]) || payload[field] < 0)) {
        throw new Error("NovelFrance search pagination metadata was invalid.");
      }
    }
    if (Object.prototype.hasOwnProperty.call(payload, "take") && (!Number.isSafeInteger(payload.take) || payload.take <= 0)) {
      throw new Error("NovelFrance search pagination metadata was invalid.");
    }
    if (Object.prototype.hasOwnProperty.call(payload, "skip") && payload.skip !== skip) {
      throw new Error("NovelFrance search pagination cursor was invalid.");
    }
    if (Number.isSafeInteger(payload.skip) && Number.isSafeInteger(payload.take) && Number.isSafeInteger(payload.total)) {
      const expectedHasMore = payload.skip + payload.take < payload.total;
      if (payload.hasMore !== expectedHasMore) throw new Error("NovelFrance search pagination metadata was inconsistent.");
    }
    return payload;
  }

  function searchWords(text) {
    const words = [];
    const seen = new Set();
    for (const token of String(text || "").toLowerCase().split(/[^a-z0-9]+/)) {
      if (token.length < 3 || SEARCH_STOPWORDS.has(token) || seen.has(token)) continue;
      seen.add(token);
      words.push(token);
      if (words.length >= 6) break;
    }
    return words;
  }

  async function searchResults(query, page = 1) {
    const text = String(query || "").trim();
    if (!text) return { items: [], hasMore: false };
    const requestedPage = Number(page);
    if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
      throw new Error("NovelFrance search pagination page is invalid.");
    }
    const skip = (requestedPage - 1) * SEARCH_PAGE_SIZE;
    if (!Number.isSafeInteger(skip)) throw new Error("NovelFrance search pagination is invalid.");
    // Official modules also serve discovery feeds through searchResults when
    // the caller asks for "__feed:popular" or "__feed:latest".
    if (/^__feed:/i.test(text)) {
      const feedID = text.slice("__feed:".length).trim().toLowerCase();
      return listingPage(Object.prototype.hasOwnProperty.call(FEEDS, feedID) ? feedID : "popular", requestedPage);
    }
    const payload = await requestSearch(text, skip);
    const items = collectSearchItems(payload.novels);
    if (items.length > 0 || requestedPage !== 1) return { items, hasMore: Boolean(payload.hasMore) };
    // The site search only matches single words: a multi-word query that
    // returns nothing is retried word by word and intersected (strict AND),
    // so "lord of the mysteries" still finds its novel.
    const words = searchWords(text);
    if (words.length < 2) return { items, hasMore: false };
    const perWord = [];
    for (const word of words) {
      const wordPayload = await requestSearch(word, 0);
      perWord.push(wordPayload.novels);
    }
    const counts = new Map();
    const bySlug = new Map();
    for (const novels of perWord) {
      const seenInWord = new Set();
      for (const novel of novels) {
        const slug = novel && typeof novel.slug === "string" ? novel.slug.toLowerCase() : "";
        if (!slug || seenInWord.has(slug)) continue;
        seenInWord.add(slug);
        counts.set(slug, (counts.get(slug) || 0) + 1);
        if (!bySlug.has(slug)) bySlug.set(slug, novel);
      }
    }
    const intersection = perWord[0]
      .map((novel) => String((novel && novel.slug) || "").toLowerCase())
      .filter((slug, index, all) => slug && counts.get(slug) === perWord.length && all.indexOf(slug) === index)
      .map((slug) => bySlug.get(slug));
    return { items: collectSearchItems(intersection), hasMore: false };
  }

  const FEEDS = { popular: "Popular", latest: "Latest" };
  const FEED_SORT = { popular: "views", latest: "" };
  const SEARCH_STOPWORDS = new Set([
    "a", "an", "and", "au", "aux", "de", "des", "du", "en", "et",
    "in", "la", "le", "les", "of", "on", "the", "to", "un", "une",
  ]);

  async function listingPage(feed, page = 1) {
    const requestedPage = Number(page);
    if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
      throw new Error("NovelFrance discovery pagination page is invalid.");
    }
    const skip = (requestedPage - 1) * SEARCH_PAGE_SIZE;
    if (!Number.isSafeInteger(skip)) throw new Error("NovelFrance discovery pagination is invalid.");
    const sort = FEED_SORT[feed] ? `&sort=${FEED_SORT[feed]}` : "";
    const payload = await requestJSON(`${API_URL}/novels?skip=${skip}&take=${SEARCH_PAGE_SIZE}${sort}`);
    if (!payload || !Array.isArray(payload.novels)) throw new Error("NovelFrance discovery returned no novel list.");
    if (!Number.isSafeInteger(payload.total) || payload.total < 0) {
      throw new Error("NovelFrance discovery pagination metadata was invalid.");
    }
    const items = [];
    const seen = new Set();
    for (const novel of payload.novels) {
      const item = safeSearchItem(novel);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    return { items, hasMore: skip + SEARCH_PAGE_SIZE < payload.total };
  }

  async function discoveryHome() {
    const [popular, latest] = await Promise.all([listingPage("popular", 1), listingPage("latest", 1)]);
    return {
      sections: [
        { id: "popular", title: FEEDS.popular, items: popular.items },
        { id: "latest", title: FEEDS.latest, items: latest.items },
      ],
    };
  }

  async function discoveryFeed(feedID, page = 1) {
    const feed = String(feedID || "").trim().toLowerCase();
    // Unknown feed IDs fall back to the popular list, as in official modules,
    // so a new app build never shows an empty Discover screen.
    return listingPage(Object.prototype.hasOwnProperty.call(FEEDS, feed) ? feed : "popular", page);
  }

  // The identity we hand back must match what the caller stored: the Library,
  // the title screen and the reader key their rows by it. A caller that passes
  // a novel URL (a Library row saved as a URL) gets that URL back; a caller
  // that passes the bare slug keeps the slug.
  function novelIdentity(value, slug) {
    const input = unwrapIdentifier(value);
    if (!input) return slug;
    if (/^(?:https?:)?\/\//i.test(input) || /^(?:www\.)?novelfrance\.fr(?:\/|$)/i.test(input)) {
      const candidate = input.startsWith("//") ? `https:${input}`
        : /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`;
      const absolute = absoluteURL(candidate);
      if (absolute) return absolute;
    }
    return slug;
  }

  async function extractDetails(id) {
    const slug = normalizeNovelSlug(id);
    const identity = novelIdentity(id, slug);
    rememberSlug(slug);
    let details;
    if (detailsCache.has(slug)) {
      lastNovelSlug = slug;
      details = detailsCache.get(slug);
      return identity === slug ? details : { ...details, id: identity };
    }
    if (detailsLoads.has(slug)) {
      const pending = detailsLoads.get(slug);
      try {
        details = await pending;
      } finally {
        if (detailsLoads.get(slug) === pending) detailsLoads.delete(slug);
      }
      return identity === slug ? details : { ...details, id: identity };
    }
    const load = (async () => {
      const novel = await requestJSON(`${API_URL}/novels/${encodeURIComponent(slug)}`);
      if (!novel || String(novel.slug || "").toLowerCase() !== slug) throw new Error("NovelFrance returned mismatched novel details.");
      const genres = assertSafeNovel(novel);
      const href = novelURL(slug);
      const author = cleanText(novel.author);
      const title = cleanText(novel.title);
      const image = absoluteURL(novel.coverImage);
      const details = {
        id: slug,
        href,
        url: href,
        title,
        description: cleanText(novel.description),
        image,
        // Library and Continue Reading screens read different cover keys.
        cover: image,
        poster: image,
        thumbnail: image,
        author,
        authors: author ? [author] : [],
        genres,
        status: normalizeStatus(novel.status),
        language: "fr",
      };
      detailsCache.set(slug, details);
      rememberSlug(slug);
      return details;
    })();
    detailsLoads.set(slug, load);
    try {
      details = await load;
    } finally {
      if (detailsLoads.get(slug) === load) detailsLoads.delete(slug);
    }
    return identity === slug ? details : { ...details, id: identity };
  }

  function normalizedChapter(chapter, slug) {
    if (!chapter || typeof chapter !== "object") return null;
    // Only chapters proven free are exposed. A chapter with missing or
    // unexpected safety fields is skipped: one odd row must never fail the
    // whole chapter list.
    if (chapter.isPremium !== false || chapter.freeAt !== null) return null;
    const number = Number(chapter.chapterNumber);
    const chapterSlug = String(chapter.slug || "").trim().toLowerCase();
    const title = cleanText(chapter.title);
    if (!Number.isFinite(number) || number < 0 || !CHAPTER_SLUG_PATTERN.test(chapterSlug) || !title) return null;
    const href = chapterURL(slug, chapterSlug);
    // Keep only the documented chapter fields: the Library stores thousands
    // of rows per novel and duplicated URL aliases bloat the bridge payload.
    return {
      id: href,
      href,
      number,
      title,
      language: "fr",
    };
  }

  async function requestChapterPage(slug, skip) {
    const payload = await requestJSON(`${API_URL}/chapters/${encodeURIComponent(slug)}?skip=${skip}&take=${CHAPTER_PAGE_SIZE}&order=asc`);
    if (!payload || !Array.isArray(payload.chapters)) throw new Error("NovelFrance returned no chapter list.");
    if (typeof payload.hasMore !== "boolean" || !Number.isSafeInteger(payload.skip) || payload.skip < 0 ||
      !Number.isSafeInteger(payload.take) || payload.take <= 0 || !Number.isSafeInteger(payload.total) || payload.total < 0 ||
      payload.order !== "asc") {
      throw new Error("NovelFrance chapter pagination metadata was invalid.");
    }
    if (payload.skip !== skip) throw new Error("NovelFrance chapter pagination cursor was invalid.");
    const expectedHasMore = payload.skip + payload.take < payload.total;
    if (payload.hasMore !== expectedHasMore) throw new Error("NovelFrance chapter pagination metadata was inconsistent.");
    if (payload.hasMore && payload.chapters.length === 0) throw new Error("NovelFrance chapter pagination made no progress.");
    return payload;
  }

  async function loadChapters(slug) {
    const output = [];
    const seen = new Set();
    const collect = (payload) => {
      for (const chapter of payload.chapters) {
        const normalized = normalizedChapter(chapter, slug);
        if (!normalized || seen.has(normalized.id)) continue;
        seen.add(normalized.id);
        output.push(normalized);
      }
    };
    // Details validation and the first chapter page travel together, then the
    // remaining pages are fetched four at a time (the manifest allows 4
    // concurrent requests) so a 3000+ chapter novel opens quickly, including
    // when the Library reloads the list after a chapter.
    const [, first] = await Promise.all([extractDetails(slug), requestChapterPage(slug, 0)]);
    collect(first);
    const take = first.take;
    let pagesFetched = 1;
    let nextSkip = first.skip + take;
    let knownTotal = first.total;
    let lastHasMore = first.hasMore;
    const pending = [];
    const fillPending = () => {
      while (nextSkip < knownTotal) {
        pending.push(nextSkip);
        nextSkip += take;
      }
    };
    fillPending();
    while (pending.length > 0 || lastHasMore) {
      if (pending.length === 0) {
        // The total lagged behind hasMore; request the next page defensively.
        pending.push(nextSkip);
        nextSkip += take;
      }
      const batch = pending.splice(0, CHAPTER_FETCH_CONCURRENCY);
      if (pagesFetched + batch.length > MAX_CHAPTER_PAGES) throw new Error("NovelFrance chapter list exceeded the safety limit.");
      const payloads = await Promise.all(batch.map((skip) => requestChapterPage(slug, skip)));
      let last = null;
      let largestTotal = knownTotal;
      for (const payload of payloads) {
        if (payload.take !== take) throw new Error("NovelFrance chapter pagination metadata was inconsistent.");
        collect(payload);
        largestTotal = Math.max(largestTotal, payload.total);
        last = payload;
      }
      pagesFetched += payloads.length;
      knownTotal = largestTotal;
      lastHasMore = last.hasMore;
      fillPending();
    }
    output.sort((left, right) => left.number - right.number || left.id.localeCompare(right.id));
    return output;
  }

  function loadChaptersWithDeadline(slug) {
    return withTimeout(loadChapters(slug), CHAPTERS_DEADLINE_MS, "NovelFrance chapter list loading timed out.");
  }

  async function loadChaptersForSlug(slug, allowRetry) {
    if (chaptersCache.has(slug)) return chaptersCache.get(slug);
    let load = chaptersLoads.get(slug);
    const shared = Boolean(load);
    if (!load) {
      load = loadChaptersWithDeadline(slug);
      chaptersLoads.set(slug, load);
    }
    try {
      const chapters = await load;
      // Only a real list is cached: an empty answer must be retried on reload.
      if (Array.isArray(chapters) && chapters.length > 0) chaptersCache.set(slug, chapters);
      return chapters;
    } catch (error) {
      if (chaptersLoads.get(slug) === load) chaptersLoads.delete(slug);
      // A reload can join the request of a screen that was already closed.
      // When that shared request dies, this caller gets one clean attempt.
      if (allowRetry && shared && error instanceof Error && /timed out/i.test(error.message)) {
        return loadChaptersForSlug(slug, false);
      }
      throw error;
    } finally {
      if (chaptersLoads.get(slug) === load) chaptersLoads.delete(slug);
    }
  }

  async function extractChapters(id) {
    const slug = normalizeNovelSlug(id);
    rememberSlug(slug);
    return loadChaptersForSlug(slug, true);
  }

  async function extractText(reference) {
    const { slug, chapterSlug } = normalizeChapterReference(reference);
    rememberSlug(slug);
    // One request only, as in lnori: the reader never waits for (or fails on)
    // a separate details request when moving to the next chapter.
    const chapter = await requestJSON(`${API_URL}/chapters/${encodeURIComponent(slug)}/${encodeURIComponent(chapterSlug)}`);
    if (!chapter || typeof chapter.slug !== "string" || chapter.slug.toLowerCase() !== chapterSlug) {
      throw new Error("NovelFrance returned mismatched chapter content.");
    }
    if (typeof chapter.isPremium !== "boolean" || !Object.prototype.hasOwnProperty.call(chapter, "freeAt")) {
      throw new Error("NovelFrance chapter safety metadata is missing.");
    }
    if (chapter.isPremium || chapter.freeAt !== null) throw new Error("NovelFrance chapter is premium or locked.");
    if (!Array.isArray(chapter.paragraphs)) throw new Error("NovelFrance chapter text is unavailable.");
    const paragraphs = chapter.paragraphs
      .filter((paragraph) => paragraph && (!paragraph.kind || paragraph.kind === "text"))
      .map((paragraph) => cleanText(paragraph.content))
      .filter(Boolean);
    const content = paragraphs.join("\n\n").trim();
    if (!content) throw new Error("NovelFrance chapter text was empty.");
    // Official text modules return { title, content }: the reader shows the
    // title and reads the content.
    const number = Number(chapter.chapterNumber);
    const title = cleanText(chapter.title) || (Number.isFinite(number) ? `Chapter ${number}` : "Chapter");
    return { title, content };
  }

  const handlers = { searchResults, extractDetails, extractChapters, extractText, discoveryHome, discoveryFeed };
  globalThis.SynthetiqModule = handlers;
  Object.assign(globalThis, handlers);
})();
