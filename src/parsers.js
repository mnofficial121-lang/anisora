import * as cheerio from "cheerio";

export function extractSlugFromHref(href) {
  if (!href) return "";
  try {
    const pathname = href.startsWith("http") ? new URL(href).pathname : href;
    const m = pathname.match(/\/watch\/([a-zA-Z0-9_-]{1,120})/);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

export function extractEpFromHref(href) {
  if (!href) return null;
  const m = String(href).match(/\/ep-([^/?#]+)/);
  return m ? m[1] : null;
}

function cleanText(str) {
  return String(str || "").replace(/\s+/g, " ").trim();
}

function parseIntOrNull(str) {
  const n = Number.parseInt(cleanText(str), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse `.ani.items > .item` cards (used by widgets, filter, genre, az-list, type, status, feeds).
 */
export function parseAnimeGrid(html) {
  const $ = cheerio.load(html || "");
  const items = [];
  const seen = new Set();

  $(".ani.items > .item").each((_, el) => {
    const $item = $(el);
    const $link = $item.find("a[href*='/watch/']").first();
    const href = $link.attr("href") || $item.find(".name").attr("href") || "";
    const slug = extractSlugFromHref(href);
    if (!slug || seen.has(slug)) return;
    seen.add(slug);

    const $posterWrap = $item.find(".ani.poster, .poster").first();
    const animeId = $posterWrap.attr("data-tip") || null;
    const poster = $item.find(".poster img").attr("src") || "";

    const $name = $item.find(".info .name, .name").first();
    const title = cleanText($name.text()) || cleanText($item.find(".poster img").attr("alt"));
    const jpTitle = $name.attr("data-jp") || "";

    const subCount = parseIntOrNull($item.find(".ep-status.sub").first().text());
    const dubCount = parseIntOrNull($item.find(".ep-status.dub").first().text());
    const totalCount = parseIntOrNull($item.find(".ep-status.total").first().text());

    let type = cleanText($item.find(".meta .right").first().text());
    let score = null;
    const genres = [];

    $item.find(".info .genre a").each((__, g) => {
      const name = cleanText($(g).text());
      const gHref = $(g).attr("href") || "";
      const gSlug = gHref.split("/genre/")[1]?.split(/[?#]/)[0] || "";
      if (name) genres.push({ name, slug: gSlug });
    });

    $item.find(".info .meta .m-item").each((__, m) => {
      const $m = $(m);
      if ($m.hasClass("rated") || $m.find(".fa-star").length) {
        const s = parseFloat(cleanText($m.find("span").text()));
        if (Number.isFinite(s)) score = s;
      } else {
        const label = cleanText($m.find("label").text());
        if (label && !label.includes("Sub") && !label.includes("Dub") && !type) {
          type = label;
        }
      }
    });

    items.push({
      animeId,
      slug,
      latestEp: extractEpFromHref(href),
      title,
      jpTitle,
      poster,
      type: type || "TV",
      score,
      sub: subCount,
      dub: dubCount,
      total: totalCount,
      genres,
    });
  });

  // Parse pagination if present
  let currentPage = 1;
  let totalPages = 1;
  const activeTxt = cleanText($(".pagination .page-item.active").first().text());
  if (parseIntOrNull(activeTxt)) currentPage = parseIntOrNull(activeTxt);

  $(".pagination .page-link").each((_, el) => {
    const href = $(el).attr("href") || "";
    const pMatch = href.match(/[?&]page=(\d+)/);
    if (pMatch) {
      totalPages = Math.max(totalPages, Number.parseInt(pMatch[1], 10));
    }
    const txtNum = parseIntOrNull($(el).text());
    if (txtNum) totalPages = Math.max(totalPages, txtNum);
  });
  totalPages = Math.max(totalPages, currentPage);

  return { items, pagination: { currentPage, totalPages } };
}

/**
 * Parse `/ajax/anime/search?keyword=` compact cards (`.scaff.items > a.item`).
 */
export function parseQuickSearch(html) {
  const $ = cheerio.load(html || "");
  const items = [];
  $(".scaff.items > a.item").each((_, el) => {
    const $el = $(el);
    const href = $el.attr("href") || "";
    const slug = extractSlugFromHref(href);
    if (!slug) return;

    const poster = $el.find(".poster img").attr("src") || "";
    const $name = $el.find(".name").first();
    const title = cleanText($name.text());
    const jpTitle = $name.attr("data-jp") || "";
    const dots = $el.find(".meta .dot").toArray().map((d) => cleanText($(d).text()));

    const rating = dots[0] && dots[0] !== "?" ? dots[0] : null;
    const scoreNum = parseFloat(dots[1]);
    const score = Number.isFinite(scoreNum) ? scoreNum : null;
    const type = dots[2] || "TV";
    const year = dots[3] || "";

    items.push({
      slug,
      title,
      jpTitle,
      poster,
      rating,
      score,
      type,
      year,
    });
  });
  return items;
}

/**
 * Parse `/home` spotlight slides and Top Anime (day/week/month) leaderboards.
 */
export function parseHomePage(html) {
  const $ = cheerio.load(html || "");
  const spotlight = [];

  $(".swiper-slide").each((_, el) => {
    const $s = $(el);
    const $title = $s.find(".ak-title").first();
    if (!$title.length) return;
    const href = $s.find(".ak-btns a[href*='/watch/']").attr("href") || "";
    const slug = extractSlugFromHref(href);
    if (!slug) return;

    const details = $s.find(".ak-detail .it").toArray().map((it) => cleanText($(it).text()));
    spotlight.push({
      rankLabel: cleanText($s.find(".ak-sub").text()),
      slug,
      title: cleanText($title.text()),
      jpTitle: $title.attr("data-jp") || "",
      banner: $s.find(".cover img").attr("src") || "",
      type: details[0] || "TV",
      aired: details[1] || "",
      score: details[2] || "",
      episodes: details[3] || "",
      synopsis: cleanText($s.find(".ak-desc").text()),
    });
  });

  const topAnime = { day: [], week: [], month: [] };
  for (const period of ["day", "week", "month"]) {
    const seen = new Set();
    $(`#top-anime .tab-content[data-name="${period}"] a.item`).each((idx, el) => {
      const $a = $(el);
      const slug = extractSlugFromHref($a.attr("href") || "");
      if (!slug || seen.has(slug)) return;
      seen.add(slug);

      const $poster = $a.find(".poster").first();
      const $name = $a.find(".name").first();
      const rankTxt = cleanText($a.find(".n").text());
      const rank = parseIntOrNull(rankTxt) || idx + 1;

      topAnime[period].push({
        rank,
        animeId: $poster.attr("data-tip") || null,
        slug,
        title: cleanText($name.text()),
        jpTitle: $name.attr("data-jp") || "",
        poster: $poster.find("img").attr("src") || "",
        sub: parseIntOrNull($a.find(".ep-status.sub").first().text()),
        dub: parseIntOrNull($a.find(".ep-status.dub").first().text()),
        type: cleanText($a.find(".meta .dot").last().text()) || "TV",
      });
    });
  }

  const topTables = { newRelease: [], newAdded: [], completed: [] };
  const tableMap = [
    ["new-release", "newRelease"],
    ["new-added", "newAdded"],
    ["completed", "completed"],
  ];
  for (const [dataName, key] of tableMap) {
    const seen = new Set();
    $(`section.top-table[data-name="${dataName}"] .scaff.items > a.item`).each((_, el) => {
      const $a = $(el);
      const slug = extractSlugFromHref($a.attr("href") || "");
      if (!slug || seen.has(slug)) return;
      seen.add(slug);
      const $poster = $a.find(".poster").first();
      const $name = $a.find(".name").first();
      const dots = $a
        .find(".meta .dot")
        .toArray()
        .map((d) => cleanText($(d).text()))
        .filter(Boolean);

      topTables[key].push({
        animeId: $poster.attr("data-tip") || null,
        slug,
        title: cleanText($name.text()),
        jpTitle: $name.attr("data-jp") || "",
        poster: $poster.find("img").attr("src") || "",
        sub: parseIntOrNull($a.find(".ep-status.sub").first().text()),
        dub: parseIntOrNull($a.find(".ep-status.dub").first().text()),
        type: dots[1] || dots[0] || "TV",
        date: dots[2] || "",
      });
    });
  }

  return { spotlight, topAnime, topTables };
}

/**
 * Parse `/watch/{slug}` full anime metadata page.
 */
export function parseWatchDetail(html) {
  const $ = cheerio.load(html || "");
  const animeId =
    $("[data-anime-id]").first().attr("data-anime-id") ||
    $("#w-rating").attr("data-id") ||
    null;

  const $info = $("#w-info");
  const poster = $info.find(".poster img").attr("src") || "";
  const $h1 = $info.find("h1.title").first();
  const title = cleanText($h1.text());
  const jpTitle = $h1.attr("data-jp") || "";
  const altNames = cleanText($info.find(".names").text());
  const rating = cleanText($info.find(".meta.icons .rating").text());
  const quality = cleanText($info.find(".meta.icons .quality").text());
  const hasSub = $info.find(".meta.icons .sub").length > 0;
  const hasDub = $info.find(".meta.icons .dub").length > 0;
  const synopsis = cleanText($info.find(".synopsis .content").text());

  const meta = {};
  const genres = [];
  const studios = [];
  const producers = [];

  $info.find(".bmeta .meta > div").each((_, el) => {
    const $div = $(el);
    const rawText = cleanText($div.text());
    const colon = rawText.indexOf(":");
    if (colon === -1) return;
    const key = rawText.slice(0, colon).trim().toLowerCase();
    const val = rawText.slice(colon + 1).trim();

    if (key === "genres" || key === "genre") {
      $div.find("a").each((__, a) => {
        const name = cleanText($(a).text());
        const href = $(a).attr("href") || "";
        const slug = href.split("/genre/")[1]?.split(/[?#]/)[0] || "";
        if (name) genres.push({ name, slug });
      });
    } else if (key === "studios" || key === "studio") {
      $div.find("a, span[itemprop='name']").each((__, a) => {
        const name = cleanText($(a).text());
        if (name && !studios.includes(name)) studios.push(name);
      });
      if (!studios.length && val) studios.push(val);
    } else if (key === "producers" || key === "producer") {
      $div.find("a, span[itemprop='name']").each((__, a) => {
        const name = cleanText($(a).text());
        if (name && !producers.includes(name)) producers.push(name);
      });
      if (!producers.length && val) producers.push(val);
    } else {
      meta[key] = val;
    }
  });

  const score =
    $("#w-rating").attr("data-score") ||
    cleanText($("#w-rating [itemprop='ratingValue']").text()) ||
    meta.mal ||
    null;
  const reviewCount = cleanText($("#w-rating [itemprop='reviewCount']").text()) || null;

  // Sidebar recommendations / trending on watch page
  const recommendations = [];
  const seenRec = new Set();
  $(".sidebar .scaff.side.items .item, .sidebar .ani.items .item").each((_, el) => {
    const $el = $(el);
    const href = $el.attr("href") || $el.find("a[href*='/watch/']").first().attr("href") || "";
    const slug = extractSlugFromHref(href);
    if (!slug || seenRec.has(slug)) return;
    seenRec.add(slug);
    recommendations.push({
      animeId: $el.find("[data-tip]").attr("data-tip") || null,
      slug,
      title: cleanText($el.find(".name").first().text()),
      jpTitle: $el.find(".name").first().attr("data-jp") || "",
      poster: $el.find("img").attr("src") || "",
      meta: $el.find(".meta .dot").toArray().map((d) => cleanText($(d).text())),
    });
  });

  return {
    animeId,
    title,
    jpTitle,
    altNames,
    poster,
    rating,
    quality,
    hasSub,
    hasDub,
    synopsis,
    score,
    reviewCount,
    type: meta.type || "",
    premiered: meta.premiered || "",
    aired: meta.aired || "",
    status: meta.status || "",
    duration: meta.duration || "",
    episodesTotal: meta.episodes || "",
    malScore: meta.mal || score || "",
    genres,
    studios,
    producers,
    recommendations: recommendations.slice(0, 12),
  };
}

export function parseSeasons(html) {
  if (!html || typeof html !== "string") return [];
  const $ = cheerio.load(html);
  const seasons = [];
  $(".season").each((_, el) => {
    const $el = $(el);
    const $a = $el.find("a").first();
    const href = $a.attr("href") || "";
    const slug = extractSlugFromHref(href);
    const style = $a.attr("style") || "";
    const bgMatch = style.match(/url\(([^)]+)\)/i);
    const banner = bgMatch ? bgMatch[1].replace(/['"]/g, "") : "";
    const name = cleanText($el.find(".name").text());
    if (slug && name) {
      seasons.push({
        slug,
        name,
        banner,
        active: $el.hasClass("active"),
      });
    }
  });
  return seasons;
}

export function parseRelated(html) {
  if (!html || typeof html !== "string") return [];
  const $ = cheerio.load(html);
  const items = [];
  $(".item").each((_, el) => {
    const $el = $(el);
    const href = $el.find("a").first().attr("href") || "";
    const slug = extractSlugFromHref(href);
    const keywordMatch = href.match(/[?&]keyword=([^&]+)/);
    const title = cleanText($el.find(".name").text());
    const relation = cleanText($el.find(".relation").attr("id") || $el.find(".relation").text());
    const poster = $el.find("img").attr("src") || "";
    const animeId = $el.find(".poster").attr("data-tip") || null;
    const meta = $el.find(".meta .dot").toArray().map((d) => cleanText($(d).text()));
    if (title) {
      items.push({
        animeId,
        slug: slug || null,
        searchKeyword: keywordMatch ? decodeURIComponent(keywordMatch[1]) : title,
        title,
        relation,
        poster,
        meta,
      });
    }
  });
  return items;
}

export function parseEpisodes(html) {
  const $ = cheerio.load(html || "");
  const episodes = [];
  const seen = new Set();

  $("ul.ep-range li").each((_, li) => {
    const $li = $(li);
    const $a = $li.find("a[data-id]").first();
    if (!$a.length) return;
    const id = $a.attr("data-id");
    if (!id || seen.has(id)) return;
    seen.add(id);

    const num = $a.attr("data-num") || cleanText($a.find("b").text());
    const title =
      cleanText($li.attr("title")) ||
      cleanText($a.find(".ep-name, .name").text()) ||
      `Episode ${num}`;

    episodes.push({
      id,
      num,
      slug: $a.attr("data-slug") || num,
      malId: $a.attr("data-mal") || "",
      timestamp: $a.attr("data-timestamp") || "",
      sub: $a.attr("data-sub") === "1",
      dub: $a.attr("data-dub") === "1",
      serverToken: $a.attr("data-ids") || "",
      title,
    });
  });

  return episodes;
}

export function parseServers(html) {
  const $ = cheerio.load(html || "");
  const groups = { sub: [], dub: [] };

  $(".servers .type").each((_, el) => {
    const $group = $(el);
    const type = ($group.attr("data-type") || "sub").toLowerCase();
    const list = type === "dub" ? groups.dub : groups.sub;
    $group.find("li[data-link-id]").each((__, li) => {
      const $li = $(li);
      list.push({
        type,
        name: cleanText($li.text()),
        linkId: $li.attr("data-link-id") || "",
        svId: $li.attr("data-sv-id") || "",
        epId: $li.attr("data-ep-id") || "",
        cmid: $li.attr("data-cmid") || "",
      });
    });
  });

  return groups;
}

export function parseWeeklyScheduleDays(html) {
  const $ = cheerio.load(html || "");
  const days = [];
  $(".sc-day").each((_, el) => {
    const $el = $(el);
    days.push({
      time: $el.attr("data-time") || "",
      label: $el.attr("data-label") || "",
      date: cleanText($el.find(".sc-date").text()),
      weekday: cleanText($el.find(".sc-wd").text()),
      count: cleanText($el.find(".sc-cnt").text()),
      today: $el.hasClass("today") || $el.hasClass("on"),
      past: $el.hasClass("past"),
    });
  });

  // Also capture initial active day entries if bundled in schedule/page
  const entries = parseScheduleDateEntries(html);
  return { days, entries };
}

export function parseScheduleDateEntries(html) {
  const $ = cheerio.load(html || "");
  const items = [];

  $(".sc-grp").each((_, grp) => {
    const $grp = $(grp);
    const airingTs = Number.parseInt($grp.attr("data-airing") || "0", 10) || null;
    const timeLabel = cleanText($grp.find(".sc-time").text());
    const aired = $grp.hasClass("aired");

    $grp.find(".sc-card").each((__, card) => {
      const $c = $(card);
      const href = $c.attr("href") || "";
      const slug = extractSlugFromHref(href);
      if (!slug) return;
      items.push({
        animeId: $c.attr("data-tip") || null,
        slug,
        ep: extractEpFromHref(href),
        type: ($c.attr("data-type") || "sub").toLowerCase(),
        title: cleanText($c.find(".sc-name").text()),
        jpTitle: $c.find(".sc-name").attr("data-jp") || "",
        episodeLabel: cleanText($c.find(".sc-ep").text()),
        synopsis: cleanText($c.find(".sc-des").text()),
        poster: $c.find("img").attr("src") || "",
        genres: $c.find(".sc-gen span").toArray().map((g) => cleanText($(g).text())),
        airingTs,
        timeLabel,
        aired,
      });
    });
  });

  return items;
}

export function parseTooltip(html) {
  const $ = cheerio.load(html || "");
  const $title = $(".title").first();
  const synopsis = cleanText($(".synopsis").text());
  const details = {};
  $(".meta-bl > div").each((_, el) => {
    const spans = $(el).find("span").toArray();
    if (spans.length >= 2) {
      const key = cleanText($(spans[0]).text()).replace(/:$/, "").toLowerCase();
      const val = cleanText($(spans[1]).text());
      if (key) details[key] = val;
    }
  });
  return {
    title: cleanText($title.text()),
    jpTitle: $title.attr("data-jp") || "",
    rating: cleanText($(".rating").text()),
    quality: cleanText($(".quality").text()),
    sub: parseIntOrNull($(".ep-status.sub").text()),
    dub: parseIntOrNull($(".ep-status.dub").text()),
    total: parseIntOrNull($(".ep-status.total").text()),
    synopsis,
    details,
  };
}
