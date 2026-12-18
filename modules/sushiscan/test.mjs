import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFile(path.join(root, "fixtures", name), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));
const posterKeys = [
  "image", "imageUrl", "imageURL", "thumbnail", "thumbnailUrl", "thumbnailURL",
  "cover", "coverUrl", "coverURL", "poster", "posterImage", "posterUrl", "posterURL",
];

function assertPoster(item, expected, label) {
  for (const key of posterKeys) {
    assert.match(item[key], /^https:\/\//, `${label}: ${key} must be absolute HTTPS`);
    assert.ok(!item[key].includes("?"), `${label}: ${key} must not carry optimizer query parameters`);
    assert.ok(!item[key].includes("#"), `${label}: ${key} must not carry a fragment`);
    if (expected) assert.equal(item[key], expected, `${label}: ${key} must use the expected poster`);
  }
}

function response(body, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    body,
    contentType: "text/html",
    bodyDropped: false,
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

async function load(fetchv2) {
  const source = await readFile(path.join(root, "index.js"), "utf8");
  const context = vm.createContext({ URL, URLSearchParams, TextDecoder, TextEncoder, console, setTimeout, clearTimeout, fetchv2 });
  context.globalThis = context;
  new vm.Script(source, { filename: path.join(root, "index.js") }).runInContext(context);
  return context.SynthetiqModule;
}

function router(fixtures) {
  return async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.protocol, "https:");
    assert.ok(
      parsed.hostname === "sushiscan.net" || parsed.hostname.endsWith(".sushiscan.net")
        || parsed.hostname === "sushiscan.fr" || parsed.hostname.endsWith(".sushiscan.fr"),
      `unapproved host ${parsed.hostname}`,
    );
    if (parsed.pathname === "/catalogue/fixture-aurore/") return response(fixtures.details);
    if (parsed.pathname === "/catalogue/fixture-boreal/") return response(fixtures.details);
    if (parsed.pathname === "/catalogue/1-fixture-preff/") return response(fixtures.detailsPrefixed);
    if (parsed.pathname === "/catalogue/fixture-sansvisuel/") return response(fixtures.detailsNoCover);
    if (parsed.pathname === "/fixture-aurore-chapitre-3/") return response(fixtures.chapter);
    if (parsed.pathname === "/fixture-aurore-chapitre-2/") return response(fixtures.chapterFallback);
    if (parsed.pathname === "/fixture-nebuleuse-chapitre-1/") return response(fixtures.chapterLazy);
    if (parsed.searchParams.has("s")) {
      if (/introuvable/i.test(parsed.searchParams.get("s") || "")) return response(fixtures.searchEmpty);
      if (/exclu/i.test(parsed.searchParams.get("s") || "")) return response(fixtures.searchExcluded);
      if (/sansvisuel/i.test(parsed.searchParams.get("s") || "")) return response(fixtures.searchNoImage);
      return response(fixtures.search);
    }
    if (parsed.pathname === "/" || parsed.pathname === "/catalogue/") return response(fixtures.home);
    throw new Error(`Unexpected URL: ${url}`);
  };
}

async function loadFixtures() {
  return {
    home: await fixture("home.html"),
    search: await fixture("search.html"),
    searchEmpty: await fixture("search-empty.html"),
    searchExcluded: await fixture("search-excluded.html"),
    searchNoImage: await fixture("search-noimage.html"),
    details: await fixture("details.html"),
    detailsPrefixed: await fixture("details-prefixed.html"),
    detailsNoCover: await fixture("details-nocover.html"),
    chapter: await fixture("chapter.html"),
    chapterFallback: await fixture("chapter-fallback.html"),
    chapterLazy: await fixture("chapter-lazy.html"),
  };
}

