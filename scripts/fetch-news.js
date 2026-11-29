/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const Parser = require("rss-parser");
const { GoogleGenerativeAI, SchemaType } = require("@google/generative-ai");

const DATA_FILE = path.join(__dirname, "..", "data", "news.json");
const ARCHIVE_FILE = path.join(__dirname, "..", "data", "archive.json");
const VISION_CACHE_FILE = path.join(__dirname, "..", "data", "vision-cache.json");
const MAX_TRENDING_AGE_MS = 24 * 60 * 60 * 1000; // Trending window: 24 hours
const MAX_ALL_AGE_MS = 72 * 60 * 60 * 1000; // Front-page active window: 72 hours
const MAX_ARCHIVE_AGE_MS = 10 * 24 * 60 * 60 * 1000; // Full deletion window: 10 days
const MIN_TARGET_ARTICLES = 30; // Bootstrap rapidly when below 30 baseline stories
const MAX_STORED_ARTICLES = 60; // Maximum active front-page stories before moving to archive
const MAX_ARCHIVE_ARTICLES = 1000; // Maximum archived SEO stories (<= 10 days)
const BOOTSTRAP_NEW_PER_RUN = 10; // Fill quickly when < 30 stories exist
const STEADY_NEW_PER_RUN = 2; // Steady addition every 30-minute run once >= 30
const MAX_STEADY_NEW_PER_RUN = 5; // Allow extra replacements when 72h rollover opens slots
const CANDIDATE_POOL_SIZE = 16;
const API_DELAY_MS = 4600; // >=4.6s between Gemini API calls (~13 RPM, safe under 15 RPM free quota)
const VISION_AUDIT_MODE = process.argv.includes("--audit-vision");
const VALID_CATEGORIES = ["PC", "Console", "Industry", "Reviews", "Walkthrough", "Social Opinions"];
const VALID_SENTIMENTS = ["Backlash", "Divided", "Hyped", "Heated", "Mixed"];
const VALID_SCALES = ["AAA", "AA", "Indie"];

const MODEL_NAME = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const FEEDS = [
  { source: "IGN", url: "https://feeds.ign.com/ign/games-all" },
  { source: "PC Gamer", url: "https://www.pcgamer.com/rss/" },
  { source: "Eurogamer", url: "https://www.eurogamer.net/feed" },
  { source: "GameSpot", url: "https://www.gamespot.com/feeds/news/" },
  { source: "VGC", url: "https://www.videogameschronicle.com/feed/" },
  { source: "Kotaku", url: "https://kotaku.com/rss" },
  { source: "Insider Gaming", url: "https://insider-gaming.com/feed/" },
  { source: "PCGamesN", url: "https://www.pcgamesn.com/mainrss.xml" },
  { source: "Rock Paper Shotgun", url: "https://www.rockpapershotgun.com/feed/news" },
  { source: "Nintendo Life", url: "https://www.nintendolife.com/feeds/latest" },
  { source: "Push Square", url: "https://www.pushsquare.com/feeds/latest" },
  { source: "Polygon", url: "https://www.polygon.com/rss/index.xml" },
  { source: "Gematsu", url: "https://www.gematsu.com/feed" },
];

