const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const steamNewsCache = new Map();
let leaderboardCache = null;
const twitchCategoryStatsCache = new Map();
let twitchTokenCache = null;
const STEAM_NEWS_CACHE_MS = 10 * 60 * 1000;
const LEADERBOARD_CACHE_MS = 5 * 60 * 1000;
const CROWFORGE_API_URL = String(process.env.CROWFORGE_API_URL || "https://crowforge-api-bl6rxddhbq-ey.a.run.app").replace(/\/+$/, "");
const TWITCH_CATEGORY_STATS_CACHE_MS = 60 * 1000;

const MIME_TYPES = {
  ".html": "text/html; charset=UTF-8",
  ".css": "text/css; charset=UTF-8",
  ".js": "application/javascript; charset=UTF-8",
  ".json": "application/json; charset=UTF-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=UTF-8",
  ".webp": "image/webp"
};

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=UTF-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(payload));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getCachedSteamNews(cacheKey) {
  const cached = steamNewsCache.get(cacheKey);
  if (!cached) return null;
  if (Date.now() - cached.createdAt > STEAM_NEWS_CACHE_MS) {
    steamNewsCache.delete(cacheKey);
    return null;
  }
  return cached.payload;
}

function setCachedSteamNews(cacheKey, payload) {
  steamNewsCache.set(cacheKey, {
    createdAt: Date.now(),
    payload
  });
}

function getCachedTwitchCategoryStats(cacheKey) {
  const cached = twitchCategoryStatsCache.get(cacheKey);
  if (!cached) return null;
  if (Date.now() - cached.createdAt > TWITCH_CATEGORY_STATS_CACHE_MS) {
    twitchCategoryStatsCache.delete(cacheKey);
    return null;
  }
  return cached.payload;
}

function setCachedTwitchCategoryStats(cacheKey, payload) {
  twitchCategoryStatsCache.set(cacheKey, {
    createdAt: Date.now(),
    payload
  });
}