test("Sushi Scan discovery, search, details, chapters and images match expected.json", async () => {
  const fixtures = await loadFixtures();
  const expected = JSON.parse(await fixture("expected.json"));
  const module = await load(router(fixtures));

  assert.deepEqual(plain(await module.discoveryHome()), expected.discovery);
  for (const section of expected.discovery.sections) {
    for (const item of section.items) {
      assert.ok(item.id && item.title && item.href && typeof item.image === "string", "item schema");
      assert.match(item.href, /^https:\/\/sushiscan\.net\/catalogue\//);
      assert.ok(item.image.startsWith("https://sushiscan.net/"), "cover must be an absolute source URL");
      assert.ok(!item.image.includes("?ver="), "cover must drop the cache-busting query");
      assert.equal(item.coverUrl, item.cover, "cover alias must match");
    }
  }
  // Unsafe titles and duplicates never reach the catalogue; lazy-only
  // covers resolve through their data attributes; a badge-only card falls
  // back to its slug instead of ever displaying "Manga".
  assert.deepEqual(
    plain((await module.discoveryHome()).sections[0].items.map(({ id, title }) => ({ id, title }))),
    [
      { id: "fixture-aurore", title: "Fixture Aurore" },
      { id: "fixture-boreal", title: "Fixture Boreal" },
      { id: "fixture-badge", title: "Fixture Badge" },
      { id: "fixture-lazy", title: "Fixture Lazy" },
    ],
  );
  assert.deepEqual(plain((await module.discoveryFeed("catalogue", 1)).items), expected.discovery.sections[0].items);
  assert.deepEqual(plain(await module.searchResults("fixture", 1)), expected.search);
  for (const item of (await module.searchResults("FIXTURE", 1)).items) {
    assertPoster(item, null, `search ${item.id}`);
  }
  // A card without any usable thumbnail still returns the default poster, and
  // the searchResultsPage alias exposes the same normalized shape.
  const noImageSearch = await module.searchResults("sansvisuel", 1);
  assert.equal(noImageSearch.items.length, 1);
  const defaultPoster = "https://raw.githubusercontent.com/Raph-73/Nvel-fr/main/modules/sushiscan/icon.png";
  assertPoster(noImageSearch.items[0], defaultPoster, "search without cover");
  assert.deepEqual(plain(await module.searchResultsPage("sansvisuel", 1)), plain(noImageSearch));
  // Listing labels ("Manga …", "Artbook …", trailing chapter refs) are
  // stripped back to the bare series title.
  assert.deepEqual(
    plain((await module.searchResults("FIXTURE", 1)).items.map(({ id, title }) => ({ id, title }))),
    [
      { id: "fixture-aurore", title: "Fixture Aurore" },
      { id: "fixture-cendre", title: "Fixture Cendre" },
      { id: "fixture-recueil", title: "Fixture Recueil" },
    ],
  );
  assert.deepEqual(plain(await module.extractDetails("fixture-aurore")), expected.details);
  assert.deepEqual(
    plain(await module.extractDetails("https://sushiscan.net/catalogue/fixture-aurore/")),
    expected.details,
  );
  // Details and chapter rows never expose an empty poster: when the series
  // page has neither og:image nor a featured image, the default poster is
  // used by every cover alias and by the nested manga object.
  const noCoverDetails = await module.extractDetails("fixture-sansvisuel");
  assertPoster(noCoverDetails, defaultPoster, "details without cover");
  const noCoverChapters = await module.extractChapters("fixture-sansvisuel");
  assert.equal(noCoverChapters.length, 1);
  assertPoster(noCoverChapters[0], defaultPoster, "chapter without series cover");
  assert.equal(noCoverChapters[0].manga.cover, defaultPoster);
  // The complete chapter list is never capped, stays oldest-first, spans
  // every container shape, drops foreign-series links plus the unsafe
  // entry, and carries the series cover for library screens.
  const chapters = await module.extractChapters("fixture-aurore");
  assert.deepEqual(plain(chapters), expected.chapters);
  assert.ok(chapters.every((chapter) => chapter.url.startsWith("https://sushiscan.net/fixture-aurore-")));
  assert.ok(chapters.every((chapter) => chapter.coverUrl === expected.details.cover));
  // Library screens get the cover under every alias plus a nested manga
  // object carrying the parent cover.
  assert.ok(chapters.every((chapter) => chapter.poster === expected.details.cover));
  assert.ok(chapters.every((chapter) => chapter.posterImage === expected.details.cover));
  assert.deepEqual(plain(chapters[0].manga), {
    id: expected.details.id,
    href: expected.details.href,
    url: expected.details.url,
    title: expected.details.title,
    image: expected.details.cover,
    imageUrl: expected.details.cover,
    imageURL: expected.details.cover,
    thumbnail: expected.details.cover,
    thumbnailUrl: expected.details.cover,
    thumbnailURL: expected.details.cover,
    cover: expected.details.cover,
    coverUrl: expected.details.cover,
    coverURL: expected.details.cover,
    poster: expected.details.cover,
    posterImage: expected.details.cover,
    posterUrl: expected.details.cover,
    posterURL: expected.details.cover,
  });
  assert.deepEqual(
    plain(chapters.map(({ number }) => ({ number }))),
    [{ number: 1 }, { number: 1 }, { number: 2 }, { number: 2 }, { number: 3 }, { number: 4 }],
  );
  // The compiled "-vol-" shape is owned too and carries the cover.
  const vol = chapters.find(({ id }) => id === "fixture-aurore-vol-1");
  assert.equal(vol.title, "Volume 1");
  assert.equal(vol.coverUrl, expected.details.cover);
  // Chapters whose catalogue slug carries a numeric prefix ("1-…")
  // still own their unprefixed chapter URLs; a mismatched chapter stem
  // ("pluuto" catalogue vs "pluto" volumes) is adopted when unambiguous,
  // while the unrelated sidebar link stays out.
  const prefixed = await module.extractChapters("1-fixture-preff");
  assert.deepEqual(
    plain(prefixed.map(({ id, title, number }) => ({ id, title, number }))),
    [
      { id: "fixture-pref-vol-1", title: "Volume 1", number: 1 },
      { id: "fixture-pref-vol-2", title: "Volume 2", number: 2 },
    ],
  );
  assert.ok(prefixed.every((chapter) => chapter.coverUrl.endsWith("/FixturePreffCover.jpg")));
  // Page images come from the embedded reader payload, in payload order,
  // foreign mirrors excluded.
  const images = await module.extractImages("fixture-aurore-chapitre-3");
  assert.deepEqual(plain(images), expected.images);
  for (const image of images) {
    assert.match(image.url, /^https:\/\/c\.sushiscan\.net\//);
    assert.equal(image.headers.Referer, "https://sushiscan.net/fixture-aurore-chapitre-3/");
    assert.match(image.headers["User-Agent"], /^Mozilla\/5\.0 /);
  }
  // An empty default source falls back to the first source carrying images.
  const fallback = await module.extractImages("fixture-aurore-chapitre-2");
  assert.deepEqual(
    plain(fallback.map(({ url }) => ({ url }))),
    [
      { url: "https://c1.sushiscan.net/wp-content/uploads97/FixtureAuroreChap2-01.webp" },
      { url: "https://c1.sushiscan.net/wp-content/uploads97/FixtureAuroreChap2-02.webp" },
    ],
  );
  // Lazy-loaded reader tags win over placeholders: data-src, then
  // data-lazy-src, then the best srcset candidate, then src. Base64/SVG/
  // loading GIF stubs and foreign hosts are dropped, relative and
  // protocol-relative URLs are resolved, and sushiscan.fr media is kept.
  const lazy = await module.extractImages("fixture-nebuleuse-chapitre-1");
  assert.deepEqual(
    plain(lazy.map(({ url }) => ({ url }))),
    [
      { url: "https://c2.sushiscan.net/wp-content/uploads97/FixtureNebuleuseChap1-02.webp" },
      { url: "https://sushiscan.net/wp-content/uploads97/FixtureNebuleuseChap1-01.webp" },
      { url: "https://c2.sushiscan.net/wp-content/uploads97/FixtureNebuleuseChap1-03-hd.webp" },
      { url: "https://sushiscan.net/wp-content/uploads97/FixtureNebuleuseChap1-04.webp" },
      { url: "https://sushiscan.fr/wp-content/uploads97/FixtureNebuleuseChap1-05.webp" },
    ],
  );
  for (const image of lazy) {
    assert.equal(image.headers.Referer, "https://sushiscan.net/fixture-nebuleuse-chapitre-1/");
    assert.match(image.headers["User-Agent"], /^Mozilla\/5\.0 /);
  }
  // This pageImages module exposes no text terminal.
  assert.equal(typeof module.extractText, "undefined", "sushiscan must not expose text");
  assert.equal(typeof module.extractResources, "undefined", "sushiscan must not expose resources");
});

test("Sushi Scan resolves protected covers through MangaDex matching and fallback cover sources", async () => {
  const fixtures = await loadFixtures();
  const kitsuId = "12345";
  const expectedCover = `https://media.kitsu.app/manga/poster_images/${kitsuId}/large.jpg`;
  const mangaUpdatesCover = "https://cdn.mangaupdates.com/image/i987654.jpg";
  const fallbackPoster = "https://raw.githubusercontent.com/Raph-73/Nvel-fr/main/modules/sushiscan/icon.png";
  const calls = [];
  const sushiRouter = router(fixtures);
  const module = await load(async (url, headers, method, body, options) => {
    const parsed = new URL(url);
    if (parsed.hostname === "api.mangadex.org") {
      calls.push({ host: parsed.hostname, url, headers, method, body, options });
      if (parsed.pathname !== "/manga") return response(JSON.stringify({ result: "error" }), 404);
      const title = parsed.searchParams.get("title") || "";
      if (/^\s*Fixture Aurore\s*$/i.test(title)) {
        return response(JSON.stringify({
          result: "ok",
          data: [{
            id: "11111111-1111-4111-8111-111111111111",
            type: "manga",
            attributes: {
              title: { en: "Fixture Aurore" },
              altTitles: [],
              links: { kt: kitsuId },
              contentRating: "safe",
            },
          }],
        }));
      }
      return response(JSON.stringify({ result: "ok", data: [] }));
    }
    if (parsed.hostname === "kitsu.io") {
      calls.push({ host: parsed.hostname, url, headers, method, body, options });
      if (parsed.pathname !== "/api/edge/manga") return response(JSON.stringify({ errors: [] }), 404);
      if (parsed.searchParams.has("filter[id]")) {
        const ids = String(parsed.searchParams.get("filter[id]") || "").split(",");
        return response(JSON.stringify({
          data: ids.filter((id) => id === kitsuId).map((id) => ({
            id,
            type: "manga",
            attributes: {
              canonicalTitle: "Fixture Aurore",
              titles: { en: "Fixture Aurore" },
              posterImage: { large: expectedCover },
            },
          })),
        }));
      }
      return response(JSON.stringify({ data: [] }));
    }
    if (parsed.hostname === "api.mangaupdates.com") {
      calls.push({ host: parsed.hostname, url, headers, method, body, options });
      assert.equal(method, "POST");
      assert.equal(parsed.pathname, "/v1/series/search");
      const payload = JSON.parse(String(body || "{}"));
      const search = String(payload.search || "");
      if (/^\s*Fixture Boreal\s*$/i.test(search)) {
        return response(JSON.stringify({
          results: [{
            record: {
              series_id: "987654",
              title: "Fixture Boreal",
              image: { url: { original: mangaUpdatesCover } },
            },
          }],
        }));
      }
      return response(JSON.stringify({ results: [] }));
    }
    if (parsed.hostname === "graphql.anilist.co") {
      calls.push({ host: parsed.hostname, url, headers, method, body, options });
      assert.equal(method, "POST");
      const payload = JSON.parse(String(body || "{}"));
      assert.ok(payload.query);
      return response(JSON.stringify({ data: { Page: { media: [] } } }));
    }
    if (parsed.hostname === "books.google.com") {
      calls.push({ host: parsed.hostname, url, headers, method, body, options });
      assert.equal(method, "GET");
      assert.equal(parsed.pathname, "/books/feeds/volumes");
      return response("<feed xmlns='http://www.w3.org/2005/Atom'></feed>");
    }
    if (["marvel.fandom.com", "dc.fandom.com", "imagecomics.fandom.com", "comics.fandom.com"].includes(parsed.hostname)) {
      calls.push({ host: parsed.hostname, url, headers, method, body, options });
      assert.equal(method, "GET");
      return response(JSON.stringify({ query: { pages: {} } }));
    }
    return sushiRouter(url, headers, method, body, options);
  });

  const home = await module.discoveryHome();
  const items = home.sections[0].items;
  const aurore = items.find((item) => item.id === "fixture-aurore");
  const boreal = items.find((item) => item.id === "fixture-boreal");
  const badge = items.find((item) => item.id === "fixture-badge");
  assert.equal(aurore.image, expectedCover);
  assert.equal(aurore.cover, expectedCover);
  assert.equal(aurore.posterUrl, expectedCover);
  assert.equal(aurore.thumbnail, expectedCover);
  assert.equal(boreal.image, mangaUpdatesCover, "a MangaDex/Kitsu miss takes the verified MangaUpdates cover");
  assert.equal(badge.image, fallbackPoster, "an unresolved title keeps the unprotected fallback poster");
  assert.ok(calls.some((call) => call.host === "api.mangadex.org"));
  assert.ok(calls.some((call) => call.host === "kitsu.io" && call.url.includes("filter%5Bid%5D=")));
  assert.ok(calls.some((call) => call.host === "api.mangaupdates.com" && call.method === "POST"));
  assert.ok(calls.some((call) => call.host === "graphql.anilist.co" && call.method === "POST"));
  for (const call of calls) {
    assert.ok(!("User-Agent" in call.headers), "User-Agent must not be set on fetchv2");
    assert.equal(call.options.followRedirects, false);
    const parsed = new URL(call.url);
    assert.equal(parsed.protocol, "https:");
    if (call.host === "api.mangadex.org") {
      assert.equal(call.method, "GET");
      assert.deepEqual(parsed.searchParams.getAll("contentRating[]"), ["safe", "suggestive", "erotica"]);
      assert.equal(parsed.searchParams.get("order[relevance]"), "desc");
    } else if (call.host === "kitsu.io") {
      assert.equal(call.method, "GET");
    } else if (call.host === "api.mangaupdates.com") {
      assert.equal(call.method, "POST");
      assert.equal(call.headers["Content-Type"], "application/json");
      assert.equal(JSON.parse(String(call.body)).perpage, 5);
    } else if (call.host === "graphql.anilist.co") {
      assert.equal(call.method, "POST");
      assert.equal(call.headers["Content-Type"], "application/json");
    } else if (call.host === "books.google.com") {
      assert.equal(call.method, "GET");
      assert.equal(parsed.searchParams.get("max-results"), "10");
      assert.equal(call.options.responseClass, "html");
    } else if (["marvel.fandom.com", "dc.fandom.com", "imagecomics.fandom.com", "comics.fandom.com"].includes(call.host)) {
      assert.equal(call.method, "GET");
      assert.equal(parsed.searchParams.get("action"), "query");
      assert.equal(parsed.searchParams.get("prop"), "pageimages");
    }
  }
  const details = await module.extractDetails("fixture-aurore");
  assert.equal(details.image, expectedCover);
  const chapters = await module.extractChapters("fixture-aurore");
  assert.ok(chapters.length > 0);
  assert.equal(chapters[0].coverUrl, expectedCover);
  assert.equal(chapters[0].manga.cover, expectedCover);
});

test("Sushi Scan comic entries use Google Books covers without manga lookups", async () => {
  const fixtures = await loadFixtures();
  const comicDetails = fixtures.details
    .replaceAll("Fixture Aurore", "Fixture Comic")
    .replace("<td>Type</td><td>Manga</td>", "<td>Type</td><td>Comics</td>");
  const feed = "<?xml version='1.0' encoding='UTF-8'?><feed xmlns='http://www.w3.org/2005/Atom'><entry><title type='text'>Fixture Comic - La fin des temps</title><link rel='http://schemas.google.com/books/2008/thumbnail' type='image/x-unknown' href='http://books.google.com/books/content?id=AbCdEf123456&amp;printsec=frontcover&amp;img=1&amp;zoom=5&amp;source=gbs_gdata'/></entry></feed>";
  const expectedCover = "https://books.google.com/books/content?id=AbCdEf123456&printsec=frontcover&img=1&zoom=1";
  const calls = [];
  const module = await load(async (url, headers, method, body, options) => {
    const parsed = new URL(url);
    if (parsed.hostname === "sushiscan.net") {
      assert.equal(parsed.pathname, "/catalogue/fixture-comic/");
      return response(comicDetails);
    }
    calls.push({ host: parsed.hostname, url, headers, method, options });
    if (parsed.hostname === "books.google.com") return response(feed);
    throw new Error(`Unexpected URL: ${url}`);
  });
  const details = await module.extractDetails("fixture-comic");
  assert.equal(details.title, "Fixture Comic");
  assert.equal(details.image, expectedCover);
  assert.equal(details.cover, expectedCover);
  assert.equal(details.posterUrl, expectedCover);
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.host === "books.google.com"), "comics must not query manga databases");
  assert.ok(calls.every((call) => call.method === "GET"));
  assert.ok(calls.every((call) => !("User-Agent" in call.headers)));
  assert.equal(calls[0].options.responseClass, "html");
  assert.equal(calls[0].options.followRedirects, false);
  const feedURL = new URL(calls[0].url);
  assert.equal(feedURL.pathname, "/books/feeds/volumes");
  assert.equal(feedURL.searchParams.get("q"), "Fixture Comic");
});

