const express = require("express");
const { XMLParser } = require("fast-xml-parser");
const { addonBuilder, getRouter } = require("stremio-addon-sdk");

// ===== KONFIGURASI =====
const EPG_URL = process.env.EPG_URL || "https://iptv-epg.org/files/epg-id.xml";
// Sumber stream (otomatis ikut pembaruan iptv-org)
const STREAMS_URL =
  process.env.M3U_URL ||
  "https://raw.githubusercontent.com/iptv-org/iptv/master/streams/id.m3u";
// Sumber logo + kategori (opsional). Isi META_URL=off untuk mematikan.
const META_URL =
  process.env.META_URL === "off"
    ? null
    : process.env.META_URL ||
      "https://iptv-org.github.io/iptv/countries/id.m3u";
const CACHE_MS = 60 * 60 * 1000; // cache normal 1 jam
const RETRY_MS = 2 * 60 * 1000; // kalau ada yang gagal dimuat, coba lagi 2 menit
const EPG_TIMEOUT_MS = 6000;
const FETCH_TIMEOUT_MS = 8000;
const PAGE_SIZE = 100;
const MAX_STREAMS_PER_CHANNEL = 8;
const HIDE_HTTP = process.env.HIDE_HTTP === "true"; // true = sembunyikan stream http://
const HIDE_HEADER_STREAMS = process.env.HIDE_HEADER_STREAMS === "true"; // true = sembunyikan stream yang butuh Referer/User-Agent
const TIMEZONE = "Asia/Jakarta";
const ID_PREFIX = "epg:";
const UA = "Mozilla/5.0 (compatible; personal-stremio-addon)";

const GENRES = [
  "News",
  "General",
  "Religious",
  "Kids",
  "Entertainment",
  "Lifestyle",
  "Movies",
  "Sports",
  "Music",
  "Education",
  "Culture",
  "Cooking",
  "Business",
  "Family",
  "Legislative",
  "Interactive",
  "Lainnya",
];

// Stream manual (opsional): { "ChannelId.id": [{ "title": "...", "url": "..." }] }
let manualStreams = {};
try {
  manualStreams = require("../streams.json");
} catch (e) {
  console.error("streams.json tidak ditemukan / tidak valid:", e.message);
}

// Daftar link yang tercatat MATI (dibuat oleh: node check.js).
// Hanya link di daftar ini yang disembunyikan; link baru tetap tampil.
let deadSet = null;
try {
  const p = require("../playable.json");
  if (p && Array.isArray(p.dead) && p.dead.length) deadSet = new Set(p.dead);
} catch (e) {
  console.warn("playable.json tidak ada: tidak ada stream yang disembunyikan");
}

// ===== 1. MANIFEST =====
const manifest = {
  id: "community.epg.tv.id",
  version: "1.5.0",
  name: "EPG TV Indonesia",
  description:
    "Katalog channel dari playlist iptv-org, jadwal acara dari EPG XMLTV",
  resources: ["catalog", "meta", "stream"],
  types: ["tv"],
  idPrefixes: [ID_PREFIX],
  catalogs: [
    {
      type: "tv",
      id: "epg-id",
      name: "Channel TV",
      extra: [
        { name: "genre", options: GENRES, isRequired: false },
        { name: "search", isRequired: false },
        { name: "skip", isRequired: false },
      ],
    },
  ],
};

// ===== 2. UTILITAS =====
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  trimValues: true,
});

const toArray = (x) =>
  x === undefined || x === null ? [] : Array.isArray(x) ? x : [x];

function text(node) {
  if (node === undefined || node === null) return "";
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node === "object") return text(node["#text"]);
  return String(node);
}

// "20261127120000 +0700" -> Date
function parseXmltvTime(s) {
  if (!s) return null;
  const m = String(s).match(
    /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?/,
  );
  if (!m) return null;
  const [, y, mo, d, h, mi, se = "00", tz = "+0000"] = m;
  const date = new Date(
    `${y}-${mo}-${d}T${h}:${mi}:${se}${tz.slice(0, 3)}:${tz.slice(3)}`,
  );
  return isNaN(date) ? null : date;
}

