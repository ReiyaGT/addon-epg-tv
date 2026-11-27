// Cek stream mana yang hidup.
// Jalankan: node check.js                (ambil dari iptv-org)
//           node check.js file.m3u       (dari file lokal)
//           node check.js https://...    (dari URL lain)
const fs = require("fs");
const path = require("path");

const DEFAULT_SOURCE =
  process.env.M3U_URL ||
  "https://raw.githubusercontent.com/iptv-org/iptv/master/streams/id.m3u";
const SOURCE = process.argv[2] || DEFAULT_SOURCE;
const OUTPUT = path.join(__dirname, "playable.json");
const CONCURRENCY = 15;
const TIMEOUT_MS = 8000;
const DEFAULT_UA = "VLC/3.0.20 LibVLC/3.0.20";

// ---- parser M3U sederhana ----
function parseM3u(content) {
  const items = [];
  let cur = null;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF")) {
      const title = line.includes(",")
        ? line.slice(line.lastIndexOf(",") + 1).trim()
        : "";
      cur = { title, headers: {} };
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

// ---- baca awal respons (maks maxBytes) lalu putus ----
async function readHead(url, headers, maxBytes) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": DEFAULT_UA, ...headers },
      signal: ctrl.signal,
      redirect: "follow",
    });
    const type = (res.headers.get("content-type") || "").toLowerCase();
    if (!res.ok || !res.body) {
      ctrl.abort();
      return {
        ok: false,
        status: res.status,
        type,
        url: res.url,
        buf: Buffer.alloc(0),
      };
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      total += value.length;
    }
    reader.cancel().catch(() => {});
    return {
      ok: true,
      status: res.status,
      type,
      url: res.url,
      buf: Buffer.concat(chunks),
    };
  } catch (e) {
    return { ok: false, status: 0, type: "", url, buf: Buffer.alloc(0) };
  } finally {
    clearTimeout(timer);
  }
}

// ---- cek HLS: master -> media -> segmen ----
async function checkHls(baseUrl, body, headers, depth) {
  const lines = body
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const uris = lines.filter((l) => !l.startsWith("#"));
  if (!uris.length) return false;

  const isMaster = lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"));

  if (isMaster) {
    if (depth >= 2) return false;
    const variant = new URL(uris[0], baseUrl).href;
    const r = await readHead(variant, headers, 65536);
    if (!r.ok) return false;
    const b = r.buf.toString("utf8");
    if (!b.trimStart().startsWith("#EXTM3U")) return false;
    return checkHls(r.url || variant, b, headers, depth + 1);
  }

  // media playlist: coba segmen terbaru (paling bawah)
  const seg = new URL(uris[uris.length - 1], baseUrl).href;
  const r = await readHead(seg, headers, 2048);
  return r.ok && r.buf.length > 0;
}

async function checkUrlOnce(url, headers) {
  try {
    const head = await readHead(url, headers, 65536);
    if (!head.ok) return false;

    const body = head.buf.toString("utf8");
    if (body.trimStart().startsWith("#EXTM3U")) {
      return await checkHls(head.url || url, body, headers, 0);
    }
    // bukan HLS: anggap stream langsung (TS/MP4) kalau ada data dan bukan halaman HTML
    return head.buf.length >= 1024 && !head.type.includes("text/html");
  } catch (e) {
    return false;
  }
}

// dicoba dua kali supaya gangguan sesaat tidak langsung dianggap mati
async function checkUrl(url, headers) {
  if (await checkUrlOnce(url, headers)) return true;
  return checkUrlOnce(url, headers);
}

async function pool(items, worker, n) {
  let i = 0;
  const out = new Array(items.length);
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return out;
}

async function loadSource() {
  if (/^https?:\/\//i.test(SOURCE)) {
    const res = await fetch(SOURCE, { headers: { "User-Agent": DEFAULT_UA } });
    if (!res.ok) throw new Error(`HTTP ${res.status} untuk ${SOURCE}`);
    return res.text();
  }
  return fs.readFileSync(SOURCE, "utf8");
}

(async () => {
  let content;
  try {
    content = await loadSource();
  } catch (e) {
    console.error(`Tidak bisa membaca ${SOURCE}: ${e.message}`);
    process.exit(1);
  }

  const all = parseM3u(content).filter(
    (it) => it.url && /^https?:\/\//i.test(it.url),
  );

  // satu URL dicek sekali saja
  const seen = new Set();
  const items = all.filter((it) => !seen.has(it.url) && seen.add(it.url));

  console.log(
    `Mengecek ${items.length} stream dari ${SOURCE} (maks ${CONCURRENCY} sekaligus)...\n`,
  );

  let done = 0;
  const results = await pool(
    items,
    async (it) => {
      const ok = await checkUrl(it.url, it.headers);
      done++;
      console.log(
        `[${done}/${items.length}] ${ok ? "OK  " : "MATI"}  ${it.title}`,
      );
      return ok;
    },
    CONCURRENCY,
  );

  const ok = items.filter((_, i) => results[i]).map((it) => it.url);
  const dead = items.filter((_, i) => !results[i]).map((it) => it.url);

  console.log(`\nSelesai: ${ok.length} hidup, ${dead.length} mati.`);

  // Jangan timpa hasil lama kalau semuanya gagal (biasanya masalah koneksi, bukan link mati semua)
  if (ok.length === 0) {
    console.error(
      "Tidak ada stream yang hidup. Cek koneksi internetmu. playable.json TIDAK diubah.",
    );
    process.exit(1);
  }

  fs.writeFileSync(
    OUTPUT,
    JSON.stringify(
      { checkedAt: new Date().toISOString(), total: items.length, ok, dead },
      null,
      2,
    ),
  );
  console.log(`Hasil disimpan di ${OUTPUT}`);
})();