function extractSteamImageFromContents(contents) {
  const match = String(contents || "").match(/\{STEAM_CLAN_IMAGE\}\/([^\s"'<>]+)/i);
  return match ? `https://clan.fastly.steamstatic.com/images/${match[1]}` : "";
}

function extractMetaImage(html) {
  const source = String(html || "");
  const patterns = [
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
    /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (match && match[1]) return match[1];
  }
  return "";
}

async function resolveSteamNewsImage(item) {
  const fromContents = extractSteamImageFromContents(item.contents);
  if (fromContents) return fromContents;
  if (!item.url) return "";
  try {
    const response = await fetch(item.url, {
      headers: {
        "User-Agent": "CROWFORGE Website/1.0"
      }
    });
    if (!response.ok) return "";
    const html = await response.text();
    return extractMetaImage(html);
  } catch {
    return "";
  }
}

async function fetchSteamNews(appId, count) {
  const cacheKey = `${appId}:${count}`;
  const cached = getCachedSteamNews(cacheKey);
  if (cached) return cached;

  const apiUrl = `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${encodeURIComponent(appId)}&count=${encodeURIComponent(count)}&maxlength=500&format=json`;
  const response = await fetch(apiUrl, {
    headers: {
      "User-Agent": "CROWFORGE Website/1.0"
    }
  });

  if (!response.ok) {
    throw new Error("Failed to fetch Steam news.");
  }

  const data = await response.json();
  const items = (data.appnews && Array.isArray(data.appnews.newsitems)) ? data.appnews.newsitems : [];
  const enrichedItems = await Promise.all(items.map(async (item, index) => {
    const image = index < 4 ? await resolveSteamNewsImage(item) : extractSteamImageFromContents(item.contents);
    return {
      ...item,
      image
    };
  }));

  const payload = {
    appnews: {
      ...(data.appnews || {}),
      newsitems: enrichedItems
    }
  };
  setCachedSteamNews(cacheKey, payload);
  return payload;
}

// Beer Tapped leaderboard from crowforge-api (Firestore). Hidden players are already removed there.
// On an API error the last good list is served, so the page does not go blank.
async function fetchLeaderboard() {
  if (leaderboardCache && Date.now() - leaderboardCache.createdAt < LEADERBOARD_CACHE_MS) {
    return leaderboardCache.payload;
  }
  try {
    const apiUrl = `${CROWFORGE_API_URL}/v1/games/tavern-legends/leaderboards/beer-tapped?limit=100&stats=1`;
    const response = await fetch(apiUrl, {
      headers: { "User-Agent": "CROWFORGE Website/1.0" },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error(`crowforge-api answered ${response.status}`);
    const data = await response.json();
    const players = (Array.isArray(data.entries) ? data.entries : [])
      .map((entry) => ({ name: String(entry.name || "").trim(), beers: Number(entry.score) || 0 }))
      .filter((player) => player.name && player.beers > 0);
    const stats = data.stats && Number.isFinite(Number(data.stats.total))
      ? { players: Number(data.stats.players) || 0, total: Number(data.stats.total) || 0 }
      : null;
    const payload = { players, stats };
    leaderboardCache = { createdAt: Date.now(), payload };
    return payload;
  } catch (error) {
    console.error("Leaderboard fetch failed", error);
    if (leaderboardCache) return leaderboardCache.payload;
    throw new Error("Leaderboard unavailable.");
  }
}

async function fetchTwitchAppAccessToken(forceRefresh = false) {
  const clientId = String(process.env.TWITCH_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.TWITCH_CLIENT_SECRET || "").trim();

  if (!clientId || !clientSecret) {
    throw new Error("TWITCH_CLIENT_ID oder TWITCH_CLIENT_SECRET ist serverseitig nicht gesetzt.");
  }

  if (
    !forceRefresh &&
    twitchTokenCache &&
    twitchTokenCache.accessToken &&
    twitchTokenCache.expiresAt > Date.now() + 60 * 1000
  ) {
    return twitchTokenCache;
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "client_credentials"
  });

  const response = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: body.toString()
  });

  if (!response.ok) {
    throw new Error("Twitch App Access Token konnte nicht geladen werden.");
  }

  const data = await response.json();
  const expiresInMs = Math.max(0, Number(data.expires_in || 0) * 1000);
  twitchTokenCache = {
    accessToken: String(data.access_token || ""),
    clientId,
    expiresAt: Date.now() + expiresInMs
  };

  if (!twitchTokenCache.accessToken) {
    throw new Error("Twitch Access Token fehlt in der Antwort.");
  }

  return twitchTokenCache;
}

async function twitchHelixGet(endpoint, params, forceRefresh = false) {
  const { accessToken, clientId } = await fetchTwitchAppAccessToken(forceRefresh);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === "") continue;
    query.append(key, String(value));
  }

  const response = await fetch(`https://api.twitch.tv/helix/${endpoint}?${query.toString()}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Client-Id": clientId
    }
  });

  if (response.status === 401 && !forceRefresh) {
    twitchTokenCache = null;
    return twitchHelixGet(endpoint, params, true);
  }

  if (!response.ok) {
    throw new Error(`Twitch Helix Request fehlgeschlagen (${response.status}).`);
  }

  return response.json();
}

async function fetchTwitchCategoryStats(categoryName) {
  const normalizedCategory = String(categoryName || "").trim();
  if (!normalizedCategory) {
    return {
      category: "",
      viewers: 0,
      live_channels: 0
    };
  }

  const cacheKey = normalizedCategory.toLowerCase();
  const cached = getCachedTwitchCategoryStats(cacheKey);
  if (cached) return cached;

  const gamesPayload = await twitchHelixGet("games", { name: normalizedCategory });
  const game = Array.isArray(gamesPayload.data)
    ? gamesPayload.data.find((entry) => String(entry.name || "").toLowerCase() === normalizedCategory.toLowerCase()) || gamesPayload.data[0]
    : null;

  if (!game || !game.id) {
    const payload = {
      category: normalizedCategory,
      viewers: 0,
      live_channels: 0
    };
    setCachedTwitchCategoryStats(cacheKey, payload);
    return payload;
  }

  let viewers = 0;
  let liveChannels = 0;
  let cursor = "";

  do {
    const streamsPayload = await twitchHelixGet("streams", {
      game_id: game.id,
      first: 100,
      after: cursor || undefined
    });

    const streams = Array.isArray(streamsPayload.data) ? streamsPayload.data : [];
    for (const stream of streams) {
      viewers += Number(stream.viewer_count || 0);
      liveChannels += 1;
    }

    cursor = streamsPayload.pagination && streamsPayload.pagination.cursor
      ? String(streamsPayload.pagination.cursor)
      : "";
  } while (cursor);

  const payload = {
    category: String(game.name || normalizedCategory),
    viewers,
    live_channels: liveChannels
  };

  setCachedTwitchCategoryStats(cacheKey, payload);
  return payload;
}

function serveFile(req, res, pathname) {
  let filePath = pathname === "/" ? "/index.html" : pathname;
  if (pathname === "/donation" || pathname === "/donation/") {
    filePath = "/donation.html";
  }
  filePath = decodeURIComponent(filePath);
  const absolutePath = path.normalize(path.join(ROOT, filePath));

  if (!absolutePath.startsWith(ROOT)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=UTF-8" });
    res.end("Forbidden");
    return;
  }

  fs.stat(absolutePath, (statErr, stat) => {
    if (statErr || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=UTF-8" });
      res.end("Not found");
      return;
    }

    const ext = path.extname(absolutePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=3600"
    });
    fs.createReadStream(absolutePath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = requestUrl.pathname;

  if (req.method === "GET" && pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=UTF-8" });
    res.end("ok");
    return;
  }

  if (pathname === "/api/steam-news") {
    if (req.method !== "GET") {
      return sendJson(res, 405, { message: "Method not allowed." });
    }
    try {
      const appId = String(requestUrl.searchParams.get("appid") || "3160880").trim();
      const count = Math.max(1, Math.min(12, Number(requestUrl.searchParams.get("count") || 8) || 8));
      const payload = await fetchSteamNews(appId, count);
      return sendJson(res, 200, payload);
    } catch (error) {
      return sendJson(res, 502, {
        message: error instanceof Error ? error.message : "Steam news unavailable."
      });
    }
  }

  if (pathname === "/api/leaderboard") {
    if (req.method !== "GET") {
      return sendJson(res, 405, { message: "Method not allowed." });
    }
    try {
      const payload = await fetchLeaderboard();
      return sendJson(res, 200, payload);
    } catch (error) {
      return sendJson(res, 502, {
        message: error instanceof Error ? error.message : "Leaderboard unavailable."
      });
    }
  }

  if (pathname === "/api/twitch-category-stats") {
    if (req.method !== "GET") {
      return sendJson(res, 405, { message: "Method not allowed." });
    }
    try {
      const categoryName = String(requestUrl.searchParams.get("name") || "").trim();
      if (!categoryName) {
        return sendJson(res, 200, {
          category: "",
          viewers: 0,
          live_channels: 0
        });
      }

      const payload = await fetchTwitchCategoryStats(categoryName);
      return sendJson(res, 200, payload);
    } catch (error) {
      return sendJson(res, 502, {
        message: error instanceof Error ? error.message : "Twitch category stats unavailable.",
        category: String(requestUrl.searchParams.get("name") || "").trim(),
        viewers: 0,
        live_channels: 0
      });
    }
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=UTF-8" });
    res.end("Method not allowed");
    return;
  }

  serveFile(req, res, pathname);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`CROWFORGE website listening on ${PORT}`);
});
