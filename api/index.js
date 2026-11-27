const express = require("express");
const { XMLParser } = require("fast-xml-parser");
const { addonBuilder, getRouter } = require("stremio-addon-sdk");

// ===== KONFIGURASI =====
const EPG_URL = process.env.EPG_URL || "https://iptv-epg.org/files/epg-id.xml";
const M3U_URL =
  process.env.M3U_URL || "https://iptv-org.github.io/iptv/countries/id.m3u";
const CACHE_MS = 60 * 60 * 1000; // cache 1 jam
const PAGE_SIZE = 100;
const MAX_STREAMS_PER_CHANNEL = 5;
const ONLY_WITH_STREAM = true; // true = katalog hanya berisi channel yang punya stream
const ONLY_HTTPS = process.env.ONLY_HTTPS !== "false"; // true = buang stream http:// (sering diblokir Android)
const ALLOW_HEADER_STREAMS = process.env.ALLOW_HEADER_STREAMS === "true"; // false = buang stream yang butuh Referer/User-Agent
const TIMEZONE = "Asia/Jakarta";
const ID_PREFIX = "epg:";
const UA = "Mozilla/5.0 (compatible; personal-stremio-addon)";

// Stream manual (opsional): { "ChannelId.id": [{ "title": "...", "url": "..." }] }
let manualStreams = {};
try {
  manualStreams = require("../streams.json");
} catch (e) {
  console.error("streams.json tidak ditemukan / tidak valid:", e.message);
}

// ===== 1. MANIFEST =====
const manifest = {
  id: "community.epg.tv.id",
  version: "1.2.0",
  name: "EPG TV Indonesia",
  description:
    "Katalog channel dan jadwal acara dari EPG XMLTV, stream dari playlist M3U",
  resources: ["catalog", "meta", "stream"],
  types: ["tv"],
  idPrefixes: [ID_PREFIX],
  catalogs: [
    {
      type: "tv",
      id: "epg-id",
      name: "Channel TV (EPG)",
      extra: [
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

const safeId = (rawId) =>
  ID_PREFIX + String(rawId).replace(/[^a-zA-Z0-9._-]/g, "_");

// Kunci tvg-id untuk pencocokan EPG.
// "TransTV.id@HD"  -> "transtv.id"  (akhiran kualitas diabaikan)
// "TVRI.id@Aceh"   -> null          (feed regional, dicocokkan lewat nama saja)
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

function m3uItemToStream(item) {
  const quality = (item.title.match(/\((\d{3,4}p)\)/) || [])[1];
  const label = (item.title.match(/\[([^\]]+)\]/) || [])[1];
  const title =
    [quality, label ? `[${label}]` : ""].filter(Boolean).join(" ") || "Stream";

  const stream = { title, url: item.url };
  if (Object.keys(item.headers).length) {
    stream.behaviorHints = {
      notWebReady: true,
      proxyHeaders: { request: item.headers },
    };
  }
  return stream;
}

const isHttp = (s) => /^http:\/\//i.test(s.url);
const needsHeaders = (s) => !!(s.behaviorHints && s.behaviorHints.proxyHeaders);

// ===== 4. LOAD + CACHE DATA =====
let cache = { at: 0, data: null, loading: null };

async function fetchText(url) {
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} untuk ${url}`);
  return res.text();
}

async function loadEpgChannels() {
  const now = Date.now();
  const xml = await fetchText(EPG_URL);
  const tv = xmlParser.parse(xml).tv || {};

  const channels = new Map();
  for (const c of toArray(tv.channel)) {
    const rawId = c["@_id"];
    if (!rawId) continue;
    const icon = toArray(c.icon)[0];
    channels.set(rawId, {
      rawId,
      id: safeId(rawId),
      name: text(c["display-name"]) || rawId,
      logo: icon && icon["@_src"] ? icon["@_src"] : undefined,
      programmes: [],
      streams: [],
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

async function loadM3uIndex() {
  const byId = new Map();
  const byName = new Map();

  const add = (map, key, stream) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(stream);
  };

  try {
    const items = parseM3u(await fetchText(M3U_URL));
    for (const item of items) {
      if (!item.url || !/^https?:\/\//i.test(item.url)) continue;
      const stream = m3uItemToStream(item);

      if (ONLY_HTTPS && isHttp(stream)) continue;
      if (!ALLOW_HEADER_STREAMS && needsHeaders(stream)) continue;

      add(byId, tvgKey(item.attrs["tvg-id"]), stream);
      add(byName, normName(item.title || item.attrs["tvg-name"]), stream);
    }
  } catch (err) {
    // M3U gagal: lanjut tanpa stream playlist (stream manual tetap jalan)
    console.error("Gagal memuat M3U:", err.message);
  }
  return { byId, byName };
}

async function loadData() {
  const now = Date.now();
  if (cache.data && now - cache.at < CACHE_MS) return cache.data;
  if (cache.loading) return cache.loading;

  cache.loading = (async () => {
    const [channels, m3u] = await Promise.all([
      loadEpgChannels(),
      loadM3uIndex(),
    ]);

    const byId = new Map();
    for (const ch of channels) {
      const manual = Array.isArray(manualStreams[ch.rawId])
        ? manualStreams[ch.rawId]
        : [];
      const fromM3u =
        m3u.byId.get(ch.rawId.toLowerCase()) ||
        m3u.byName.get(normName(ch.name)) ||
        [];

      // stream tanpa header + https didahulukan
      const sortedM3u = [...fromM3u].sort(
        (a, b) => needsHeaders(a) - needsHeaders(b) || isHttp(a) - isHttp(b),
      );

      const seen = new Set();
      ch.streams = [...manual, ...sortedM3u]
        .filter((s) => s && s.url && !seen.has(s.url) && seen.add(s.url))
        .slice(0, MAX_STREAMS_PER_CHANNEL)
        .map((s) => ({ ...s, title: s.title || "Stream" }));

      byId.set(ch.id, ch);
    }

    cache = { at: Date.now(), data: { channels, byId }, loading: null };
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
    lines.push("Tidak ada data program saat ini.");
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
    description: current ? `Sedang tayang: ${current.title}` : undefined,
  };
}

// ===== 6. HANDLER =====
const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id, extra }) => {
  if (type !== "tv" || id !== "epg-id") return { metas: [] };

  const { channels } = await loadData();
  let list = channels;

  if (ONLY_WITH_STREAM) list = list.filter((c) => c.streams.length > 0);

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
