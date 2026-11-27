const express = require("express");
const { XMLParser } = require("fast-xml-parser");
const { addonBuilder, getRouter } = require("stremio-addon-sdk");

// ===== KONFIGURASI =====
const EPG_URL = process.env.EPG_URL || "https://iptv-epg.org/files/epg-id.xml";
const CACHE_MS = 60 * 60 * 1000; // cache EPG 1 jam
const PAGE_SIZE = 100;
const ONLY_WITH_STREAM = false; // true = katalog hanya menampilkan channel yang ada di streams.json
const TIMEZONE = "Asia/Jakarta";
const ID_PREFIX = "epg:";

// Peta channel -> daftar stream (diisi sendiri)
let streamMap = {};
try {
  streamMap = require("../streams.json");
} catch (e) {
  console.error("streams.json tidak ditemukan / tidak valid:", e.message);
}

// ===== 1. MANIFEST =====
const manifest = {
  id: "community.epg.tv.id",
  version: "1.0.0",
  name: "EPG TV Indonesia",
  description:
    "Katalog channel dan jadwal acara dari EPG XMLTV, stream dari daftar milik sendiri",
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

// ===== 2. PARSER EPG =====
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  trimValues: true,
});

const toArray = (x) =>
  x === undefined || x === null ? [] : Array.isArray(x) ? x : [x];

// ambil teks dari node XML (bisa string, objek dengan atribut lang, atau array)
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
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${se}${tz.slice(0, 3)}:${tz.slice(3)}`;
  const date = new Date(iso);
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

// ===== 3. LOAD + CACHE EPG =====
let cache = { at: 0, data: null, loading: null };

async function loadEpg() {
  const now = Date.now();
  if (cache.data && now - cache.at < CACHE_MS) return cache.data;
  if (cache.loading) return cache.loading;

  cache.loading = (async () => {
    const res = await fetch(EPG_URL, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; personal-stremio-addon)",
      },
    });
    if (!res.ok) throw new Error(`Gagal mengambil EPG: HTTP ${res.status}`);
    const xml = await res.text();
    const tv = parser.parse(xml).tv || {};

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
      });
    }

    // simpan hanya program yang relevan (mulai 6 jam lalu s/d 36 jam ke depan)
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
        category: text(p.category),
      });
    }
    for (const ch of channels.values())
      ch.programmes.sort((a, b) => a.start - b.start);

    const byId = new Map();
    for (const ch of channels.values()) byId.set(ch.id, ch);

    cache = {
      at: Date.now(),
      data: { channels: [...channels.values()], byId },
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

// ===== 4. BANTUAN META =====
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

const hasStream = (ch) =>
  Array.isArray(streamMap[ch.rawId]) && streamMap[ch.rawId].length > 0;

// ===== 5. HANDLER =====
const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id, extra }) => {
  if (type !== "tv" || id !== "epg-id") return { metas: [] };

  const { channels } = await loadEpg();
  let list = channels;

  if (ONLY_WITH_STREAM) list = list.filter(hasStream);

  if (extra && extra.search) {
    const q = extra.search.toLowerCase();
    list = list.filter((c) => c.name.toLowerCase().includes(q));
  }

  const skip = parseInt((extra && extra.skip) || 0, 10) || 0;
  const metas = list.slice(skip, skip + PAGE_SIZE).map(toPreview);

  return { metas, cacheMaxAge: 300 };
});

builder.defineMetaHandler(async ({ type, id }) => {
  if (type !== "tv") return { meta: null };

  const { byId } = await loadEpg();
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

  const { byId } = await loadEpg();
  const ch = byId.get(id);
  if (!ch) return { streams: [] };

  const streams = (streamMap[ch.rawId] || []).map((s) => ({
    title: s.title || "Stream",
    url: s.url,
  }));

  return { streams, cacheMaxAge: 60 };
});

// ===== 6. EXPRESS APP (VERCEL) =====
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