test("Sushi Scan rejects unsafe, empty, foreign and invalid inputs", async () => {
  const fixtures = await loadFixtures();
  const module = await load(router(fixtures));

  await assert.rejects(() => module.extractDetails("https://evil.example/catalogue/fixture-aurore/"), /host|identifier/i);
  await assert.rejects(() => module.extractDetails("https://sushiscan.net/genres/aventure/"), /series path|identifier/i);
  await assert.rejects(() => module.extractDetails("genres/aventure"), /series path|identifier/i);
  await assert.rejects(() => module.extractChapters("not a url \\\\"), /identifier|host/i);
  await assert.rejects(() => module.extractImages("https://evil.example/fixture-aurore-chapitre-3/"), /host|identifier/i);
  await assert.rejects(() => module.extractImages("fixture-aurore"), /chapter path|identifier/i);
  assert.deepStrictEqual(
    plain(await module.discoveryFeed("unknown-feed", 1)),
    plain(await module.discoveryFeed("latest", 1)),
  );
  assert.ok((await module.discoveryFeed("latest", 1)).items.length > 0, "default feed must be non-empty");
  assert.deepStrictEqual(
    plain(await module.searchResults("fixture", 0)),
    plain(await module.searchResults("fixture", 1)),
  );
  // Explicit titles and foreign hosts never reach the catalogue.
  assert.deepEqual(
    plain((await module.searchResults("exclu", 1)).items.map(({ id }) => ({ id }))),
    [{ id: "fixture-aurore" }],
  );
  assert.deepStrictEqual(plain(await module.searchResults("", 1)), { items: [], hasMore: false });
  assert.deepStrictEqual(plain(await module.searchResults("hentai", 1)), { items: [], hasMore: false });
  assert.deepStrictEqual(
    plain(await module.searchResults("zzzintrouvable", 1)),
    { items: [], hasMore: false },
  );
});

