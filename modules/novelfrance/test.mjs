import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFile(path.join(root, "fixtures", name), "utf8");
const editionKey = (...parts) => `books-edition-v1:${parts.map((part) => Buffer.from(part, "utf8").toString("base64").replace(/=+$/, "")).join(".")}`;

function response(body, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    body,
    contentType: "application/json",
    bodyDropped: false,
    text: async () => body,
  };
}

async function load(fetchv2, overrides = {}) {
  const source = await readFile(path.join(root, "index.js"), "utf8");
  const context = vm.createContext({ URL, URLSearchParams, TextDecoder, TextEncoder, console, setTimeout, clearTimeout, fetchv2, ...overrides });
  context.globalThis = context;
  new vm.Script(source, { filename: path.join(root, "index.js") }).runInContext(context);
  return context.SynthetiqModule;
}

test("NovelFrance filters unsafe search results and paginates with bounded public JSON routes", async () => {
  const search = await fixture("search.json");
  const calls = [];
  const module = await load(async (url) => {
    calls.push(url);
    assert.equal(new URL(url).hostname, "novelfrance.fr");
    assert.equal(new URL(url).pathname, "/api/search");
    return response(search);
  });

  const result = await module.searchResults("fixture", 1);
  assert.deepEqual(JSON.parse(JSON.stringify(result.items.map(({ id }) => ({ id })))), [
    { id: "fixture-safe" },
    { id: "fixture-grown" },
  ]);
  assert.equal(result.items[0].image, "https://novelfrance.fr/uploads/covers/fixture-safe.webp");
  assert.equal((await module.searchResults("fixture", 2)).items.length, 2);
  assert.match(calls[1], /skip=20/);
  assert.match(calls[1], /take=20/);
});

test("NovelFrance rejects malformed search identities and empty cleaned titles", async () => {
  const search = await fixture("search-regressions.json");
  const module = await load(async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.hostname, "novelfrance.fr");
    assert.equal(parsed.protocol, "https:");
    assert.equal(parsed.pathname, "/api/search");
    return response(search);
  });

  const result = await module.searchResults("regressions", 1);
  assert.deepEqual(JSON.parse(JSON.stringify(result.items.map(({ id, title }) => ({ id, title })))), [
    { id: "fixture-search-valid", title: "Fixture Search Valid" },
  ]);
});

test("NovelFrance rejects invalid search page input and pagination metadata", async () => {
  const module = await load(async () => response(JSON.stringify({ novels: [], hasMore: "false" })));
  await assert.rejects(() => module.searchResults("fixture", 0), /pagination page is invalid/i);
  await assert.rejects(() => module.searchResults("fixture", "not-a-page"), /pagination page is invalid/i);
  await assert.rejects(() => module.searchResults("fixture", 1), /pagination metadata was invalid/i);
});

test("NovelFrance reads safe details, ordered free chapters, and non-empty text", async () => {
  const fixtures = {
    details: await fixture("details.json"),
    chapters: await fixture("chapters.json"),
    chapter: await fixture("chapter.json"),
  };
  const module = await load(async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/novels/fixture-safe") return response(fixtures.details);
    if (parsed.pathname === "/api/chapters/fixture-safe" && !parsed.pathname.endsWith("chapter-1")) return response(fixtures.chapters);
    if (parsed.pathname === "/api/chapters/fixture-safe/chapter-1") return response(fixtures.chapter);
    throw new Error(`Unexpected URL: ${url}`);
  });

  const details = await module.extractDetails("https://novelfrance.fr/novel/fixture-safe");
  assert.equal(details.title, "Fixture Safe Novel");
  assert.deepEqual(Array.from(details.genres), ["Aventure", "Magie"]);
  assert.equal(details.status, "Ongoing");
  assert.equal(details.cover, details.image);
  assert.equal(details.poster, details.image);
  assert.equal(details.thumbnail, details.image);
  // A URL identifier is handed back unchanged, so stored Library keys stay valid.
  assert.equal(details.id, "https://novelfrance.fr/novel/fixture-safe");
  const chapters = await module.extractChapters(details.id);
  assert.deepEqual(JSON.parse(JSON.stringify(chapters.map(({ number, title }) => ({ number, title })))), [
    { number: 1, title: "Arrival" },
    { number: 3, title: "Lessons" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(chapters[0])), {
    id: "https://novelfrance.fr/novel/fixture-safe/chapter-1",
    href: "https://novelfrance.fr/novel/fixture-safe/chapter-1",
    number: 1,
    title: "Arrival",
    language: "fr",
  });
  const text = await module.extractText(chapters[0].id);
  assert.deepEqual(JSON.parse(JSON.stringify(text)), {
    title: "Arrival",
    content: "The first fixture paragraph.\n\nThe second fixture paragraph.",
  });
});