const NOISE_PATTERNS = [
  /\b(wordle|connections|strands|quordle|nyt mini|crossword|sudoku|hints today)\b/i,
  /\b(walmart|best buy|amazon|target|newegg|prime day|black friday|cyber monday)\b/i,
  /\b(promo code|coupon|discount code|lowest price|price drop|on sale|slashes .* to \$|save \$|deals?\b|buying guide|gift guide|gift ideas?|best gifts?|stocking stuffers?|wish\s?list this)\b/i,
  /\b(budget .*(?:gamepad|controller|headset|keyboard|mouse|monitor|laptop)|top-rated .* under \$\d+|best .* under \$\d+|upgrade your pc setup)\b/i,
  /\b(eshop .* lineup|thanksgiving lineup|weekly sales roundup|free dice links?|codes \(|tier list|all .* locations|how to get them|all .* scenes|easiest .* location|fastest .* in )\b/i,
  /\b(windows telnet|horoscope|streaming deal|watch .* online|denny's|stephen king|box office|tv series|movie|picross)\b/i,
];

// Tier 1: Flagship AAA franchises, platforms & mega-fanbase titles
const AAA_FRANCHISE_PATTERNS = [
  /\b(grand theft auto|gta\s?6|gta\s?vi|rockstar|red dead|witcher|cyberpunk|cd projekt)\b/i,
  /\b(elden ring|fromsoftware|dark souls|bloodborne|sekiro|hollow knight|silksong)\b/i,
  /\b(playstation|ps5|ps6|sony|god of war|last of us|spider-man|wolverine|ghost of yotei|intergalactic)\b/i,
  /\b(nintendo|switch 2|zelda|mario|pok[eé]mon|metroid|xenoblade|smash bros)\b/i,
  /\b(xbox|halo|forza|fable|gears of war|elder scrolls|fallout|starfield|doom|bethesda)\b/i,
  /\b(call of duty|modern warfare|black ops|battlefield|counter-strike|valorant|fortnite|minecraft|roblox)\b/i,
  /\b(resident evil|monster hunter|capcom|final fantasy|kingdom hearts|square enix|metal gear|silent hill)\b/i,
  /\b(world of warcraft|diablo|overwatch|blizzard|league of legends|riot|baldur'?s gate|half-life|valve|steam)\b/i,
  /\b(assassin'?s creed|ubisoft|far cry|ea sports|skate\.|apex legends|marvel rivals|destiny|nvidia|rtx)\b/i,
  /\b(warhammer|space marine|dawn of war|phantom blade zero|crimson desert|borderlands|death stranding)\b/i,
];

// Rumors, leaks & upcoming reveals
const RUMOR_AND_UPCOMING_SIGNALS = [
  { pattern: /\b(rumou?r(?:ed|s)?|leak(?:ed|s)?|insider|reportedly|datamine[ds]?|unconfirmed|speculat(?:e|ion))\b/i, weight: 22 },
  { pattern: /\b(upcoming|release date|launch(?:es|ed|ing)?|delay(?:ed)?|postpone[sd]?|coming to|early access)\b/i, weight: 16 },
  { pattern: /\b(announce[sd]?|reveal(?:ed|s)?|unveil(?:ed|s)?|trailer|gameplay|showcase|state of play|nintendo direct|beta|demo)\b/i, weight: 15 },
  { pattern: /\b(expansion|dlc|season|overhaul|remake|remaster|sequel|patch|update)\b/i, weight: 12 },
];

const CONTROVERSY_SIGNALS = [
  /\b(backlash|controvers(?:y|ial)|outrage|slams?|slammed|fury|furious|boycott|review bomb(?:ing|ed)?)\b/i,
  /\b(frustration|angry|fuming|upset|unhappy|admits|apolog(?:y|ize|ies)|deletes? (?:post|tweet)|retract(?:s|ed)?)\b/i,
  /\b(bans?|banned|union|layoff|fired|strike|lawsuit|sued|dmca|takedown|piracy|tariff)\b/i,
  /\b(generative ai|ai slop|ai psychosis|microtransaction|pay-to-win|nerf(?:s|ed)?|cancel(?:ed|led)?|broken|bug)\b/i,
];

const BAD_IMAGE_PATTERNS = [
  /(?:avatar|logo|author|profile|favicon|sprite|placeholder|default|badge|1x1|blank|pixel|flag_of_)/i,
  /\/(?:authors?|themes?|icons?)\//i,
  /\.svg(?:\?|$)/i,
  // Reject Cloudflare-challenged / anti-hotlink CDNs that return 403 HTML to browsers
  /^https?:\/\/(?:images\.(?:nintendolife|pushsquare|purexbox|timeextension)\.com|www\.videogameschronicle\.com\/files)\//i,
];

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "over", "after",
  "about", "more", "than", "new", "out", "now", "all", "its", "are", "was", "has",
  "have", "will", "how", "why", "what", "when", "game", "games", "gaming", "players",
  "report", "says", "amid", "following", "fans", "could", "would", "should",
]);

const REQUEST_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

const parser = new Parser({
  timeout: 15000,
  headers: {
    "User-Agent": REQUEST_HEADERS["User-Agent"],
    Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
  },
  customFields: {
    item: [
      ["media:content", "mediaContent", { keepArray: true }],
      ["media:thumbnail", "mediaThumbnail"],
      ["content:encoded", "contentEncoded"],
      ["dc:content", "dcContent"],
    ],
  },
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getArticleAgeMs(isoDate, referenceNowMs = Date.now()) {
  const ms = new Date(isoDate).getTime();
  if (Number.isNaN(ms)) return Infinity;
  return Math.max(0, referenceNowMs - ms);
}

function isWithinHours(isoDate, maxAgeMs, referenceNowMs = Date.now()) {
  return getArticleAgeMs(isoDate, referenceNowMs) <= maxAgeMs;
}

function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl.trim());
    const trackingParams = [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "fbclid",
      "gclid",
      "ref",
    ];
    for (const param of trackingParams) {
      parsed.searchParams.delete(param);
    }
    parsed.hash = "";
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

function createId(url) {
  return crypto.createHash("sha256").update(url).digest("hex").slice(0, 16);
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;|&#8217;|&#8216;/gi, "'")
    .replace(/&#8220;|&#8221;/gi, '"')
    .replace(/&#8211;|&#8212;|&mdash;|&ndash;/gi, "-")
    .replace(/&hellip;/gi, "...")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)));
}

function stripHtml(html) {
  if (!html || typeof html !== "string") return "";
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

function isUsableImageCandidate(url) {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (BAD_IMAGE_PATTERNS.some((re) => re.test(trimmed))) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isLowResThumbnail(url) {
  if (!url) return true;
  return /[?&](w|width)=([1-6]\d\d)\b/i.test(url);
}

function upgradeImageResolution(url) {
  if (!url) return url;
  if (/gamespot\.com\/wp-content\/uploads\//i.test(url)) {
    return url.replace(/([?&]w=)\d+/i, "$11200");
  }
  if (/assetsio\.gnwcdn\.com\//i.test(url)) {
    return url.replace(/([?&]width=)(\d+)/i, (_, prefix, num) =>
      Number(num) < 1200 ? `${prefix}1200` : `${prefix}${num}`
    );
  }
  if (/static0\.polygonimages\.com\//i.test(url)) {
    try {
      const parsed = new URL(url);
      parsed.searchParams.set("w", "1200");
      parsed.searchParams.set("h", "675");
      parsed.searchParams.set("fit", "crop");
      parsed.searchParams.set("fm", "webp");
      parsed.searchParams.set("q", "85");
      return parsed.toString();
    } catch {
      return url;
    }
  }
  if (/assets-prd\.ignimgs\.com\//i.test(url)) {
    try {
      const parsed = new URL(url);
      const currentW = Number(parsed.searchParams.get("width") || "0");
      if (!currentW || currentW > 1280 || currentW < 960) {
        parsed.searchParams.set("width", "1280");
      }
      parsed.searchParams.set("format", "jpg");
      parsed.searchParams.set("auto", "webp");
      if (!parsed.searchParams.has("quality")) {
        parsed.searchParams.set("quality", "80");
      }
      return parsed.toString();
    } catch {
      return url;
    }
  }
  return url;
}

function extractRssImage(item) {
  if (
    item.enclosure?.url &&
    (!item.enclosure.type || item.enclosure.type.startsWith("image/")) &&
    isUsableImageCandidate(item.enclosure.url)
  ) {
    return upgradeImageResolution(item.enclosure.url.trim());
  }

  const mediaList = Array.isArray(item.mediaContent)
    ? item.mediaContent
    : item.mediaContent
      ? [item.mediaContent]
      : [];

  for (const media of mediaList) {
    const attrs = media?.$ || media;
    const candidate = attrs?.url;
    const isImage =
      !attrs?.medium && !attrs?.type
        ? true
        : attrs?.medium === "image" || String(attrs?.type || "").startsWith("image/");
    if (isImage && isUsableImageCandidate(candidate)) {
      return upgradeImageResolution(candidate.trim());
    }
  }

  const thumb = item.mediaThumbnail;
  const thumbCandidate =
    typeof thumb === "string"
      ? thumb
      : thumb?.$?.url || thumb?._ || thumb?.url || null;
  if (isUsableImageCandidate(thumbCandidate)) {
    return upgradeImageResolution(thumbCandidate.trim());
  }

  for (const htmlField of [item.contentEncoded, item.dcContent, item.content, item.description]) {
    if (!htmlField || typeof htmlField !== "string") continue;
    const imgMatch = htmlField.match(/<img[^>]+src=["']([^"']+)["']/i);
    if (imgMatch?.[1]) {
      const candidate = decodeEntities(imgMatch[1].trim());
      if (isUsableImageCandidate(candidate)) {
        return upgradeImageResolution(candidate);
      }
    }
  }

  return "";
}

function extractRssBodyText(item) {
  const candidates = [
    stripHtml(item.contentEncoded),
    stripHtml(item.dcContent),
    stripHtml(item.content),
    stripHtml(item.description),
    item.contentSnippet || "",
  ];

  let best = "";
  for (const text of candidates) {
    if (text && text.length > best.length) {
      best = text;
    }
  }
  return best.slice(0, 6000);
}

function extractArticleImageCandidates(html, baseUrl) {
  const seen = new Set();
  const list = [];
  const pushCandidate = (raw) => {
    if (!raw) return;
    let url = decodeEntities(String(raw).trim());
    if (url.startsWith("/") && baseUrl) {
      try {
        url = new URL(url, baseUrl).toString();
      } catch {
        return;
      }
    }
    if (!isUsableImageCandidate(url)) return;
    const upgraded = upgradeImageResolution(url);
    if (!seen.has(upgraded)) {
      seen.add(upgraded);
      list.push(upgraded);
    }
  };

  const patterns = [
    /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i,
  ];
  for (const regex of patterns) {
    const match = html.match(regex);
    if (match?.[1]) pushCandidate(match[1]);
  }

  const articleMatch = html.match(/<article\b[\s\S]*?<\/article>/i);
  if (articleMatch) {
    const imgMatches = articleMatch[0].matchAll(
      /<img[^>]+(?:src|data-src|data-lazy-src)=["']([^"']+)["']/gi
    );
    for (const m of imgMatches) {
      pushCandidate(m[1]);
      if (list.length >= 5) break;
    }
  }

  return list;
}

function extractMetaImageFromHtml(html, baseUrl) {
  return extractArticleImageCandidates(html, baseUrl)[0] || "";
}

function extractArticleParagraphsFromHtml(html) {
  const articleMatch =
    html.match(/<article\b[\s\S]*?<\/article>/i) ||
    html.match(/<main\b[\s\S]*?<\/main>/i);
  const scope = (articleMatch ? articleMatch[0] : html)
    .replace(/<(script|style|noscript|nav|aside|footer|header|form)[\s\S]*?<\/\1>/gi, " ");

  const paragraphs = [];
  const pRegex = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  let match;
  while ((match = pRegex.exec(scope)) !== null) {
    const text = stripHtml(match[1]);
    if (
      text.length >= 50 &&
      !/^(read more|subscribe|sign up|follow us|copyright|all rights reserved|image credit)/i.test(
        text
      )
    ) {
      paragraphs.push(text);
    }
  }
  return paragraphs.join("\n\n").slice(0, 6000);
}

async function fetchResponseWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(url, options = {}, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) return null;
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const MIN_IMAGE_WIDTH = 700;
const MIN_IMAGE_HEIGHT = 360;
const MIN_IMAGE_ASPECT = 1.45;
const MAX_IMAGE_ASPECT = 2.15;
const MAX_VISION_CACHE_ENTRIES = 600;
const UNATTRACTIVE_SLUG_RE = /naked|glitch|sex|cat[-_]gta|powerwash|dualsense|controller|gamepad|headset|screenshot-\d|img_\d/i;

let nextAllowedGeminiCallAt = 0;

async function scheduleGeminiCall(fn) {
  const now = Date.now();
  const waitMs = Math.max(0, nextAllowedGeminiCallAt - now);
  if (waitMs > 0) {
    await sleep(waitMs);
  }
  nextAllowedGeminiCallAt = Date.now() + API_DELAY_MS;
  try {
    return await fn();
  } catch (err) {
    const errText = String(err?.message || "");
    if (/503|429|Service Unavailable|high demand|Too Many Requests/i.test(errText)) {
      const retryMatch = errText.match(/retry in ([\d.]+)s/i);
      const backoffMs = retryMatch
        ? Math.min(20000, Math.ceil(Number(retryMatch[1]) * 1000) + 1000)
        : 10000;
      await sleep(backoffMs);
      nextAllowedGeminiCallAt = Date.now() + API_DELAY_MS;
      return await fn();
    }
    throw err;
  }
}

function readVisionCache() {
  try {
    if (!fs.existsSync(VISION_CACHE_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(VISION_CACHE_FILE, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeVisionCache(cache, activeUrls = new Set()) {
  const entries = Object.entries(cache || {});
  const cutoffMs = Date.now() - 14 * 24 * 60 * 60 * 1000;
  const pruned = {};
  const kept = entries
    .filter(([, val]) => {
      const ts = new Date(val?.checkedAt || 0).getTime();
      return !Number.isNaN(ts) && ts >= cutoffMs;
    })
    .sort((a, b) => {
      const aActive = activeUrls.has(a[0].split("::")[0]) ? 1 : 0;
      const bActive = activeUrls.has(b[0].split("::")[0]) ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return new Date(b[1].checkedAt).getTime() - new Date(a[1].checkedAt).getTime();
    })
    .slice(0, MAX_VISION_CACHE_ENTRIES);

  for (const [k, v] of kept) {
    pruned[k] = v;
  }
  fs.mkdirSync(path.dirname(VISION_CACHE_FILE), { recursive: true });
  fs.writeFileSync(VISION_CACHE_FILE, `${JSON.stringify(pruned, null, 2)}\n`, "utf-8");
}

function getVisionCacheKey(imageUrl, gameTitle, articleTitle = "") {
  const target = gameTitle && gameTitle.trim().length >= 3
    ? normalizeTitleText(gameTitle)
    : `topic:${Array.from(extractTopicTokens(articleTitle)).slice(0, 4).join("-") || "general"}`;
  return `${upgradeImageResolution(imageUrl)}::${target}`;
}

async function verifyImageWithVision(visionModel, imageUrl, headline, gameTitle, visionCache = {}) {
  if (!visionModel || !imageUrl) return true;
  const cacheKey = getVisionCacheKey(imageUrl, gameTitle, headline);
  if (Object.prototype.hasOwnProperty.call(visionCache, cacheKey)) {
    return Boolean(visionCache[cacheKey]?.ok);
  }

  try {
    const res = await fetchResponseWithTimeout(
      imageUrl,
      {
        method: "GET",
        headers: {
          "User-Agent": REQUEST_HEADERS["User-Agent"],
          Accept: "image/jpeg,image/png,image/webp,*/*;q=0.8",
        },
      },
      9000
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => { });
      return false;
    }
    const contentType = (res.headers.get("content-type") || "image/jpeg").split(";")[0];
    if (!contentType.startsWith("image/") || contentType.includes("svg")) {
      await res.body?.cancel().catch(() => { });
      return false;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength < 8000 || buf.byteLength > 2.2 * 1024 * 1024) {
      return false;
    }

    const prompt = [
      "You are the Visual Editor for Gamer Yap, a leading gaming news publication.",
      "Evaluate whether this candidate image is BOTH topically relevant AND visually attractive as the widescreen thumbnail for this article.",
      "IMPORTANT CALENDAR CONTEXT: Assume today is late 2026. Recently launched or upcoming titles (including GTA 6, The Witcher 4, Hollow Knight: Silksong, Fable, Forza Horizon 6, etc.) DO have genuine gameplay and cutscene screenshots. Never reject a screenshot merely because you do not recognize the exact scene beyond your pre-2026 training data.",
      `Headline: "${headline}"`,
      `Primary Game: "${gameTitle || "General Gaming / Hardware / Industry"}"`,
      "Rules for relevant = true:",
      "- Reject hardware/controller/console photos (e.g. PlayStation DualSense, Xbox box) when the story is an in-game guide, mission, story, or update—unless the headline is about hardware/accessories.",
      "- Reject live-action TV show/actor photos, unrelated franchises, logos from different games, or generic meme/stock graphics.",
      "Rules for attractive = true:",
      "- Approve sharp, vibrant, well-composed key art, in-game screenshots, or crisp product/event photos.",
      "- Reject mostly pitch-black / muddy dark frames, blurry upscaled shots, bare settings menus/spreadsheets, watermarks, awkward head crops, or loud YouTube clickbait arrows/text boxes covering the image.",
      "score: integer 1-10 for visual appeal and fit.",
    ].join("\n");

    const response = await scheduleGeminiCall(() =>
      visionModel.generateContent([
        prompt,
        { inlineData: { data: buf.toString("base64"), mimeType: contentType } },
      ])
    );
    const verdict = JSON.parse(response.response.text());
    const ok = Boolean(verdict.relevant && verdict.attractive && Number(verdict.score) >= 6);
    visionCache[cacheKey] = {
      ok,
      score: Number(verdict.score) || 0,
      reason: String(verdict.reason || "").slice(0, 180),
      checkedAt: new Date().toISOString(),
    };
    if (!ok) {
      console.log(
        `[VISION REJECT] (${verdict.score}/10 rel:${verdict.relevant} att:${verdict.attractive}) "${headline.slice(0, 50)}" -> ${verdict.reason}`
      );
    }
    return ok;
  } catch (err) {
    console.warn(`[VISION WARN] Skipped visual check for "${headline.slice(0, 45)}":`, err.message);
    return true;
  }
}

function parseImageDimensions(buf) {
  if (!buf || buf.length < 10) return null;

  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }

  if (buf.length >= 10 && (buf.toString("ascii", 0, 6) === "GIF87a" || buf.toString("ascii", 0, 6) === "GIF89a")) {
    return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  }

  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
    }
  }

  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buf.readUInt16BE(i + 2);
      if (segLen < 2) break;
      i += 2 + segLen;
    }
  }

  return null;
}

async function readImageHeaderDimensions(res, maxBytes = 65536) {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks = [];
  let totalRead = 0;

  try {
    while (totalRead < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(Buffer.from(value));
      totalRead += value.byteLength;
      const merged = Buffer.concat(chunks);
      const dims = parseImageDimensions(merged);
      if (dims) {
        return dims;
      }
    }
    return parseImageDimensions(Buffer.concat(chunks));
  } finally {
    await reader.cancel().catch(() => { });
  }
}

const verifiedImageCache = new Map();

async function verifyImageUrl(url) {
  if (!isUsableImageCandidate(url)) return false;
  if (verifiedImageCache.has(url)) {
    return verifiedImageCache.get(url);
  }
  const result = await (async () => {
    try {
      const imageHeaders = {
        "User-Agent": REQUEST_HEADERS["User-Agent"],
        Accept: "image/jpeg,image/png,image/webp,*/*;q=0.8",
        "Sec-Fetch-Dest": "image",
        "Sec-Fetch-Mode": "no-cors",
        Range: "bytes=0-65535",
      };

      let res = await fetchResponseWithTimeout(
        url,
        { method: "GET", headers: imageHeaders },
        7000
      );

      if (res.status === 416) {
        await res.body?.cancel().catch(() => { });
        const { Range: _unused, ...noRangeHeaders } = imageHeaders;
        void _unused;
        res = await fetchResponseWithTimeout(
          url,
          { method: "GET", headers: noRangeHeaders },
          7000
        );
      }

      const ok = res.ok;
      const cfMitigated = res.headers.get("cf-mitigated");
      const contentType = res.headers.get("content-type") || "";
      const contentRange = res.headers.get("content-range") || "";
      const totalMatch = contentRange.match(/\/(\d+)$/);
      const totalBytes = totalMatch
        ? Number(totalMatch[1])
        : Number(res.headers.get("content-length") || "0");

      if (!ok || cfMitigated || !contentType || !contentType.startsWith("image/") || (totalBytes > 0 && totalBytes < 8000)) {
        await res.body?.cancel().catch(() => { });
        return false;
      }

      const dims = await readImageHeaderDimensions(res);
      if (!dims || !dims.w || !dims.h) {
        return false;
      }

      const aspect = dims.w / dims.h;
      if (
        dims.w < MIN_IMAGE_WIDTH ||
        dims.h < MIN_IMAGE_HEIGHT ||
        aspect < MIN_IMAGE_ASPECT ||
        aspect > MAX_IMAGE_ASPECT
      ) {
        return false;
      }

      return true;
    } catch {
      return false;
    }
  })();
  verifiedImageCache.set(url, result);
  return result;
}

function normalizeTitleText(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\bvi\b/g, "6")
    .replace(/\biv\b/g, "4")
    .replace(/\biii\b/g, "3")
    .replace(/\bii\b/g, "2")
    .replace(/\bv\b/g, "5");
}

function extractInstallmentNumbers(text) {
  const norm = normalizeTitleText(text);
  return new Set(norm.match(/\b\d+\b/g) || []);
}

function doesTitleMatchGame(candidateTitle, query) {
  if (!candidateTitle || !query) return false;
  if (
    /\b(soundtrack|ost|artbook|asset pack|graphic assets|4k graphic|server|sdk|benchmark|wallpaper|music pack|deluxe upgrade|season pass)\b/i.test(
      candidateTitle
    ) &&
    !/\b(soundtrack|ost|artbook)\b/i.test(query)
  ) {
    return false;
  }

  const queryNums = extractInstallmentNumbers(query);
  const candNums = extractInstallmentNumbers(candidateTitle);
  for (const num of queryNums) {
    if (!candNums.has(num)) return false;
  }

  const qNorm = normalizeTitleText(query).replace(/[^a-z0-9\s]/g, " ");
  const cNorm = normalizeTitleText(candidateTitle).replace(/[^a-z0-9\s]/g, " ");
  const qCompact = qNorm.replace(/\s+/g, "");
  const cCompact = cNorm.replace(/\s+/g, "");
  if (qCompact.length >= 4 && cCompact.includes(qCompact)) {
    return true;
  }

  const qWords = qNorm
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  const cWords = new Set(cNorm.split(/\s+/).filter(Boolean));
  if (qWords.length === 0) return false;

  let hits = 0;
  for (const w of qWords) {
    if (cWords.has(w)) hits++;
  }
  return hits / qWords.length >= 0.75;
}

async function findSteamGameImageCandidates(query) {
  if (!query || query.length < 3) return [];
  try {
    const searchUrl = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(
      query
    )}&l=english&cc=US`;
    const searchJson = await fetchJsonWithTimeout(
      searchUrl,
      { headers: { "User-Agent": REQUEST_HEADERS["User-Agent"] } },
      6000
    );
    const items = searchJson?.items || [];
    const strictMatches = items.filter((it) => doesTitleMatchGame(it.name, query));
    if (strictMatches.length === 0) return [];

    const verified = [];
    for (const match of strictMatches.slice(0, 2)) {
      if (!match?.id) continue;
      const detailsJson = await fetchJsonWithTimeout(
        `https://store.steampowered.com/api/appdetails?appids=${match.id}`,
        { headers: { "User-Agent": REQUEST_HEADERS["User-Agent"] } },
        6000
      );
      const appData = detailsJson?.[String(match.id)]?.data;
      if (!appData || !doesTitleMatchGame(appData.name || match.name, query)) {
        continue;
      }

      const candidates = [
        ...(Array.isArray(appData.screenshots) ? appData.screenshots.slice(0, 4).map((s) => s?.path_full) : []),
        appData.background_raw,
        appData.header_image,
      ].filter(Boolean);

      for (const img of candidates) {
        if (await verifyImageUrl(img)) {
          verified.push(img);
        }
      }
      if (verified.length > 0) return verified;
    }
    return verified;
  } catch {
    return [];
  }
}