test("Sushi Scan uses only bridge-safe request headers", async () => {
  const seen = [];
  const module = await load(async (url, headers, method) => {
    seen.push({ headers, method });
    return response(await fixture("home.html"));
  });
  await module.discoveryHome();
  assert.ok(seen.length > 0);
  for (const call of seen) {
    assert.equal(call.method, "GET");
    assert.ok(!("User-Agent" in call.headers), "User-Agent must not be set on fetchv2");
    assert.ok(!("Host" in call.headers), "Host must not be set on fetchv2");
  }
});

test("Sushi Scan degrades failed feeds to empty lists instead of throwing", async () => {
  const module = await load(async () => {
    throw new Error("Sushi Scan request failed with HTTP 500.");
  });

  const home = await module.discoveryHome();
  assert.deepEqual(plain(home), { sections: [] });
  assert.deepEqual(plain(await module.searchResults("fixture", 1)), { items: [], hasMore: false });
  assert.deepEqual(plain(await module.discoveryFeed("catalogue", 1)), { items: [], hasMore: false });
});

test("Sushi Scan degrades challenge, empty and malformed responses safely", async () => {
  const challenge = await fixture("challenge.html");
  const module = await load(async () => response(challenge));
  assert.deepEqual(plain(await module.discoveryHome()), { sections: [] });
  assert.deepEqual(plain(await module.searchResults("fixture", 1)), { items: [], hasMore: false });
  await assert.rejects(() => module.extractDetails("fixture-aurore"), /challenge/i);
  await assert.rejects(() => module.extractChapters("fixture-aurore"), /challenge/i);
  await assert.rejects(() => module.extractImages("fixture-aurore-chapitre-3"), /challenge/i);

  const emptyModule = await load(async () => response(""));
  assert.deepEqual(plain(await emptyModule.discoveryFeed("catalogue", 1)), { items: [], hasMore: false });

  const malformedModule = await load(async () => response(await fixture("malformed.html")));
  assert.deepEqual(plain(await malformedModule.discoveryFeed("catalogue", 1)), { items: [], hasMore: false });
  assert.deepEqual(plain((await malformedModule.searchResults("fixture", 1)).items), []);
});