test("NovelFrance fails closed for unsafe or incomplete safety metadata and locked text", async () => {
  const fixtures = {
    unsafe: await fixture("details-unsafe.json"),
    missing: await fixture("details-missing.json"),
    empty: await fixture("details-empty.json"),
    malformed: await fixture("details-malformed.json"),
    chapters: await fixture("chapters.json"),
    locked: await fixture("chapter-locked.json"),
  };
  const module = await load(async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/novels/fixture-unsafe") return response(fixtures.unsafe);
    if (parsed.pathname === "/api/novels/fixture-missing") return response(fixtures.missing);
    if (parsed.pathname === "/api/novels/fixture-empty") return response(fixtures.empty);
    if (parsed.pathname === "/api/novels/fixture-malformed") return response(fixtures.malformed);
    if (parsed.pathname === "/api/novels/fixture-safe") return response(await fixture("details.json"));
    if (parsed.pathname === "/api/chapters/fixture-safe" && parsed.pathname.split("/").length === 4) return response(fixtures.chapters);
    if (parsed.pathname === "/api/chapters/fixture-safe/chapter-locked") return response(fixtures.locked);
    throw new Error(`Unexpected URL: ${url}`);
  });

  await assert.rejects(() => module.extractDetails("fixture-unsafe"), /safety filter/i);
  await assert.rejects(() => module.extractDetails("fixture-missing"), /safety metadata is missing/i);
  await assert.rejects(() => module.extractDetails("fixture-empty"), /safety metadata is missing|empty/i);
  await assert.rejects(() => module.extractDetails("fixture-malformed"), /safety metadata is malformed|empty/i);
  await assert.rejects(() => module.extractText("https://novelfrance.fr/novel/fixture-safe/chapter-locked"), /premium or locked/i);
  await assert.rejects(() => module.extractDetails("https://evil.example/novel/fixture-safe"), /host|identifier/i);
});

test("NovelFrance excludes premium chapters and rejects malformed chapter pagination", async () => {
  const fixtures = {
    details: await fixture("details.json"),
    chapters: await fixture("chapters.json"),
    badTake: await fixture("chapters-pagination-bad-take.json"),
    badHasMore: await fixture("chapters-pagination-bad-has-more.json"),
  };
  const calls = [];
  const module = await load(async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === "/api/novels/fixture-safe") return response(fixtures.details);
    if (parsed.pathname === "/api/chapters/fixture-safe") return response(fixtures.chapters);
    throw new Error(`Unexpected URL: ${url}`);
  });

  const chapters = await module.extractChapters("fixture-safe");
  assert.deepEqual(JSON.parse(JSON.stringify(chapters.map(({ id }) => id))), [
    "https://novelfrance.fr/novel/fixture-safe/chapter-1",
    "https://novelfrance.fr/novel/fixture-safe/chapter-3",
  ]);
  assert.equal(calls.every((url) => new URL(url).hostname === "novelfrance.fr"), true);

  const badTakeModule = await load(async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/novels/fixture-safe") return response(fixtures.details);
    if (parsed.pathname === "/api/chapters/fixture-safe") return response(fixtures.badTake);
    throw new Error(`Unexpected URL: ${url}`);
  });
  await assert.rejects(() => badTakeModule.extractChapters("fixture-safe"), /pagination metadata was invalid/i);

  const badHasMoreModule = await load(async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/novels/fixture-safe") return response(fixtures.details);
    if (parsed.pathname === "/api/chapters/fixture-safe") return response(fixtures.badHasMore);
    throw new Error(`Unexpected URL: ${url}`);
  });
  await assert.rejects(() => badHasMoreModule.extractChapters("fixture-safe"), /pagination metadata was invalid/i);
});