async function findWikipediaImage(query) {
  if (!query || query.length < 3) return "";
  try {
    const searchQueries = [query, `${query} video game`];
    for (const sq of searchQueries) {
      const searchJson = await fetchJsonWithTimeout(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
          sq
        )}&srlimit=3&format=json`,
        { headers: { "User-Agent": "GamerYapBot/1.0 (https://github.com)" } },
        5000
      );
      const results = searchJson?.query?.search || [];
      for (const entry of results.slice(0, 3)) {
        if (!entry?.title || !doesTitleMatchGame(entry.title, query)) continue;

        const summary = await fetchJsonWithTimeout(
          `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(entry.title)}`,
          { headers: { "User-Agent": "GamerYapBot/1.0 (https://github.com)" } },
          5000
        );
        const desc = `${summary?.description || ""} ${summary?.extract || ""}`;
        if (
          /\b(film|movie|animated feature|soundtrack album|studio album|television series)\b/i.test(
            desc
          ) &&
          !/\bvideo game\b/i.test(desc)
        ) {
          continue;
        }

        const candidates = [
          summary?.originalimage?.source,
          summary?.thumbnail?.source,
        ].filter(Boolean);

        for (const img of candidates) {
          if (
            isUsableImageCandidate(img) &&
            isImageRelevantToGame(img, query, entry.title) &&
            (await verifyImageUrl(img))
          ) {
            return img;
          }
        }
      }
    }
    return "";
  } catch {
    return "";
  }
}

const KNOWN_FRANCHISE_SLUG_GROUPS = [
  { slugs: ["gta", "grand-theft", "grand_theft", "lucia", "vice-city", "vice_city"], match: /\b(grand theft auto|gta|rockstar)\b/ },
  { slugs: ["witcher", "ciri", "geralt"], match: /\bwitcher\b/ },
  { slugs: ["farcry", "far-cry", "far_cry"], match: /\bfar\s?cry\b/ },
  { slugs: ["silksong", "hollow-knight", "hollow_knight", "cherry-time"], match: /\b(silksong|hollow knight|team cherry)\b/ },
  { slugs: ["elden"], match: /\belden ring\b/ },
  { slugs: ["fortnite"], match: /\bfortnite\b/ },
  { slugs: ["minecraft"], match: /\bminecraft\b/ },
  { slugs: ["valorant"], match: /\bvalorant\b/ },
  { slugs: ["fable"], match: /\bfable\b/ },
  { slugs: ["exoprimal"], match: /\bexoprimal\b/ },
  { slugs: ["zelda", "ocarina"], match: /\b(zelda|ocarina|link|hyrule)\b/ },
  { slugs: ["pokemon"], match: /\bpok[eé]mon\b/ },
  { slugs: ["subnautica"], match: /\bsubnautica\b/ },
  { slugs: ["diablo"], match: /\bdiablo\b/ },
  { slugs: ["warframe"], match: /\bwarframe\b/ },
  { slugs: ["cyberpunk"], match: /\bcyberpunk\b/ },
  { slugs: ["halo"], match: /\bhalo\b/ },
  { slugs: ["starfield"], match: /\bstarfield\b/ },
  { slugs: ["fallout"], match: /\bfallout\b/ },
  { slugs: ["overwatch"], match: /\boverwatch\b/ },
  { slugs: ["forza"], match: /\bforza\b/ },
  { slugs: ["simpsons"], match: /\bsimpsons\b/ },
  { slugs: ["crimson-desert", "crimson_desert"], match: /\bcrimson desert\b/ },
  { slugs: ["phantom-blade", "phantom_blade"], match: /\bphantom blade\b/ },
  { slugs: ["space-marine", "space_marine"], match: /\bspace marine\b/ },
  { slugs: ["dawn-of-war", "dawn_of_war"], match: /\bdawn of war\b/ },
];

function isOpaqueHashImageUrl(imageUrl) {
  if (!imageUrl) return true;
  if (/cdn\.mos\.cms\.futurecdn\.net\//i.test(imageUrl)) return true;
  let filename = "";
  try {
    filename = decodeURIComponent(new URL(imageUrl).pathname.split("/").pop() || "");
  } catch {
    filename = imageUrl.split("/").pop() || "";
  }
  const stem = filename.replace(/\.[a-z0-9]+$/i, "");
  return /^[0-9a-f-]{16,}$/i.test(stem) || /^img_\d+$/i.test(stem);
}

function isUrlFilenameMatchingGame(imageUrl, gameTitle) {
  if (!imageUrl || !gameTitle) return false;
  if (isOpaqueHashImageUrl(imageUrl)) return false;

  let pathLower = "";
  try {
    pathLower = decodeURIComponent(new URL(imageUrl).pathname).toLowerCase();
  } catch {
    pathLower = String(imageUrl).toLowerCase();
  }

  const gameNorm = normalizeTitleText(gameTitle);
  const gameTokens = gameNorm
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
  if (gameTokens.some((tok) => pathLower.includes(tok))) return true;

  for (const group of KNOWN_FRANCHISE_SLUG_GROUPS) {
    if (group.match.test(gameNorm) && group.slugs.some((slug) => pathLower.includes(slug))) {
      return true;
    }
  }
  return false;
}

function isImageRelevantToGame(imageUrl, gameTitle, articleTitle = "") {
  if (!imageUrl) return false;

  let imgLower = "";
  try {
    imgLower = decodeURIComponent(new URL(imageUrl).pathname).toLowerCase();
  } catch {
    imgLower = String(imageUrl).toLowerCase();
  }

  const hasPrimaryGame = Boolean(gameTitle && gameTitle.trim().length >= 3);
  const contextNorm = normalizeTitleText(`${gameTitle || ""} ${articleTitle || ""}`);
  const strictGameNorm = hasPrimaryGame ? normalizeTitleText(gameTitle) : contextNorm;
  if (
    /(?:^|[/_-])(tv[-_]?series|tv[-_]?show|movie|film|cosplay)(?:[/_.-]|$)/i.test(imgLower) &&
    !/\b(tv\s*series|tv\s*show|television|movie|film|cosplay)\b/i.test(contextNorm)
  ) {
    return false;
  }

  if (
    /(dualsense|gamepad|controller|headset|earbuds|keyboard|gaming[-_]mouse|console[-_]?bundle|unbox)/i.test(
      imgLower
    ) &&
    !/\b(dualsense|controller|gamepad|headset|earbuds|keyboard|mouse|hardware|console|peripheral|ps5 pro|switch 2 console|bundle)\b/i.test(
      contextNorm
    )
  ) {
    return false;
  }

  for (const group of KNOWN_FRANCHISE_SLUG_GROUPS) {
    const hasSlug = group.slugs.some((slug) => {
      const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|[/_-])${escaped}(?:[/_0-9-]|\\.|$)`, "i").test(imgLower);
    });
    if (hasSlug && !group.match.test(strictGameNorm)) {
      return false;
    }
  }

  if (!gameTitle) return true;
  if (isUrlFilenameMatchingGame(imageUrl, gameTitle)) return true;

  return true;
}