const fmtTime = (d) =>
  d.toLocaleTimeString("id-ID", {
    timeZone: TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

const safeId = (key) =>
  ID_PREFIX + String(key).replace(/[^a-zA-Z0-9._-]/g, "_");

// Kunci tvg-id untuk mencocokkan EPG / metadata / stream manual.
// "TransTV.id@HD" -> "transtv.id" (akhiran kualitas diabaikan)
// "TVRI.id@Aceh"  -> null         (feed regional, dicocokkan lewat nama / id penuh)
function tvgKey(id) {
  const [base, feed] = String(id || "").split("@");
  if (feed && !/^(sd|hd|fhd|uhd|4k)$/i.test(feed.trim())) return null;
  const key = base.trim().toLowerCase();
  return key || null;
}

// "ID - Trans TV HD (720p) [Geo-blocked]" -> "transtv"
const normName = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/^id\s*-\s*/, "")
    .replace(/\(.*?\)|\[.*?\]/g, "")
    .replace(/\bhd\b|\bfhd\b|\buhd\b|\bsd\b/g, "")
    .replace(/[^a-z0-9]/g, "");

// "Trans TV HD (720p) [Geo-blocked]" -> "Trans TV HD"
const cleanTitle = (s) =>
  String(s || "")
    .replace(/\(\d{3,4}[pi]\)/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const parseGenres = (g) =>
  String(g || "")
    .split(";")
    .map((x) => x.trim())
    .filter(Boolean);

// ===== 3. PARSER M3U =====
function parseM3u(content) {
  const items = [];
  let cur = null;

  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith("#EXTINF")) {
      const attrs = {};
      for (const m of line.matchAll(/([\w-]+)="([^"]*)"/g))
        attrs[m[1].toLowerCase()] = m[2];
      const title = line.includes(",")
        ? line.slice(line.lastIndexOf(",") + 1).trim()
        : "";
      cur = { attrs, title, headers: {} };
    } else if (line.startsWith("#EXTVLCOPT:") && cur) {
      const kv = line.slice("#EXTVLCOPT:".length);
      const eq = kv.indexOf("=");
      if (eq > 0) {
        const key = kv.slice(0, eq).trim().toLowerCase();
        const val = kv.slice(eq + 1).trim();
        if (key === "http-referrer" || key === "http-referer")
          cur.headers["Referer"] = val;
        if (key === "http-user-agent") cur.headers["User-Agent"] = val;
      }
    } else if (!line.startsWith("#") && cur) {
      cur.url = line;
      items.push(cur);
      cur = null;
    }
  }
  return items;
}

const isHttp = (s) => /^http:\/\//i.test(s.url);
const needsHeaders = (s) => !!(s.behaviorHints && s.behaviorHints.proxyHeaders);

function m3uItemToStream(item) {
  const quality = (item.title.match(/\((\d{3,4}[pi])\)/) || [])[1];
  const label = (item.title.match(/\[([^\]]+)\]/) || [])[1];
  const hasHeaders = Object.keys(item.headers).length > 0;
  const http = /^http:\/\//i.test(item.url);

  const title =
    [
      quality,
      label ? `[${label}]` : "",
      http ? "[http]" : "",
      hasHeaders ? "[header]" : "",
    ]
      .filter(Boolean)
      .join(" ") || "Stream";

  const stream = { title, url: item.url };
  if (hasHeaders) {
    stream.behaviorHints = {
      notWebReady: true,
      proxyHeaders: { request: item.headers },
    };
  }
  return stream;
}