test("NovelFrance skips chapters with unproven free status instead of failing the list", async () => {
  const details = await fixture("details.json");
  const chapters = {
    chapters: [
      { id: "c1", slug: "chapter-1", chapterNumber: 1, title: "Free", isPremium: false, freeAt: null },
      { id: "c2", slug: "chapter-2", chapterNumber: 2, title: "Unknown" },
      { id: "c3", slug: "chapter-3", chapterNumber: 3, title: "Premium", isPremium: true, freeAt: null },
      { id: "c4", slug: "chapter-4", chapterNumber: 4, title: "Locked", isPremium: false, freeAt: "2027-01-01T00:00:00Z" },
      { id: "c5", slug: "chapter-5", chapterNumber: 5, title: "Free again", isPremium: false, freeAt: null },
    ],
    total: 5,
    skip: 0,
    take: 100,
    order: "asc",
    search: null,
    hasMore: false,
  };
  const module = await load(async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/novels/fixture-safe") return response(details);
    if (parsed.pathname === "/api/chapters/fixture-safe") return response(JSON.stringify(chapters));
    throw new Error(`Unexpected URL: ${url}`);
  });
  const list = await module.extractChapters("fixture-safe");
  assert.deepEqual(Array.from(list, (chapter) => chapter.number), [1, 5]);
});