async function fetchHtmlWithSlashRetry(rawUrl) {
  if (!rawUrl) return null;
  const html = await fetchTextWithTimeout(rawUrl, { headers: REQUEST_HEADERS }, 9000);
  if (html) return html;
  const altUrl = rawUrl.endsWith("/") ? rawUrl.replace(/\/+$/, "") : `${rawUrl}/`;
  return await fetchTextWithTimeout(altUrl, { headers: REQUEST_HEADERS }, 9000);
}

async function getCrossFeedGameCandidates(gameTitle, feedItems = [], verifiedPool = [], usedImages = new Set()) {
  if (!gameTitle || gameTitle.trim().length < 3) return [];

  const isAvoidableListicle = (title) =>
    /\b(every|ranked|best|worst|vs\.?|versus|benchmar|schedule|coming out|next week|free games|playstation plus)\b/i.test(
      title || ""
    );

  const candidates = [];
  const seen = new Set();

  // 1. Live RSS feed items matching this exact game (descriptive filenames only, never opaque hashes)
  const matchingRss = feedItems.filter(
    (it) =>
      (it.image || it.fetchUrl) &&
      doesTitleMatchGame(it.rawTitle, gameTitle) &&
      !isAvoidableListicle(it.rawTitle)
  );

  for (const item of matchingRss) {
    let img = upgradeImageResolution(item.image || "");
    if (!img || isLowResThumbnail(img)) {
      const html = await fetchHtmlWithSlashRetry(item.fetchUrl || item.url);
      const og = html ? extractMetaImageFromHtml(html, item.fetchUrl || item.url) : "";
      if (og) img = upgradeImageResolution(og);
    }
    if (
      !img ||
      usedImages.has(img) ||
      seen.has(img) ||
      UNATTRACTIVE_SLUG_RE.test(img) ||
      !isUrlFilenameMatchingGame(img, gameTitle)
    ) {
      continue;
    }
    seen.add(img);
    candidates.push({ url: img, contextTitle: item.rawTitle });
  }

  // 2. Unused verified editorial images already retained for the same exact game
  const sameGamePool = verifiedPool.filter(
    (a) =>
      a.image &&
      !/wikimedia\.org|\/steam\/apps\//i.test(a.image) &&
      !usedImages.has(a.image) &&
      !UNATTRACTIVE_SLUG_RE.test(a.image) &&
      normalizeTitleText(a.gameTitle || "") === normalizeTitleText(gameTitle) &&
      isUrlFilenameMatchingGame(a.image, gameTitle)
  );
  for (const item of sameGamePool) {
    const upgraded = upgradeImageResolution(item.image);
    if (!seen.has(upgraded)) {
      seen.add(upgraded);
      candidates.push({ url: upgraded, contextTitle: item.title });
    }
  }

  return candidates;
}

async function resolveStrictRelevantImage(
  candidate,
  gameTitle,
  imageSearchQuery,
  options = {}
) {
  const {
    feedItems = [],
    verifiedPool = [],
    usedImages = new Set(),
    visionModel = null,
    visionCache = {},
  } = options;
  const headlineContext = candidate.rawTitle || "";
  const triedUrls = new Set();

  const tryAccept = async (rawUrl, contextTitle = headlineContext, enforceVision = true) => {
    const img = upgradeImageResolution(rawUrl || "");
    if (!img || triedUrls.has(img)) return "";
    triedUrls.add(img);
    if (!isImageRelevantToGame(img, gameTitle, contextTitle)) return "";
    if (!(await verifyImageUrl(img))) return "";
    if (enforceVision && visionModel) {
      const visionOk = await verifyImageWithVision(
        visionModel,
        img,
        headlineContext || contextTitle,
        gameTitle,
        visionCache
      );
      if (!visionOk) return "";
    }
    return img;
  };

  // 1. Primary RSS / candidate image
  if (candidate.image) {
    const accepted = await tryAccept(candidate.image, headlineContext, true);
    if (accepted) return accepted;
  }

  // 2. Article page meta og:image + crisp inline article photos
  if (candidate.fetchUrl || candidate.url) {
    const html = await fetchHtmlWithSlashRetry(candidate.fetchUrl || candidate.url);
    const pageImages = html
      ? extractArticleImageCandidates(html, candidate.fetchUrl || candidate.url)
      : [];
    for (const pageImg of pageImages) {
      const accepted = await tryAccept(pageImg, headlineContext, true);
      if (accepted) return accepted;
    }
  }

  // 3. Unused game-specific widescreen editorial art from corroborated outlets / feed items
  const crossFeedCandidates = await getCrossFeedGameCandidates(
    gameTitle,
    feedItems,
    verifiedPool,
    usedImages
  );
  for (const cf of crossFeedCandidates) {
    const accepted = await tryAccept(cf.url, cf.contextTitle, true);
    if (accepted) return accepted;
  }

  if (gameTitle && gameTitle.trim().length >= 3) {
    // 4. Official Steam store high-res 1920x1080 screenshots (tried in order against Vision check)
    for (const query of [gameTitle, imageSearchQuery]) {
      if (!query) continue;
      const steamUrls = await findSteamGameImageCandidates(query);
      for (const steamUrl of steamUrls) {
        const accepted = await tryAccept(steamUrl, headlineContext, true);
        if (accepted) return accepted;
      }
    }

    // 5. High-res landscape Wikimedia image (strictly >=700px wide, landscape aspect, matching filename)
    for (const query of [gameTitle, imageSearchQuery]) {
      if (!query) continue;
      const wikiImage = await findWikipediaImage(query);
      if (wikiImage) {
        const accepted = await tryAccept(wikiImage, headlineContext, true);
        if (accepted) return accepted;
      }
    }

    // 6. Least-used clean same-game editorial fallback (strictly Vision-approved clean images only)
    const useCounts = new Map();
    for (const img of usedImages) {
      if (img) useCounts.set(img, Math.max(1, useCounts.get(img) || 0));
    }
    for (const a of verifiedPool) {
      if (a.image) useCounts.set(a.image, (useCounts.get(a.image) || 0) + 1);
    }

    const fallbackUrls = [];
    const seenFallback = new Set();
    for (const a of verifiedPool) {
      const upgraded = upgradeImageResolution(a.image || "");
      if (
        !upgraded ||
        seenFallback.has(upgraded) ||
        /wikimedia\.org/i.test(upgraded) ||
        UNATTRACTIVE_SLUG_RE.test(upgraded) ||
        normalizeTitleText(a.gameTitle || "") !== normalizeTitleText(gameTitle) ||
        !isUrlFilenameMatchingGame(upgraded, gameTitle)
      ) {
        continue;
      }
      seenFallback.add(upgraded);
      fallbackUrls.push(upgraded);
    }
    for (const item of feedItems) {
      const upgraded = upgradeImageResolution(item.image || "");
      if (
        !upgraded ||
        seenFallback.has(upgraded) ||
        /wikimedia\.org/i.test(upgraded) ||
        UNATTRACTIVE_SLUG_RE.test(upgraded) ||
        !isUrlFilenameMatchingGame(upgraded, gameTitle)
      ) {
        continue;
      }
      seenFallback.add(upgraded);
      fallbackUrls.push(upgraded);
    }
    fallbackUrls.sort((a, b) => (useCounts.get(a) || 0) - (useCounts.get(b) || 0));

    for (const candidateUrl of fallbackUrls) {
      const accepted = await tryAccept(candidateUrl, headlineContext, true);
      if (accepted) return accepted;
    }
  }

  return "";
}

async function enrichArticleFromWeb(candidate) {
  try {
    const targetUrl = candidate.fetchUrl || candidate.url;
    const html = await fetchHtmlWithSlashRetry(targetUrl);
    if (!html) return candidate;

    const metaImage = upgradeImageResolution(extractMetaImageFromHtml(html, targetUrl));
    const hasPolygonRssImage =
      candidate.image && /static0\.polygonimages\.com\//i.test(candidate.image);
    if (metaImage && (!candidate.image || isLowResThumbnail(candidate.image) || hasPolygonRssImage)) {
      candidate.image = metaImage;
    }

    const webText = extractArticleParagraphsFromHtml(html);
    if (webText.length > candidate.rawText.length) {
      candidate.rawText = webText;
    }
  } catch {
    // Gracefully keep RSS content if remote fetch fails or times out
  }
  return candidate;
}

function parsePublishedDate(item) {
  const raw = item.isoDate || item.pubDate;
  if (!raw) return "";
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString();
}

function isNoiseItem(title, categories = []) {
  const text = `${title} ${categories.join(" ")}`;
  return NOISE_PATTERNS.some((regex) => regex.test(text));
}

function extractTopicTokens(text, excludeTitle = "") {
  const excludeSet = new Set(
    String(excludeTitle || "")
      .toLowerCase()
      .replace(/[^a-z0-9.\s]/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => (w.length > 5 ? w.slice(0, 5) : w))
  );
  if (excludeSet.has("grand")) excludeSet.add("gta");
  if (excludeSet.has("call")) excludeSet.add("cod");
  if (excludeSet.has("world")) excludeSet.add("wow");

  const normalized = String(text || "")
    .toLowerCase()
    .replace(/\bgen(?:erative)?[-\s]?ai\b/g, "genai")
    .replace(/[^a-z0-9.\s/-]/g, " ");

  const tokens = new Set();
  for (const raw of normalized.split(/[\s/-]+/)) {
    const w = raw.replace(/^\.+|\.+$/g, "");
    if (!w || STOP_WORDS.has(w)) continue;
    if (w.length >= 3 || /^(?:ai|fc|gt|pc|vr|uk|us|\d+(?:\.\d+)?)$/.test(w)) {
      const stem = w.length > 5 ? w.slice(0, 5) : w;
      if (!excludeSet.has(stem)) {
        tokens.add(stem);
      }
    }
  }
  return tokens;
}