// ===== 4. LOAD DATA =====
async function fetchText(url, timeoutMs) {
  const opts = { headers: { "User-Agent": UA } };
  if (timeoutMs) opts.signal = AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} untuk ${url}`);
  return res.text();
}

async function loadEpgChannels() {
  const now = Date.now();
  const xml = await fetchText(EPG_URL, EPG_TIMEOUT_MS);
  const tv = xmlParser.parse(xml).tv || {};

  const channels = new Map();
  for (const c of toArray(tv.channel)) {
    const rawId = c["@_id"];
    if (!rawId) continue;
    const icon = toArray(c.icon)[0];
    channels.set(rawId, {
      rawId,
      name: text(c["display-name"]) || rawId,
      logo: icon && icon["@_src"] ? icon["@_src"] : undefined,
      programmes: [],
    });
  }

  const from = now - 6 * 3600 * 1000;
  const to = now + 36 * 3600 * 1000;
  for (const p of toArray(tv.programme)) {
    const ch = channels.get(p["@_channel"]);
    if (!ch) continue;
    const start = parseXmltvTime(p["@_start"]);
    const stop = parseXmltvTime(p["@_stop"]);
    if (!start || !stop || stop < from || start > to) continue;
    ch.programmes.push({
      start,
      stop,
      title: text(p.title),
      desc: text(p.desc),
    });
  }
  for (const ch of channels.values())
    ch.programmes.sort((a, b) => a.start - b.start);

  return [...channels.values()];
}

// Logo + kategori per tvg-id dari playlist metadata (countries/id.m3u)
async function loadMetaIndex() {
  const byFull = new Map();
  const byBase = new Map();
  if (!META_URL) return { byFull, byBase };

  const items = parseM3u(await fetchText(META_URL, FETCH_TIMEOUT_MS));
  for (const it of items) {
    const tvgId = (it.attrs["tvg-id"] || "").trim();
    if (!tvgId) continue;
    const meta = {
      logo: it.attrs["tvg-logo"] || undefined,
      genres: parseGenres(it.attrs["group-title"]),
    };
    const full = tvgId.toLowerCase();
    if (!byFull.has(full)) byFull.set(full, meta);
    const base = tvgKey(tvgId);
    if (base && !byBase.has(base)) byBase.set(base, meta);
  }
  return { byFull, byBase };
}

// Kelompokkan entri playlist menjadi channel unik
function buildChannels(items) {
  const map = new Map();

  for (const item of items) {
    if (!item.url || !/^https?:\/\//i.test(item.url)) continue;
    if (deadSet && deadSet.has(item.url)) continue; // tercatat mati (hasil check.js)

    const stream = m3uItemToStream(item);
    if (HIDE_HTTP && isHttp(stream)) continue;
    if (HIDE_HEADER_STREAMS && needsHeaders(stream)) continue;

    const tvgId = (item.attrs["tvg-id"] || "").trim();
    const name = cleanTitle(item.title) || tvgId;
    const key = tvgId || "name:" + normName(name);
    if (!key || key === "name:") continue;

    let ch = map.get(key);
    if (!ch) {
      ch = {
        key,
        rawId: tvgId,
        baseKey: tvgKey(tvgId),
        id: safeId(key),
        name,
        logo: item.attrs["tvg-logo"] || undefined,
        genres: parseGenres(item.attrs["group-title"]),
        programmes: [],
        streams: [],
      };
      map.set(key, ch);
    }
    if (!ch.logo && item.attrs["tvg-logo"]) ch.logo = item.attrs["tvg-logo"];
    if (!ch.genres.length) ch.genres = parseGenres(item.attrs["group-title"]);
    ch.streams.push(stream);
  }

  // stream https tanpa header didahulukan
  for (const ch of map.values()) {
    ch.streams.sort(
      (a, b) => needsHeaders(a) - needsHeaders(b) || isHttp(a) - isHttp(b),
    );
  }
  return [...map.values()];
}

function applyMeta(channels, meta) {
  for (const ch of channels) {
    const m =
      (ch.rawId && meta.byFull.get(ch.rawId.toLowerCase())) ||
      (ch.baseKey && meta.byBase.get(ch.baseKey));
    if (!m) continue;
    if (!ch.logo && m.logo) ch.logo = m.logo;
    if (!ch.genres.length && m.genres.length) ch.genres = m.genres;
  }
}

function attachEpg(channels, epgChannels) {
  const epgById = new Map();
  const epgByName = new Map();
  for (const e of epgChannels) {
    epgById.set(e.rawId.toLowerCase(), e);
    const n = normName(e.name);
    if (n && !epgByName.has(n)) epgByName.set(n, e);
  }

  for (const ch of channels) {
    const e =
      (ch.baseKey && epgById.get(ch.baseKey)) ||
      epgByName.get(normName(ch.name));
    if (e) {
      ch.programmes = e.programmes;
      if (!ch.logo && e.logo) ch.logo = e.logo;
    }
  }
  return epgById;
}

function mergeManual(channels, epgById) {
  for (const [key, list] of Object.entries(manualStreams)) {
    if (!Array.isArray(list) || !list.length) continue;
    const k = key.toLowerCase();
    let ch = channels.find((c) => c.rawId === key || c.baseKey === k);

    if (!ch) {
      const e = epgById.get(k);
      ch = {
        key,
        rawId: key,
        baseKey: k,
        id: safeId(key),
        name: e ? e.name : key,
        logo: e ? e.logo : undefined,
        genres: [],
        programmes: e ? e.programmes : [],
        streams: [],
      };
      channels.push(ch);
    }
    const manual = list
      .filter((s) => s && s.url)
      .map((s) => ({ title: s.title || "Stream", url: s.url }));
    ch.streams = [...manual, ...ch.streams];
  }

  for (const ch of channels) {
    const seen = new Set();
    ch.streams = ch.streams
      .filter((s) => !seen.has(s.url) && seen.add(s.url))
      .slice(0, MAX_STREAMS_PER_CHANNEL);
  }
}

let cache = { at: 0, ttl: CACHE_MS, data: null, loading: null };

async function loadData() {
  const now = Date.now();
  if (cache.data && now - cache.at < cache.ttl) return cache.data;
  if (cache.loading) return cache.loading;

  cache.loading = (async () => {
    let failed = false;
    const [playlistText, epgChannels, meta] = await Promise.all([
      fetchText(STREAMS_URL, FETCH_TIMEOUT_MS).catch((e) => {
        failed = true;
        console.error("Gagal memuat playlist stream:", e.message);
        return "";
      }),
      loadEpgChannels().catch((e) => {
        failed = true;
        console.error("Gagal memuat EPG:", e.message);
        return [];
      }),
      loadMetaIndex().catch((e) => {
        failed = true;
        console.error("Gagal memuat metadata (logo/kategori):", e.message);
        return { byFull: new Map(), byBase: new Map() };
      }),
    ]);

    // Playlist gagal diunduh: pertahankan data terakhir yang berhasil
    if (!playlistText && cache.data) {
      const old = cache.data;
      cache = { at: Date.now(), ttl: RETRY_MS, data: old, loading: null };
      return old;
    }

    const channels = buildChannels(parseM3u(playlistText));
    applyMeta(channels, meta);
    const epgById = attachEpg(channels, epgChannels);
    mergeManual(channels, epgById);
    channels.sort((a, b) => a.name.localeCompare(b.name, "id"));

    const byId = new Map(channels.map((c) => [c.id, c]));
    cache = {
      at: Date.now(),
      ttl: failed ? RETRY_MS : CACHE_MS,
      data: { channels, byId },
      loading: null,
    };
    return cache.data;
  })();

  try {
    return await cache.loading;
  } catch (err) {
    cache.loading = null;
    throw err;
  }
}

// ===== 5. BANTUAN META =====
function nowAndNext(ch) {
  const now = new Date();
  const idx = ch.programmes.findIndex((p) => p.start <= now && p.stop > now);
  const current = idx >= 0 ? ch.programmes[idx] : null;
  const next =
    idx >= 0
      ? ch.programmes.slice(idx + 1, idx + 6)
      : ch.programmes.filter((p) => p.start > now).slice(0, 5);
  return { current, next };
}

function buildDescription(ch) {
  const { current, next } = nowAndNext(ch);
  const lines = [];
  if (current) {
    lines.push(
      `SEDANG TAYANG (${fmtTime(current.start)}-${fmtTime(current.stop)} WIB)`,
    );
    lines.push(current.title);
    if (current.desc) lines.push(current.desc);
  } else {
    lines.push("Jadwal acara tidak tersedia untuk channel ini.");
  }
  if (next.length) {
    lines.push("");
    lines.push("BERIKUTNYA");
    for (const p of next) lines.push(`${fmtTime(p.start)}  ${p.title}`);
  }
  return lines.join("\n");
}

function toPreview(ch) {
  const { current } = nowAndNext(ch);
  return {
    id: ch.id,
    type: "tv",
    name: ch.name,
    poster: ch.logo,
    logo: ch.logo,
    posterShape: "square",
    genres: ch.genres.length ? ch.genres : undefined,
    description: current ? `Sedang tayang: ${current.title}` : undefined,
  };
}

// ===== 6. HANDLER =====
const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id, extra }) => {
  if (type !== "tv" || id !== "epg-id") return { metas: [] };

  const { channels } = await loadData();
  let list = channels;

  if (extra && extra.genre) {
    const g = extra.genre.toLowerCase();
    list = list.filter((c) =>
      g === "lainnya"
        ? c.genres.length === 0
        : c.genres.some((x) => x.toLowerCase() === g),
    );
  }

  if (extra && extra.search) {
    const q = extra.search.toLowerCase();
    list = list.filter((c) => c.name.toLowerCase().includes(q));
  }

  const skip = parseInt((extra && extra.skip) || 0, 10) || 0;
  return {
    metas: list.slice(skip, skip + PAGE_SIZE).map(toPreview),
    cacheMaxAge: 300,
  };
});

builder.defineMetaHandler(async ({ type, id }) => {
  if (type !== "tv") return { meta: null };

  const { byId } = await loadData();
  const ch = byId.get(id);
  if (!ch) return { meta: null };

  return {
    meta: {
      id: ch.id,
      type: "tv",
      name: ch.name,
      poster: ch.logo,
      logo: ch.logo,
      posterShape: "square",
      genres: ch.genres.length ? ch.genres : undefined,
      description: buildDescription(ch),
    },
    cacheMaxAge: 300,
  };
});

builder.defineStreamHandler(async ({ type, id }) => {
  if (type !== "tv") return { streams: [] };

  const { byId } = await loadData();
  const ch = byId.get(id);
  if (!ch) return { streams: [] };

  return { streams: ch.streams, cacheMaxAge: 60 };
});

// ===== 7. EXPRESS APP (VERCEL) =====
const app = express();

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  next();
});

app.get("/", (req, res) => {
  res
    .type("text/plain")
    .send("Addon EPG TV aktif. Tambahkan /manifest.json ke Nuvio/Stremio.");
});

app.use("/", getRouter(builder.getInterface()));

module.exports = app;

// Mode lokal: node api/index.js
if (require.main === module) {
  const port = process.env.PORT || 7000;
  app.listen(port, () =>
    console.log(`Addon jalan di http://127.0.0.1:${port}/manifest.json`),
  );
}