test("NovelFrance accepts library identifiers and loads paginated chapter lists two pages at a time", async () => {
  const details = await fixture("details.json");
  const chapter = (number) => ({
    id: `fixture-chapter-${number}-id`,
    slug: `chapter-${number}`,
    chapterNumber: number,
    title: `Chapter ${number}`,
    isPremium: false,
    freeAt: null,
  });
  const page = (skip, total, chapters) => response(JSON.stringify({
    chapters,
    total,
    skip,
    take: 100,
    order: "asc",
    search: null,
    hasMore: skip + 100 < total,
  }));
  const total = 450;
  const pages = {};
  for (let skip = 0; skip < total; skip += 100) {
    const count = Math.min(100, total - skip);
    const rows = Array.from({ length: count }, (_, index) => chapter(skip + index + 1));
    if (skip === 400) rows[count - 1] = chapter(total);
    pages[skip] = page(skip, total, rows);
  }
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const module = await load(async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === "/api/novels/fixture-safe") return response(details);
    if (parsed.pathname === "/api/chapters/fixture-safe") {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      assert.equal(parsed.searchParams.get("take"), "100");
      return pages[Number(parsed.searchParams.get("skip"))];
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const chapters = await module.extractChapters("https://novelfrance.fr/novel/fixture-safe/chapter-1");
  assert.equal(chapters.length, total);
  assert.equal(chapters[0].id, "https://novelfrance.fr/novel/fixture-safe/chapter-1");
  assert.equal(chapters[total - 1].number, total);
  assert.equal(maxActive, 2);
  const chapterCalls = () => calls.filter((url) => new URL(url).pathname === "/api/chapters/fixture-safe");
  assert.equal(chapterCalls().length, 5);
  assert.deepEqual(chapterCalls().map((url) => new URL(url).searchParams.get("skip")).sort(), ["0", "100", "200", "300", "400"]);

  // Every identifier shape a Library row or reader route can hand back must
  // resolve to the same cached list without new network calls.
  for (const identifier of [
    "fixture-safe",
    "https://www.novelfrance.fr/novel/fixture-safe/chapter-12?from=library#top",
    "https%3A%2F%2Fnovelfrance.fr%2Fnovel%2Ffixture-safe",
    "ney73.nvl-fr::fixture-safe",
    "ney73.nvl-fr|fixture-safe",
    "ney73.novelfrance::fixture-safe",
    "ney73.novelfrance|fixture-safe",
    editionKey("ney73.novelfrance", "default", "fixture-safe"),
    "novelfrance:fixture-safe",
    "novelfrance|fixture-safe",
    "novelfrance-fixture-safe",
    "novelfrance:novel:fixture-safe",
    "work:fixture-safe",
    "cle|novelfrance|fixture-safe",
    "lien=https://novelfrance.fr/novel/fixture-safe/chapter-4",
    "novelfrance.fr/novel/fixture-safe",
    "/novel/fixture-safe/chapter-1",
    "fixture-safe/chapter-12",
    "fixture-safe:chapter-12",
    JSON.stringify({ id: "fixture-safe" }),
    "\"fixture-safe\"",
  ]) {
    const result = await module.extractChapters(identifier);
    assert.equal(result.length, total, identifier);
  }
  assert.equal(chapterCalls().length, 5);

  const detailsAgain = await module.extractDetails("https://novelfrance.fr/novel/fixture-safe#about");
  assert.equal(detailsAgain.id, "https://novelfrance.fr/novel/fixture-safe");
  assert.equal(detailsAgain.href, "https://novelfrance.fr/novel/fixture-safe");
  const uuid = "550e8400-e29b-41d4-a716-446655440000";
  assert.equal((await module.extractChapters(uuid)).length, total);
  assert.equal((await module.extractChapters(`ney73.nvl-fr|fixture-safe|${uuid}`)).length, total);
  assert.equal((await module.extractDetails(uuid)).id, "fixture-safe");
  assert.equal(chapterCalls().length, 5);
  await assert.rejects(() => module.extractDetails("https://evil.example/novel/fixture-safe"), /host|identifier/i);
  await assert.rejects(() => module.extractDetails("https://novelfrance.fr/autre/route"), /not a novel URL|identifier/i);

  // A fresh runtime cannot map an opaque UUID and must not issue a bogus request.
  let freshCalls = 0;
  const fresh = await load(async () => {
    freshCalls += 1;
    throw new Error("Unexpected network call");
  });
  await assert.rejects(() => fresh.extractChapters(uuid), /identifier is invalid/i);
  assert.equal(freshCalls, 0);
});

test("NovelFrance discovery lists popular and latest feeds with filtering and pagination", async () => {
  const fixtures = {
    popular: await fixture("discovery-popular.json"),
    page1: await fixture("discovery.json"),
    page2: await fixture("discovery-page-2.json"),
  };
  const calls = [];
  const module = await load(async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    assert.equal(parsed.hostname, "novelfrance.fr");
    assert.equal(parsed.protocol, "https:");
    assert.equal(parsed.pathname, "/api/novels");
    if (parsed.searchParams.get("sort") === "views") return response(fixtures.popular);
    if (parsed.searchParams.get("skip") === "20") return response(fixtures.page2);
    return response(fixtures.page1);
  });

  const home = await module.discoveryHome();
  assert.equal(home.sections.length, 2);
  assert.equal(home.sections[0].id, "popular");
  assert.deepEqual(JSON.parse(JSON.stringify(home.sections[0].items.map(({ id }) => ({ id })))), [
    { id: "fixture-pop-a" },
    { id: "fixture-pop-b" },
  ]);
  assert.equal(home.sections[1].id, "latest");
  assert.deepEqual(JSON.parse(JSON.stringify(home.sections[1].items.map(({ id, title }) => ({ id, title })))), [
    { id: "fixture-latest-a", title: "Fixture Latest A" },
    { id: "fixture-latest-b", title: "Fixture Latest B" },
    { id: "fixture-latest-grown", title: "Fixture Latest Grown" },
  ]);
  assert.match(calls[0], /skip=0/);

  const feed = await module.discoveryFeed("latest", 1);
  assert.equal(feed.items.length, 3);
  assert.equal(feed.hasMore, true);
  const feed2 = await module.discoveryFeed("latest", 2);
  assert.deepEqual(JSON.parse(JSON.stringify(feed2.items.map(({ id }) => ({ id })))), [{ id: "fixture-latest-c" }]);
  assert.equal(feed2.hasMore, true);
  assert.match(calls[calls.length - 1], /skip=20/);

  const popFeed = await module.discoveryFeed("popular", 1);
  assert.deepEqual(JSON.parse(JSON.stringify(popFeed.items.map(({ id }) => ({ id })))), [
    { id: "fixture-pop-a" },
    { id: "fixture-pop-b" },
  ]);
  assert.equal(popFeed.hasMore, true);

  const unknownFeed = await module.discoveryFeed("trending", 1);
  assert.equal(unknownFeed.items.length, 2);
  const feedThroughSearch = await module.searchResults("__feed:latest", 1);
  assert.equal(feedThroughSearch.items.length, 3);
  await assert.rejects(() => module.discoveryFeed("latest", 0), /pagination page is invalid/i);
});

test("NovelFrance discovery rejects malformed listing metadata", async () => {
  const malformed = await fixture("discovery-malformed.json");
  const module = await load(async () => response(malformed));
  await assert.rejects(() => module.discoveryHome(), /pagination metadata was invalid/i);
  await assert.rejects(() => module.discoveryFeed("latest", 1), /pagination metadata was invalid/i);
});