async function fetchTrendingSteamGames() {
  try {
    const data = await fetchJsonWithTimeout(
      "https://api.steampowered.com/ISteamChartsService/GetMostPlayedGames/v1/",
      { headers: { "User-Agent": REQUEST_HEADERS["User-Agent"] } },
      5000
    );
    const topAppIds = (data?.response?.ranks || [])
      .slice(0, 8)
      .map((r) => r.appid)
      .filter(Boolean);

    const settled = await Promise.allSettled(
      topAppIds.map((appid) =>
        fetchJsonWithTimeout(
          `https://store.steampowered.com/api/appdetails?appids=${appid}`,
          { headers: { "User-Agent": REQUEST_HEADERS["User-Agent"] } },
          4000
        ).then((d) => d?.[String(appid)]?.data?.name?.toLowerCase() || null)
      )
    );

    return settled
      .filter((r) => r.status === "fulfilled" && r.value)
      .map((r) => r.value);
  } catch {
    return [];
  }
}

async function fetchLemmyCommunityPulse() {
  try {
    const communities = ["gaming", "games"];
    const postsLists = await Promise.allSettled(
      communities.map((comm) =>
        fetchJsonWithTimeout(
          `https://lemmy.world/api/v3/post/list?community_name=${comm}&sort=Hot&limit=12`,
          { headers: { "User-Agent": "GamerYapBot/1.0" } },
          5000
        )
      )
    );

    const hotPosts = [];
    for (const res of postsLists) {
      if (res.status === "fulfilled" && Array.isArray(res.value?.posts)) {
        for (const p of res.value.posts) {
          if ((p?.counts?.comments || 0) >= 2 && p?.post?.name) {
            hotPosts.push({
              id: p.post.id,
              title: p.post.name,
              score: p.counts.score || 0,
              commentsCount: p.counts.comments || 0,
              tokens: extractTopicTokens(p.post.name),
            });
          }
        }
      }
    }

    const topDiscussed = hotPosts
      .sort((a, b) => b.commentsCount - a.commentsCount)
      .slice(0, 8);

    await Promise.allSettled(
      topDiscussed.map(async (post) => {
        const cJson = await fetchJsonWithTimeout(
          `https://lemmy.world/api/v3/comment/list?post_id=${post.id}&sort=Top&limit=5`,
          { headers: { "User-Agent": "GamerYapBot/1.0" } },
          4000
        );
        post.comments = (cJson?.comments || [])
          .map((c) => stripHtml(c?.comment?.content || ""))
          .filter((t) => t.length >= 25 && t.length <= 500)
          .slice(0, 4);
      })
    );

    return topDiscussed;
  } catch {
    return [];
  }
}

function attachCommunityDiscussions(candidate, communityThreads) {
  if (!communityThreads || communityThreads.length === 0) return "";
  const candTokens = extractTopicTokens(candidate.rawTitle);
  for (const thread of communityThreads) {
    let shared = 0;
    for (const tok of candTokens) {
      if (thread.tokens.has(tok)) shared++;
    }
    if (shared >= 2 && thread.comments?.length > 0) {
      return [
        `Live Community Thread: "${thread.title}" (${thread.commentsCount} comments, score ${thread.score})`,
        ...thread.comments.map((c, idx) => `- Community reply ${idx + 1}: ${c}`),
      ].join("\n");
    }
  }
  return "";
}

function scoreCandidatesImportance(
  candidates,
  trendingGames = [],
  communityThreads = [],
  nowMs = Date.now()
) {
  const tokenLists = candidates.map((c) => ({
    source: c.source,
    tokens: extractTopicTokens(c.rawTitle),
  }));

  return candidates.map((candidate, idx) => {
    let score = 0;
    const combinedText = `${candidate.rawTitle} ${candidate.rawText.slice(0, 700)}`;

    // 1. Massive AAA / large-fanbase franchise boost (heavily favors AAA & beloved favorites over small indie)
    let aaaHits = 0;
    for (const pattern of AAA_FRANCHISE_PATTERNS) {
      if (pattern.test(combinedText)) aaaHits++;
    }
    score += Math.min(2, aaaHits) * 45;

    // 2. Cross-outlet corroboration
    const myTokens = tokenLists[idx].tokens;
    const corroboratingSources = new Set();
    for (let j = 0; j < tokenLists.length; j++) {
      if (j === idx || tokenLists[j].source === candidate.source) continue;
      let shared = 0;
      for (const t of myTokens) {
        if (tokenLists[j].tokens.has(t)) shared++;
      }
      if (shared >= 2) {
        corroboratingSources.add(tokenLists[j].source);
      }
    }
    score += corroboratingSources.size * 24;

    // 3. Upcoming games & rumors boost
    for (const sig of RUMOR_AND_UPCOMING_SIGNALS) {
      if (sig.pattern.test(combinedText)) {
        score += sig.weight;
      }
    }

    // 4. Controversy & fan backlash boost
    let controversyHits = 0;
    for (const sig of CONTROVERSY_SIGNALS) {
      if (sig.test(combinedText)) controversyHits++;
    }
    score += controversyHits * 18;

    // 5. Steam live most-played trending game boost
    const lowerCombined = combinedText.toLowerCase();
    if (trendingGames.some((g) => g.length >= 4 && lowerCombined.includes(g))) {
      score += 20;
    }

    // 6. Active community discussion boost
    const communityNotes = attachCommunityDiscussions(candidate, communityThreads);
    if (communityNotes) {
      score += 22;
    }

    // 7. Prefer <=24h stories for Trending while keeping strong 24h-72h AAA stories eligible for All
    const ageHours = getArticleAgeMs(candidate.publishedAt, nowMs) / (1000 * 60 * 60);
    if (ageHours <= 24) {
      score += Math.max(12, 34 - ageHours * 0.9);
    } else {
      score += Math.max(0, 10 - (ageHours - 24) * 0.2);
    }

    return {
      ...candidate,
      communityNotes,
      preScore: score,
    };
  });
}

function isSimilarTopic(tokensA, tokensB) {
  if (tokensA.size === 0 || tokensB.size === 0) return false;
  let shared = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) shared++;
  }
  if (shared >= 3) return true;
  const minSize = Math.min(tokensA.size, tokensB.size);
  return shared >= 2 && shared / minSize >= 0.4;
}

function getCandidateTopicTokens(candidate) {
  let urlSlug = "";
  try {
    urlSlug = new URL(candidate.url).pathname;
  } catch {
    urlSlug = "";
  }
  return extractTopicTokens(`${candidate.rawTitle} ${urlSlug}`);
}

function selectBalancedTopCandidates(scoredCandidates, existingArticles, limit) {
  const sorted = [...scoredCandidates].sort((a, b) => b.preScore - a.preScore);
  const acceptedTopics = existingArticles.map((a) => {
    let urlSlug = "";
    try {
      urlSlug = new URL(a.url).pathname;
    } catch {
      urlSlug = "";
    }
    return extractTopicTokens(`${a.title} ${urlSlug}`, a.gameTitle || "");
  });

  const selected = [];
  const sourceCounts = new Map();

  for (const item of sorted) {
    if (selected.length >= limit) break;
    const itemTokens = getCandidateTopicTokens(item);
    if (acceptedTopics.some((t) => isSimilarTopic(itemTokens, t))) {
      continue;
    }
    const count = sourceCounts.get(item.source) || 0;
    if (count < 3) {
      selected.push(item);
      acceptedTopics.push(itemTokens);
      sourceCounts.set(item.source, count + 1);
    }
  }

  for (const item of sorted) {
    if (selected.length >= limit) break;
    if (selected.includes(item)) continue;
    const itemTokens = getCandidateTopicTokens(item);
    if (acceptedTopics.some((t) => isSimilarTopic(itemTokens, t))) {
      continue;
    }
    selected.push(item);
    acceptedTopics.push(itemTokens);
  }

  return selected;
}

function computePriorityScore(article, nowMs = Date.now()) {
  const scaleBase =
    article.gameScale === "AAA" ? 48 : article.gameScale === "AA" ? 20 : 0;
  const fanbaseWeight = (article.fanbaseScore ?? 5) * 4.5;
  const importance = article.importance ?? 6;
  const importanceWeight = importance * 7.5;
  const controversyBoost = article.isControversy ? 20 : 0;
  const sentiment = article.socialPulse?.sentiment;
  const sentimentHeatBoost =
    sentiment === "Backlash" || sentiment === "Heated"
      ? 8
      : sentiment === "Divided" || sentiment === "Hyped"
        ? 4
        : 0;
  const rumorBoost = article.isRumor ? 10 : 0;
  const socialBoost =
    (article.socialPulse?.viewpoints?.length ?? 0) > 0 ? 6 : 0;

  let signalScore =
    scaleBase +
    fanbaseWeight +
    importanceWeight +
    controversyBoost +
    sentimentHeatBoost +
    rumorBoost +
    socialBoost;

  if (importance <= 5 && !article.isControversy && !article.isUpcoming) {
    signalScore *= 0.78;
  }

  const ageHours = getArticleAgeMs(article.publishedAt, nowMs) / (1000 * 60 * 60);
  return signalScore / Math.pow(ageHours + 2.5, 1.05);
}

function readJsonArticlesFile(filePath, label) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf-8").trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn(`Warning: Could not parse existing ${label}, starting fresh:`, err.message);
    return [];
  }
}

function writeJsonArticlesFile(filePath, articles, maxItems) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const capped = articles.slice(0, maxItems);
  fs.writeFileSync(filePath, `${JSON.stringify(capped, null, 2)}\n`, "utf-8");
}

function buildArchiveList(frontArticles, candidateArchiveItems, nowMs) {
  const frontIds = new Set(frontArticles.map((a) => a.id));
  const frontUrls = new Set(
    frontArticles.map((a) => normalizeUrl(a.url)).filter(Boolean)
  );
  const seenIds = new Set();
  const seenArchiveUrls = new Set();
  const valid = [];

  for (const item of candidateArchiveItems) {
    if (!item?.id || !item?.url) continue;
    const normUrl = normalizeUrl(item.url);
    if (
      frontIds.has(item.id) ||
      frontUrls.has(normUrl) ||
      seenIds.has(item.id) ||
      (normUrl && seenArchiveUrls.has(normUrl))
    ) {
      continue;
    }
    if (
      !isWithinHours(item.publishedAt, MAX_ARCHIVE_AGE_MS, nowMs) ||
      isNoiseItem(item.title) ||
      !isUsableImageCandidate(item.image)
    ) {
      continue;
    }
    seenIds.add(item.id);
    if (normUrl) seenArchiveUrls.add(normUrl);
    valid.push({ ...item, isTrending: false });
  }

  return valid
    .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime())
    .slice(0, MAX_ARCHIVE_ARTICLES);
}