test("Sushi Scan manifest pins the entry and a valid neutral PNG icon", async () => {
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  const entry = await readFile(path.join(root, "index.js"));
  const icon = await readFile(path.join(root, "icon.png"));
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

  assert.equal(manifest.entry.path, "modules/sushiscan/index.js");
  assert.ok(manifest.capabilities.includes("imageRequest"), "hot-link-protected covers need the imageRequest capability");
  assert.ok(manifest.allowedHosts.includes("api.mangadex.org"), "cover match host must be allowed");
  assert.ok(manifest.allowedHosts.includes("kitsu.io"), "cover lookup host must be allowed");
  assert.ok(manifest.allowedHosts.includes("media.kitsu.app"), "cover image host must be allowed");
  assert.ok(manifest.allowedHosts.includes("raw.githubusercontent.com"), "fallback poster host must be allowed");
  for (const host of [
    "api.mangaupdates.com", "books.google.com", "cdn.mangaupdates.com", "graphql.anilist.co", "s4.anilist.co",
    "marvel.fandom.com", "dc.fandom.com", "imagecomics.fandom.com", "comics.fandom.com",
    "static.wikia.nocookie.net",
  ]) {
    assert.ok(manifest.allowedHosts.includes(host), `${host} must be allowed`);
  }
  assert.equal(manifest.entry.sha256, sha256(entry));
  assert.equal(manifest.icon.path, "modules/sushiscan/icon.png");
  assert.equal(manifest.icon.sha256, sha256(icon));
  assert.deepEqual(Array.from(icon.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(icon.readUInt32BE(16), 128);
  assert.equal(icon.readUInt32BE(20), 128);
});