test("NovelFrance search retries an empty multi-word query word by word with strict AND", async () => {
  const fixtures = {
    empty: await fixture("search-empty.json"),
    target: await fixture("search-word-target.json"),
    mysteries: await fixture("search-word-mysteries.json"),
  };
  const calls = [];
  const module = await load(async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    assert.equal(parsed.hostname, "novelfrance.fr");
    assert.equal(parsed.pathname, "/api/search");
    const query = parsed.searchParams.get("q");
    if (query === "target") return response(fixtures.target);
    if (query === "mysteries") return response(fixtures.mysteries);
    return response(fixtures.empty);
  });

  const result = await module.searchResults("target mysteries", 1);
  assert.deepEqual(JSON.parse(JSON.stringify(result.items.map(({ id, title }) => ({ id, title })))), [
    { id: "fixture-phrase-target", title: "Fixture Phrase Target" },
  ]);
  assert.equal(result.hasMore, false);
  assert.ok(calls.length >= 3, "expected a direct query plus one request per word");

  const single = await module.searchResults("target", 1);
  assert.equal(single.items.length, 2);
  assert.equal(single.hasMore, false);
});

test("NovelFrance bounds stalled bridge calls and recovers a shared reload", async () => {
  const details = await fixture("details.json");
  const chapters = await fixture("chapters.json");
  const chapter = await fixture("chapter.json");
  // Scales every timer down so the 10 s / 45 s bounds finish in milliseconds.
  const fastTimers = {
    // Per-request, retry and deadline waits: 5 ms; the 25 s list deadline: 2 s.
    setTimeout: (handler, milliseconds) => setTimeout(
      handler,
      Number(milliseconds) >= 20000 ? 2000 : Math.min(Number(milliseconds) || 0, 5),
    ),
    clearTimeout,
  };

  // A bridge reply that never arrives must reject quickly, never hang.
  const stalled = await load(() => new Promise(() => {}), fastTimers);
  await assert.rejects(() => stalled.extractDetails("fixture-safe"), /timed out/i);
  await assert.rejects(() => stalled.extractChapters("fixture-safe"), /timed out/i);
  await assert.rejects(() => stalled.extractText("https://novelfrance.fr/novel/fixture-safe/chapter-1"), /timed out/i);

  // The first request belongs to a screen that is gone (it never settles).
  // The reload that joined it must still get its own clean attempt.
  let firstChapterCall = true;
  const calls = [];
  const module = await load(async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === "/api/novels/fixture-safe") return response(details);
    if (parsed.pathname === "/api/chapters/fixture-safe") {
      if (firstChapterCall) {
        firstChapterCall = false;
        return new Promise(() => {});
      }
      return response(chapters);
    }
    if (parsed.pathname === "/api/chapters/fixture-safe/chapter-1") return response(chapter);
    throw new Error(`Unexpected URL: ${url}`);
  }, fastTimers);

  const abandoned = module.extractChapters("fixture-safe");
  const reloaded = module.extractChapters("fixture-safe");
  await assert.rejects(() => abandoned, /timed out/i);
  const recovered = await reloaded;
  assert.deepEqual(Array.from(recovered, ({ number }) => number), [1, 3]);
  const chapterPages = calls.filter((url) => new URL(url).pathname === "/api/chapters/fixture-safe");
  assert.equal(chapterPages.length, 2);
  // The recovered list is cached for later reloads.
  assert.deepEqual(Array.from(await module.extractChapters("fixture-safe"), ({ number }) => number), [1, 3]);
  assert.equal(calls.filter((url) => new URL(url).pathname === "/api/chapters/fixture-safe").length, 2);
});