function classifyArticleCategory(rawCategory, title = "", url = "") {
  const safeTitle = String(title || "");
  const safeUrl = String(url || "");

  // 1. Check explicit title keywords for Walkthrough / Guides first
  if (
    /\b(?:walkthrough|guide:|locations?\s+and\s+guide|how\s+to\s+(?:complete|unlock|solve|find|get|enter)|mission\s+list|easter\s+egg|mystery\s+ending|secret\s+.*\bmission\b|money\s+glitch|duplication\s+exploit|weather\s+fix|secret\s+controls|big\s+rewards)\b/i.test(
      safeTitle
    )
  ) {
    return "Walkthrough";
  }

  // 2. Check genuine Game Reviews & critical verdicts
  if (
    (/\b(?:review\b|hands-on|metacritic|verdict|live\s+up\s+to\b|should\s+play\s+right\s+now|nightclub\s+scene)\b/i.test(
      safeTitle
    ) ||
      rawCategory === "Reviews") &&
    !/\b(?:walkthrough|guide)\b/i.test(safeTitle) &&
    !/\/(?:guide|guides)\//i.test(safeUrl)
  ) {
    return "Reviews";
  }

  // 3. Check Social Opinions (player/fan reactions, Reddit/X buzz, surveys, community backlash/debates)
  if (
    rawCategory === "Social Opinions" ||
    /\b(?:reddit\s+sparks|community\s+debate|fans?\s+(?:furious|angry|want\s+to\s+fix)|players?\s+(?:react|slam|divided|debate|upset)|slapped\s+with\s+backlash|moderation\s+backlash|might\s+'reject'|survey\s+reveals|dumpster\s+fire|vibe-coding|is\s+a\s+tragedy\s+because|immersive\s+roleplay)\b/i.test(
      safeTitle
    )
  ) {
    return "Social Opinions";
  }

  // 4. Catch remaining URL-based guide pages when not an explicit rumor/debate headline
  if (
    (/\/(?:guide|guides)\//i.test(safeUrl) ||
      /\bwalkthrough\b|how-to-enter-cheats|how-to-gta-6-money-glitch/i.test(safeUrl)) &&
    !/\b(?:rumou?r|debate|reddit|backlash|furious)\b/i.test(safeTitle)
  ) {
    return "Walkthrough";
  }

  return VALID_CATEGORIES.includes(rawCategory) ? rawCategory : "Industry";
}

async function rewriteWithGemini(model, article) {
  const prompt = [
    "You are the lead editor of Gamer Yap, covering AAA blockbusters, beloved fan-favorite franchises, upcoming game announcements & rumors, player social media reactions, walkthrough guides, reviews, and industry controversies.",
    "Rewrite the source story below into strict JSON matching the schema. Base ALL facts strictly on the provided source material and community notes—never fabricate fake quotes or rumors.",
    "- title: Punchy, high-curiosity editorial headline (max 110 chars). Frame active controversies, upcoming reveals, or credible rumors clearly.",
    "- summary: Crisp 2-3 sentence overview capturing what happened and why gamers care.",
    "- content: Array of 4 to 5 well-structured, informative paragraphs in original prose covering all concrete facts, dates, platforms, studio responses, and broader context.",
    "- highlights: Array of 3 to 4 crisp bullet takeaways.",
    "- socialPulse: Detailed breakdown of people's opinions and social-media buzz around this game/topic:",
    "  * sentiment: Pick one of Backlash, Divided, Hyped, Heated, Mixed.",
    "  * viralPlatforms: 1 to 4 platforms where discussion is happening (e.g. 'X / Twitter', 'Reddit', 'Steam', 'YouTube', 'Discord', 'Lemmy').",
    "  * summary: Detailed 3-4 sentence elaboration explaining what players are praising, criticizing, or debating on social media right now.",
    "  * viewpoints: 2 distinct perspectives from the community, each with a 'stance' title and a detailed 2-sentence 'detail'.",
    "- category: Pick the exact topic from PC, Console, Industry, Reviews, Walkthrough, Social Opinions:",
    "  * Walkthrough: Mission walkthroughs, how-to guides, collectible/car locations, Easter egg solutions, puzzle/secret unlocks, glitches, or gameplay fixes. NEVER put walkthroughs or guides under Reviews, PC, or Console.",
    "  * Reviews: Game reviews, critical hands-on impressions, review scores/Metacritic coverage, and 'worth playing' evaluations.",
    "  * Social Opinions: Stories driven by what players/fans are saying on Reddit, X/Twitter, Steam, polls/surveys, backlash, fan wishlists, or community debates.",
    "  * PC: PC hardware, GPU drivers, PC ports, Steam/modding updates, or PC-centric announcements.",
    "  * Console: PlayStation, Xbox, Nintendo console news, hardware, exclusives, or platform updates.",
    "  * Industry: Studio/publisher announcements, layoffs, unions, business metrics, legal/AI policies.",
    "- gameTitle: Exact name of the primary video game featured in the headline (e.g. 'Grand Theft Auto 6', 'Hollow Knight: Silksong', 'The Witcher 3'), or empty string if it is hardware, GPU drivers, studio policy, multi-game release roundups (e.g. '25+ PS5 games launching next week'), or industry-wide news (do NOT attach an incidental or name-dropped game).",
    "- imageSearchQuery: Concrete query for finding an accurate game/hardware/studio photo (e.g. 'Grand Theft Auto VI', 'PlayStation 5', 'Hollow Knight Silksong').",
    "- gameScale: Classify the scale of the primary game/studio/platform: 'AAA' (blockbuster studios/publishers/consoles like Rockstar, Sony/PlayStation, Nintendo, Xbox, CDPR, Blizzard, Capcom, Activision, Ubisoft, Square Enix, EA, Nvidia, Valve/Steam), 'AA' (well-known mid-size studios like Team Cherry, Fatshark, CI Games, Auroch Digital), or 'Indie' (small niche indie titles).",
    "- fanbaseScore: Integer 1-10 rating the size and passion of the game/franchise fanbase (9-10 for GTA, Witcher, Zelda, Pokémon, CoD, Elden Ring, Silksong, Resident Evil, Monster Hunter, WoW, FF14, PlayStation/Nintendo/Xbox; 6-8 for popular AA games; 1-5 for small/niche titles).",
    "- isUpcoming: true ONLY if the story covers an unreleased upcoming game, unlaunched DLC/expansion, announcement reveal, release-date update, delay, or upcoming game rumor. Set false for already-released game patches, driver fixes, sales charts, or hardware guides.",
    "- isRumor: true if the story is a rumor, leak, insider report, datamine, or unconfirmed industry report; false for official news.",
    "- releaseWindow: Future release date or window ONLY when isUpcoming is true (never invent past dates), or empty string when false.",
    "- isControversy: true ONLY if there is real ongoing controversy, backlash, ban wave, AI/union dispute, legal takedown, or heated debate in the source text; false otherwise.",
    "- controversyAngle: Short 2-3 word label when isControversy is true (e.g. 'AI Mandate Backlash', 'Union Dispute', 'Tariff Price Hikes'), or empty string when false.",
    "- importance: Integer 1-10 (9-10 for blockbuster AAA launches/controversies/major reveals; 6-8 for notable updates/rumors; 4-5 for routine news).",
    "",
    `Source Publisher: ${article.source}`,
    `Original Title: ${article.rawTitle}`,
    article.communityNotes ? `\n${article.communityNotes}\n` : "",
    `Full Source Text:\n${article.rawText}`,
  ]
    .filter(Boolean)
    .join("\n");

  const result = await scheduleGeminiCall(() => model.generateContent(prompt));
  const rawText = result.response.text().trim();
  const cleanJson = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  const parsed = JSON.parse(cleanJson);

  if (
    !parsed.title ||
    !parsed.summary ||
    !Array.isArray(parsed.content) ||
    parsed.content.length === 0
  ) {
    throw new Error("Gemini returned incomplete JSON payload");
  }

  const category = classifyArticleCategory(parsed.category, parsed.title, article.url);

  const gameScale = VALID_SCALES.includes(parsed.gameScale)
    ? parsed.gameScale
    : "AA";

  const fanbaseScore = Number.isFinite(Number(parsed.fanbaseScore))
    ? Math.min(10, Math.max(1, Math.round(Number(parsed.fanbaseScore))))
    : 5;

  const importance = Number.isFinite(Number(parsed.importance))
    ? Math.min(10, Math.max(1, Math.round(Number(parsed.importance))))
    : 6;

  const rawPulse = parsed.socialPulse || {};
  const sentiment = VALID_SENTIMENTS.includes(rawPulse.sentiment)
    ? rawPulse.sentiment
    : "Mixed";

  const socialPulse = {
    sentiment,
    viralPlatforms: Array.isArray(rawPulse.viralPlatforms)
      ? rawPulse.viralPlatforms.map((p) => String(p).trim()).filter(Boolean).slice(0, 4)
      : ["Social Media"],
    summary: String(rawPulse.summary || parsed.summary).trim(),
    viewpoints: Array.isArray(rawPulse.viewpoints)
      ? rawPulse.viewpoints
        .filter((v) => v?.stance && v?.detail)
        .map((v) => ({
          stance: String(v.stance).trim(),
          detail: String(v.detail).trim(),
        }))
        .slice(0, 3)
      : [],
  };

  return {
    title: String(parsed.title).trim(),
    summary: String(parsed.summary).trim(),
    content: parsed.content.map((p) => String(p).trim()).filter(Boolean),
    highlights: Array.isArray(parsed.highlights)
      ? parsed.highlights.map((h) => String(h).trim()).filter(Boolean).slice(0, 4)
      : [],
    socialPulse,
    category,
    gameTitle: String(parsed.gameTitle || "").trim(),
    imageSearchQuery: String(parsed.imageSearchQuery || parsed.gameTitle || "").trim(),
    gameScale,
    fanbaseScore,
    isUpcoming: Boolean(parsed.isUpcoming || parsed.isRumor),
    isRumor: Boolean(parsed.isRumor),
    releaseWindow:
      parsed.isUpcoming || parsed.isRumor
        ? String(parsed.releaseWindow || (parsed.isRumor ? "Rumor / TBA" : "Coming Soon")).trim()
        : "",
    isControversy: Boolean(parsed.isControversy),
    controversyAngle: parsed.isControversy
      ? String(parsed.controversyAngle || "Hot Controversy").trim()
      : "",
    importance,
  };
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runner() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runner());
  await Promise.all(workers);
  return results;
}

async function isExistingArticleImageValid(article) {
  if (!article.image) return false;
  if (article.source !== "PC Gamer" && /cdn\.mos\.cms\.futurecdn\.net\//i.test(article.image)) {
    return false;
  }
  if (
    /\b\d+\+\s+(?:ps5|xbox|switch|pc)\b|\bgames\s+launching\s+next\s+week\b|\brelease\s+schedule\b/i.test(
      article.title || ""
    ) &&
    article.gameTitle
  ) {
    return false;
  }
  if (!isImageRelevantToGame(article.image, article.gameTitle, article.title)) return false;
  if (!(await verifyImageUrl(article.image))) return false;

  const expected = article.gameTitle || article.title;
  const steamMatch = article.image.match(/\/steam\/apps\/(\d+)\//i);
  if (steamMatch) {
    if (!article.gameTitle || article.gameTitle.trim().length < 3) {
      return false;
    }
    const details = await fetchJsonWithTimeout(
      `https://store.steampowered.com/api/appdetails?appids=${steamMatch[1]}`,
      { headers: { "User-Agent": REQUEST_HEADERS["User-Agent"] } },
      5000
    );
    const appName = details?.[steamMatch[1]]?.data?.name;
    if (!appName || !doesTitleMatchGame(appName, article.gameTitle)) {
      return false;
    }
  }

  if (/wikimedia\.org/i.test(article.image)) {
    const filePart = decodeURIComponent(article.image.split("/").pop() || "").split("?")[0];
    const cleanFile = filePart.replace(/[_.-]/g, " ");
    if (/\bposter\b/i.test(cleanFile) && !doesTitleMatchGame(cleanFile, expected)) {
      return false;
    }
    const expectedTokens = extractTopicTokens(expected);
    const fileTokens = extractTopicTokens(cleanFile);
    let overlap = 0;
    for (const tok of expectedTokens) {
      if (fileTokens.has(tok)) overlap++;
    }
    if (article.gameTitle && expectedTokens.size > 0 && overlap === 0) {
      return false;
    }
  }

  return true;
}

async function validateAndRepairArticles(
  articles,
  allFeedItems,
  extraPool = [],
  usedImages = new Set(),
  visionOptions = {}
) {
  const { visionModel = null, visionCache = {}, visionAuditBudget = 3 } = visionOptions;
  let auditRemaining = VISION_AUDIT_MODE ? Number.POSITIVE_INFINITY : visionAuditBudget;

  const normalized = await mapWithConcurrency(articles, 6, async (article) => {
    const upgraded = upgradeImageResolution(article.image);
    const nextCategory = classifyArticleCategory(article.category, article.title, article.url);
    const withCategory =
      nextCategory !== article.category ? { ...article, category: nextCategory } : article;
    const candidateArticle =
      upgraded && upgraded !== article.image && (await verifyImageUrl(upgraded))
        ? { ...withCategory, image: upgraded }
        : withCategory;
    return {
      article: candidateArticle,
      valid: await isExistingArticleImageValid(candidateArticle),
    };
  });

  // Check cached or remaining budget Vision verdicts sequentially so 15 RPM quota is respected
  for (const entry of normalized) {
    if (!entry.valid || !visionModel) continue;
    const key = getVisionCacheKey(entry.article.image, entry.article.gameTitle, entry.article.title);
    if (Object.prototype.hasOwnProperty.call(visionCache, key)) {
      if (!visionCache[key]?.ok) {
        entry.valid = false;
      }
      continue;
    }
    if (auditRemaining > 0) {
      auditRemaining--;
      const visionOk = await verifyImageWithVision(
        visionModel,
        entry.article.image,
        entry.article.title,
        entry.article.gameTitle,
        visionCache
      );
      if (!visionOk) {
        entry.valid = false;
      }
    }
  }

  const validList = [];
  const seenCounts = new Map();
  const needsRepair = [];
  for (const { article, valid } of normalized) {
    const count = seenCounts.get(article.image) || 0;
    if (valid && count < 2) {
      seenCounts.set(article.image, count + 1);
      usedImages.add(article.image);
      validList.push(article);
    } else {
      needsRepair.push(article);
    }
  }

  for (const article of needsRepair) {
    const isMultiGameRoundup = /\b\d+\+\s+(?:ps5|xbox|switch|pc)\b|\bgames\s+launching\s+next\s+week\b|\brelease\s+schedule\b/i.test(
      article.title || ""
    );
    const repairedGameTitle = isMultiGameRoundup ? "" : article.gameTitle;
    const repaired = await resolveStrictRelevantImage(
      { rawTitle: article.title, url: article.url, fetchUrl: `${article.url}/`, image: "" },
      repairedGameTitle,
      repairedGameTitle || article.title,
      {
        feedItems: allFeedItems,
        verifiedPool: [...validList, ...extraPool],
        usedImages,
        visionModel,
        visionCache,
      }
    );
    if (repaired) {
      seenCounts.set(repaired, (seenCounts.get(repaired) || 0) + 1);
      usedImages.add(repaired);
      console.log(`[REPAIR] Replaced inaccurate/blocked/low-res image for "${article.title}".`);
      validList.push({ ...article, gameTitle: repairedGameTitle, image: repaired });
    } else {
      console.log(`[PURGE] Dropped inaccurate-image article "${article.title}".`);
    }
  }

  return validList;
}

async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === "your_gemini_api_key_here") {
    console.error("Error: Set a valid GEMINI_API_KEY environment variable before running.");
    process.exit(1);
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  const visionModel = genAI.getGenerativeModel({
    model: MODEL_NAME,
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json",
      responseSchema: {
        type: SchemaType.OBJECT,
        properties: {
          relevant: { type: SchemaType.BOOLEAN },
          attractive: { type: SchemaType.BOOLEAN },
          score: { type: SchemaType.INTEGER },
          reason: { type: SchemaType.STRING },
        },
        required: ["relevant", "attractive", "score", "reason"],
      },
    },
  });
  const visionCache = readVisionCache();

  const nowMs = Date.now();
  const existingArticles = readJsonArticlesFile(DATA_FILE, "data/news.json");
  const existingArchive = readJsonArticlesFile(ARCHIVE_FILE, "data/archive.json");

  const within72h = existingArticles.filter(
    (a) => isWithinHours(a.publishedAt, MAX_ALL_AGE_MS, nowMs) && !isNoiseItem(a.title)
  );
  const agedOutToArchive = existingArticles.filter(
    (a) =>
      !isWithinHours(a.publishedAt, MAX_ALL_AGE_MS, nowMs) &&
      isWithinHours(a.publishedAt, MAX_ARCHIVE_AGE_MS, nowMs) &&
      !isNoiseItem(a.title) &&
      isUsableImageCandidate(a.image)
  );
  const candidateArchivePool = existingArchive.filter(
    (a) =>
      isWithinHours(a.publishedAt, MAX_ARCHIVE_AGE_MS, nowMs) &&
      !isNoiseItem(a.title) &&
      isUsableImageCandidate(a.image)
  );

  // Fetch feeds, Steam trends, and community pulse first so repair & new matching share the live editorial pool
  const [feedResults, trendingGames, communityThreads] = await Promise.all([
    Promise.allSettled(
      FEEDS.map(async (feedConfig) => {
        const feed = await parser.parseURL(feedConfig.url);
        return { source: feedConfig.source, items: feed.items || [] };
      })
    ),
    fetchTrendingSteamGames(),
    fetchLemmyCommunityPulse(),
  ]);

  const allFeedItems = [];
  for (let i = 0; i < feedResults.length; i++) {
    const res = feedResults[i];
    const sourceName = FEEDS[i].source;
    if (res.status === "rejected") {
      console.warn(`Failed to fetch ${sourceName} RSS:`, res.reason?.message || res.reason);
      continue;
    }
    for (const item of res.value.items) {
      const rawLink = String(item.link || item.guid || "").trim();
      const normalizedLink = normalizeUrl(rawLink);
      const rawTitle = stripHtml(item.title);
      const publishedAt = parsePublishedDate(item);
      const categories = Array.isArray(item.categories)
        ? item.categories.map((c) => (typeof c === "string" ? c : c?._ || "")).filter(Boolean)
        : [];
      if (!normalizedLink || !rawTitle || !publishedAt) continue;

      allFeedItems.push({
        source: sourceName,
        rawTitle,
        rawText: extractRssBodyText(item) || rawTitle,
        url: normalizedLink,
        fetchUrl: rawLink,
        image: extractRssImage(item),
        publishedAt,
        categories,
      });
    }
  }

  const usedExistingImages = new Set();
  const verifiedExisting = await validateAndRepairArticles(
    within72h,
    allFeedItems,
    [],
    usedExistingImages,
    { visionModel, visionCache, visionAuditBudget: 3 }
  );

  const combinedArchiveCandidates = [...agedOutToArchive, ...candidateArchivePool];
  const verifiedArchivePool = await validateAndRepairArticles(
    combinedArchiveCandidates,
    allFeedItems,
    verifiedExisting,
    usedExistingImages,
    { visionModel, visionCache, visionAuditBudget: 2 }
  );

  const prevArchiveById = new Map(existingArchive.map((a) => [a.id, a]));
  const archiveImageChanges = verifiedArchivePool.filter((a) => {
    const prev = prevArchiveById.get(a.id);
    return prev && (prev.image !== a.image || prev.category !== a.category);
  }).length;
  const archiveExpiredCount = existingArchive.length - candidateArchivePool.length;
  const archivePurgedCount = combinedArchiveCandidates.length - verifiedArchivePool.length;
  const archiveChanged =
    agedOutToArchive.length > 0 ||
    archiveExpiredCount > 0 ||
    archivePurgedCount > 0 ||
    archiveImageChanges > 0;

  const retainedExisting = verifiedExisting.map((a) => ({
    ...a,
    // Trending flag strictly reflects <=24h window
    isTrending: isWithinHours(a.publishedAt, MAX_TRENDING_AGE_MS, nowMs),
  }));

  const repairedImageCount = retainedExisting.filter((a) => {
    const prev = existingArticles.find((e) => e.id === a.id);
    return Boolean(prev && (prev.image !== a.image || prev.category !== a.category));
  }).length;

  const purgedCount = existingArticles.length - retainedExisting.length;
  if (purgedCount > 0) {
    console.log(
      `Rotated ${agedOutToArchive.length} >72h article(s) to 10d archive; removed ${Math.max(
        0,
        purgedCount - agedOutToArchive.length
      )} invalid/expired entry(ies) from data/news.json.`
    );
  }

  const seenUrls = new Set(
    [...retainedExisting, ...verifiedArchivePool]
      .map((article) => normalizeUrl(article.url))
      .filter(Boolean)
  );

  const neededForBaseline = Math.max(0, MIN_TARGET_ARTICLES - retainedExisting.length);
  const targetNewArticles =
    retainedExisting.length < MIN_TARGET_ARTICLES
      ? Math.min(BOOTSTRAP_NEW_PER_RUN, Math.max(STEADY_NEW_PER_RUN, neededForBaseline))
      : Math.min(
        MAX_STEADY_NEW_PER_RUN,
        Math.max(STEADY_NEW_PER_RUN, purgedCount)
      );
  const candidatePoolLimit = Math.max(CANDIDATE_POOL_SIZE, targetNewArticles * 2);

  const trendingCount = retainedExisting.filter((a) => a.isTrending).length;
  console.log(
    `Loaded ${retainedExisting.length} front (<=72h, ${trendingCount} Trending) + ${verifiedArchivePool.length} archived (<=10d). Mode: ${retainedExisting.length < MIN_TARGET_ARTICLES ? "BOOTSTRAP" : "STEADY"
    } | Target new stories: ${targetNewArticles}.`
  );

  const unseenCandidates = [];
  for (const entry of allFeedItems) {
    if (
      !isWithinHours(entry.publishedAt, MAX_ALL_AGE_MS, nowMs) ||
      seenUrls.has(entry.url) ||
      isNoiseItem(entry.rawTitle, entry.categories)
    ) {
      continue;
    }
    seenUrls.add(entry.url);
    unseenCandidates.push({
      source: entry.source,
      rawTitle: entry.rawTitle,
      rawText: entry.rawText,
      url: entry.url,
      fetchUrl: entry.fetchUrl,
      image: entry.image,
      publishedAt: entry.publishedAt,
    });
  }

  const trendingChanged = retainedExisting.some((a) => {
    const prev = existingArticles.find((e) => e.id === a.id);
    return Boolean(prev && prev.isTrending !== a.isTrending);
  });

  if (unseenCandidates.length === 0) {
    if (purgedCount > 0 || repairedImageCount > 0 || trendingChanged || archiveChanged) {
      const sortedRetained = [...retainedExisting].sort(
        (a, b) => computePriorityScore(b, nowMs) - computePriorityScore(a, nowMs)
      );
      const nextFront = sortedRetained.slice(0, MAX_STORED_ARTICLES);
      const overflowFromFront = sortedRetained.slice(MAX_STORED_ARTICLES);
      writeJsonArticlesFile(DATA_FILE, nextFront, MAX_STORED_ARTICLES);
      const nextArchive = buildArchiveList(
        nextFront,
        [...overflowFromFront, ...verifiedArchivePool],
        nowMs
      );
      writeJsonArticlesFile(ARCHIVE_FILE, nextArchive, MAX_ARCHIVE_ARTICLES);
      writeVisionCache(
        visionCache,
        new Set([...nextFront.map((a) => a.image), ...nextArchive.map((a) => a.image)])
      );
    } else if (Object.keys(visionCache).length > 0) {
      writeVisionCache(
        visionCache,
        new Set([...retainedExisting.map((a) => a.image), ...verifiedArchivePool.map((a) => a.image)])
      );
    }
    console.log("No new <=72h gaming news found across feeds.");
    process.exit(0);
  }

  const scored = scoreCandidatesImportance(
    unseenCandidates,
    trendingGames,
    communityThreads,
    nowMs
  );
  const candidatePool = selectBalancedTopCandidates(
    scored,
    retainedExisting,
    candidatePoolLimit
  );

  console.log(
    `Selected pool of ${candidatePool.length} AAA/trending/upcoming candidates out of ${unseenCandidates.length} unseen <=72h items. Enriching text & verifying images...`
  );

  await mapWithConcurrency(candidatePool, 5, enrichArticleFromWeb);

  console.log(`Rewriting up to ${targetNewArticles} verified-image article(s) with ${MODEL_NAME}...`);

  const model = genAI.getGenerativeModel({
    model: MODEL_NAME,
    generationConfig: {
      temperature: 0.7,
      responseMimeType: "application/json",
      responseSchema: {
        type: SchemaType.OBJECT,
        properties: {
          title: { type: SchemaType.STRING },
          summary: { type: SchemaType.STRING },
          content: {
            type: SchemaType.ARRAY,
            items: { type: SchemaType.STRING },
          },
          highlights: {
            type: SchemaType.ARRAY,
            items: { type: SchemaType.STRING },
          },
          socialPulse: {
            type: SchemaType.OBJECT,
            properties: {
              sentiment: {
                type: SchemaType.STRING,
                enum: VALID_SENTIMENTS,
              },
              viralPlatforms: {
                type: SchemaType.ARRAY,
                items: { type: SchemaType.STRING },
              },
              summary: { type: SchemaType.STRING },
              viewpoints: {
                type: SchemaType.ARRAY,
                items: {
                  type: SchemaType.OBJECT,
                  properties: {
                    stance: { type: SchemaType.STRING },
                    detail: { type: SchemaType.STRING },
                  },
                  required: ["stance", "detail"],
                },
              },
            },
            required: ["sentiment", "viralPlatforms", "summary", "viewpoints"],
          },
          category: {
            type: SchemaType.STRING,
            enum: VALID_CATEGORIES,
          },
          gameTitle: { type: SchemaType.STRING },
          imageSearchQuery: { type: SchemaType.STRING },
          gameScale: {
            type: SchemaType.STRING,
            enum: VALID_SCALES,
          },
          fanbaseScore: { type: SchemaType.INTEGER },
          isUpcoming: { type: SchemaType.BOOLEAN },
          isRumor: { type: SchemaType.BOOLEAN },
          releaseWindow: { type: SchemaType.STRING },
          isControversy: { type: SchemaType.BOOLEAN },
          controversyAngle: { type: SchemaType.STRING },
          importance: { type: SchemaType.INTEGER },
        },
        required: [
          "title",
          "summary",
          "content",
          "highlights",
          "socialPulse",
          "category",
          "gameTitle",
          "imageSearchQuery",
          "gameScale",
          "fanbaseScore",
          "isUpcoming",
          "isRumor",
          "releaseWindow",
          "isControversy",
          "controversyAngle",
          "importance",
        ],
      },
    },
  });

  const rewrittenArticles = [];
  let rewriteErrors = 0;
  const acceptedPostTopics = retainedExisting.map((a) =>
    extractTopicTokens(a.title, a.gameTitle || "")
  );
  for (let i = 0; i < candidatePool.length && rewrittenArticles.length < targetNewArticles; i++) {
    const candidate = candidatePool[i];
    try {
      const rewritten = await rewriteWithGemini(model, candidate);
      if (isNoiseItem(rewritten.title)) {
        console.log(
          `[SKIP] Filtered deal/guide after rewrite: "${rewritten.title}" (${candidate.source}).`
        );
        continue;
      }

      if (
        /\b\d+\+\s+(?:ps5|xbox|switch|pc)\b|\bgames\s+launching\s+next\s+week\b|\brelease\s+schedule\b/i.test(
          rewritten.title || ""
        )
      ) {
        rewritten.gameTitle = "";
      }

      const postTokens = extractTopicTokens(rewritten.title, rewritten.gameTitle || "");
      if (acceptedPostTopics.some((t) => isSimilarTopic(postTokens, t))) {
        console.log(
          `[SKIP] Duplicate event detected after rewrite for "${rewritten.title}" (${candidate.source}); skipping.`
        );
        continue;
      }

      const bestImage = await resolveStrictRelevantImage(
        candidate,
        rewritten.gameTitle,
        rewritten.imageSearchQuery,
        {
          feedItems: allFeedItems,
          verifiedPool: [...rewrittenArticles, ...retainedExisting],
          usedImages: usedExistingImages,
          visionModel,
          visionCache,
        }
      );

      if (!bestImage) {
        console.warn(
          `[SKIP] No verified relevant/attractive picture found for "${rewritten.title}" (${candidate.source}); skipping.`
        );
        continue;
      }

      usedExistingImages.add(bestImage);

      acceptedPostTopics.push(postTokens);
      const isTrending = isWithinHours(candidate.publishedAt, MAX_TRENDING_AGE_MS, nowMs);

      rewrittenArticles.push({
        id: createId(candidate.url),
        title: rewritten.title,
        summary: rewritten.summary,
        content: rewritten.content,
        highlights: rewritten.highlights,
        socialPulse: rewritten.socialPulse,
        category: rewritten.category,
        gameTitle: rewritten.gameTitle,
        gameScale: rewritten.gameScale,
        fanbaseScore: rewritten.fanbaseScore,
        isUpcoming: rewritten.isUpcoming,
        isRumor: rewritten.isRumor,
        releaseWindow: rewritten.releaseWindow,
        isControversy: rewritten.isControversy,
        controversyAngle: rewritten.controversyAngle,
        isTrending,
        importance: rewritten.importance,
        source: candidate.source,
        url: candidate.url,
        image: bestImage,
        publishedAt: candidate.publishedAt,
      });

      const flags = [
        rewritten.gameScale,
        `fan:${rewritten.fanbaseScore}`,
        isTrending ? "TRENDING(24h)" : "ARCHIVE(72h)",
        rewritten.isRumor ? "RUMOR" : null,
        rewritten.isUpcoming ? `UPCOMING(${rewritten.releaseWindow})` : null,
        rewritten.isControversy ? `CONTROVERSY` : null,
      ]
        .filter(Boolean)
        .join(" | ");
      console.log(
        `[${rewrittenArticles.length}/${targetNewArticles}] (${candidate.source} | ${flags}) ${rewritten.title}`
      );
    } catch (err) {
      rewriteErrors++;
      console.error(`[candidate ${i + 1}] Error rewriting "${candidate.rawTitle}":`, err.message);
    }
  }

  if (
    rewrittenArticles.length === 0 &&
    purgedCount === 0 &&
    repairedImageCount === 0 &&
    !trendingChanged &&
    !archiveChanged
  ) {
    if (rewriteErrors > 0 && Object.keys(visionCache).length === 0) {
      console.error("All Gemini attempts failed; leaving news & archive unchanged.");
      process.exit(1);
    }
    writeVisionCache(
      visionCache,
      new Set([...retainedExisting.map((a) => a.image), ...verifiedArchivePool.map((a) => a.image)])
    );
    console.log("No qualifying unique/verified-image articles added; leaving data unchanged.");
    process.exit(0);
  }

  // Merge active <=72h pool, keep top 60 on front page, move overflow & 72h-10d stories to archive
  const ranked = [...rewrittenArticles, ...retainedExisting]
    .filter((a) => isWithinHours(a.publishedAt, MAX_ALL_AGE_MS, nowMs))
    .sort((a, b) => computePriorityScore(b, nowMs) - computePriorityScore(a, nowMs));

  const combined = ranked.slice(0, MAX_STORED_ARTICLES);
  const overflowFromFront = ranked.slice(MAX_STORED_ARTICLES);
  const nextArchive = buildArchiveList(
    combined,
    [...overflowFromFront, ...verifiedArchivePool],
    nowMs
  );

  writeJsonArticlesFile(DATA_FILE, combined, MAX_STORED_ARTICLES);
  writeJsonArticlesFile(ARCHIVE_FILE, nextArchive, MAX_ARCHIVE_ARTICLES);
  writeVisionCache(
    visionCache,
    new Set([...combined.map((a) => a.image), ...nextArchive.map((a) => a.image)])
  );

  const newTrendingCount = combined.filter((a) => a.isTrending).length;
  const archivedFromThisRun = Math.max(0, nextArchive.length - verifiedArchivePool.length + overflowFromFront.length);
  console.log(
    `Saved ${rewrittenArticles.length} new article(s) (archived ${archivedFromThisRun}, purged >10d: ${archiveExpiredCount}). Front (<=72h): ${combined.length}/${MAX_STORED_ARTICLES} | Trending (<=24h): ${newTrendingCount} | Archive (<=10d): ${nextArchive.length}.`
  );
  process.exit(0);
}

main().catch((err) => {
  console.error("Fatal script error:", err);
  process.exit(1);
});