test("NovelFrance accepts tolerant library keys and chapter references", async () => {
  const details = await fixture("details.json");
  const chapters = await fixture("chapters.json");
  const chapter = await fixture("chapter.json");
  const calls = [];
  const module = await load(async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === "/api/novels/fixture-safe") return response(details);
    if (parsed.pathname === "/api/chapters/fixture-safe" && parsed.pathname.split("/").length === 4) return response(chapters);
    if (parsed.pathname === "/api/chapters/fixture-safe/chapter-1") return response(chapter);
    throw new Error(`Unexpected URL: ${url}`);
  });

  assert.equal((await module.extractChapters("fixture-safe")).length, 2);
  const chapterCalls = () => calls.filter((url) => new URL(url).pathname === "/api/chapters/fixture-safe").length;
  assert.equal(chapterCalls(), 1);
  for (const identifier of [
    "novelfrance|fixture-safe|fr",
    "novelfrance|fixture-safe|default",
    "cle|novelfrance|fixture-safe|edition-en",
    "fixture-safe|550e8400-e29b-41d4-a716-446655440000",
    JSON.stringify({ slug: "fixture-safe" }),
    "",
    null,
  ]) {
    assert.equal((await module.extractChapters(identifier)).length, 2, String(identifier));
    assert.equal((await module.extractDetails(identifier)).id, "fixture-safe", String(identifier));
  }
  assert.equal(chapterCalls(), 1);
  // A bare chapter slug must not be fetched as a novel slug nor replace the
  // last remembered novel slug.
  assert.equal((await module.extractChapters("chapter-1")).length, 2);
  assert.equal((await module.extractDetails("chapter-3-les-ficelles-du-destin")).id, "fixture-safe");
  assert.equal(chapterCalls(), 1);

  const expectedText = "The first fixture paragraph.\n\nThe second fixture paragraph.";
  for (const reference of [
    "https://novelfrance.fr/novel/fixture-safe/chapter-1?from=reader#top",
    "https://www.novelfrance.fr/novel/fixture-safe/chapter-1",
    "/novel/fixture-safe/chapter-1",
    "novel/fixture-safe/chapter-1",
    "fixture-safe/chapter-1",
    "fixture-safe:chapter-1",
    "novelfrance|fixture-safe|chapter-1",
    "novelfrance:fixture-safe:chapter-1",
    "chapter-1",
    "https://novelfrance.fr/api/chapters/fixture-safe/chapter-1",
    "https%3A%2F%2Fnovelfrance.fr%2Fnovel%2Ffixture-safe%2Fchapter-1",
    JSON.stringify({ id: "https://novelfrance.fr/novel/fixture-safe/chapter-1" }),
    JSON.stringify({ chapterID: "https://novelfrance.fr/novel/fixture-safe/chapter-1", sourceID: "ney73.novelfrance" }),
    editionKey("ney73.novelfrance", "default", "https://novelfrance.fr/novel/fixture-safe/chapter-1"),
    "ney73.novelfrance|https://novelfrance.fr/novel/fixture-safe|https://novelfrance.fr/novel/fixture-safe/chapter-1",
  ]) {
    assert.deepEqual(
      JSON.parse(JSON.stringify(await module.extractText(reference))),
      { title: "Arrival", content: expectedText },
      reference,
    );
  }
  await assert.rejects(() => module.extractText("https://evil.example/novel/fixture-safe/chapter-1"), /host|URL/i);
  await assert.rejects(() => module.extractText("https://novelfrance.fr/autre/route/chapter-1"), /invalid|not a chapter URL/i);

  // A fresh runtime cannot guess the novel behind a bare chapter slug.
  let freshCalls = 0;
  const fresh = await load(async () => {
    freshCalls += 1;
    throw new Error("Unexpected network call");
  });
  await assert.rejects(() => fresh.extractText("chapter-1"), /identifier is invalid/i);
  await assert.rejects(() => fresh.extractDetails("chapter-3-les-ficelles-du-destin"), /identifier is invalid/i);
  await assert.rejects(() => fresh.extractChapters("chapter-1"), /identifier is invalid/i);
  await assert.rejects(() => fresh.extractDetails(""), /identifier is invalid/i);
  assert.equal(freshCalls, 0);
});

test("NovelFrance manifest pins the entry and a valid neutral PNG icon", async () => {
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  const entry = await readFile(path.join(root, "index.js"));
  const icon = await readFile(path.join(root, "icon.png"));
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

  assert.equal(manifest.id, "novelfrance");
  assert.equal(manifest.familyID, "novelfrance");
  assert.deepEqual(Array.from(manifest.legacyIDs), ["novelfrance", "ney73.novelfrance", "ney73.nvl-fr"]);
  assert.equal(manifest.entry.path, "modules/novelfrance/index.js");
  assert.equal(manifest.entry.sha256, sha256(entry));
  assert.equal(manifest.icon.path, "modules/novelfrance/icon.png");
  assert.equal(manifest.icon.sha256, sha256(icon));
  assert.deepEqual(Array.from(icon.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(icon.readUInt32BE(16), 128);
  assert.equal(icon.readUInt32BE(20), 128);
});
