// ============================================================================
// TIYAA STORE — Catalog Relay (Node.js 18+, tiada dependency luar)
// ============================================================================
// KENAPA RELAY INI PERLU?
//   HttpService dalam game Roblox TIDAK BOLEH panggil domain roblox.com
//   secara terus. Jadi game hantar carian ke relay ini, relay tanya
//   catalog.roblox.com, dan pulangkan JSON kepada game.
//
// CARA DEPLOY (pilih satu, percuma pun ada):
//   1) Render.com  -> New Web Service -> repo/file ini -> Start: node catalog-relay.js
//   2) Railway.app -> sama seperti di atas
//   3) VPS sendiri -> node catalog-relay.js (perlu port dibuka)
//   Selepas deploy, salin URL relay (contoh https://tiyaa-relay.onrender.com)
//   dan tampal dalam TiyaaHubServer.lua sebagai CATALOG_PROXY_URL.
//   Nota: Render percuma "tidur" bila lama tidak digunakan — carian pertama
//   selepas tidur ambil masa ~30-60 saat untuk bangun.
//
// ENDPOINT:
//   GET /catalog?keyword=rambut&category=Rambut&cursor=
//   -> { "ok": true,
//        "items": [ { "id": 123, "itemType": "Asset", "name": "...",
//                     "creatorName": "...", "price": 112, "assetTypeId": 41 } ],
//        "nextPageCursor": "..." | "" }
//
//   GET /outfits?userId=123&limit=25&page=1
//   -> { "ok": true,
//        "outfits": [ { "id": 6505210781156933, "name": "2007" } ],
//        "total": 500, "page": 1 }
//   Senarai outfit SIMPANAN seorang pemain (akaun Roblox dia) — endpoint
//   avatar.roblox.com/v1/users/{userId}/outfits ini AWAM (tiada login
//   diperlukan, disahkan 27 Nov 2026). Dalam game, Lua TIDAK BOLEH senaraikan
//   outfit simpanan pemain lain (tiada Players method untuk itu;
//   AvatarEditorService hanya bagi outfit pemain tempatan sendiri) —
//   jadi senarai ini mesti datang melalui relay ini, sama seperti katalog.
//   Paginasi guna `page` (endpoint ini TIADA nextPageCursor); `total`
//   ialah jumlah outfit pemain itu (maksimum 500 mengikut Roblox).
//   Had `limit` dibenarkan 1-100 (lalai 25); `page` bermula dari 1.
//
// HAD API KATALOG:
//   Endpoint carian katalog lama ada had kira-kira 12 permintaan seminit dan
//   ditanda "deprecated" oleh Roblox. Relay ini ada cache (60 saat) + baris
//   giliran supaya game tidak kena sekat. Kalau Roblox matikan endpoint ini
//   sepenuhnya, relay perlu ditukar kepada endpoint pengganti (Open Cloud /
//   API katalog baharu) — game TIDAK perlu diubah, cuma relay ini.
// ============================================================================

const http = require("http");
const PORT = process.env.PORT || 3000;
const CATALOG_BASE = "https://catalog.roblox.com";
const AVATAR_BASE = "https://avatar.roblox.com";

// Cache mudah: kunci -> { data, time }
const cache = new Map();
const CACHE_TTL_MS = 60 * 1000;

// Baris giliran: paling laju 1 permintaan ke Roblox setiap 5 saat
// (12 seminit = 1 setiap 5 saat). Elak kena rate limit.
let lastCallAt = 0;
let queue = Promise.resolve();
function throttled(fn) {
  queue = queue.then(async () => {
    const wait = 5000 - (Date.now() - lastCallAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = Date.now();
    return fn();
  });
  return queue;
}

async function robloxGet(path) {
  const res = await fetch(CATALOG_BASE + path, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error("Roblox API HTTP " + res.status);
  }
  return res.json();
}

// Sama seperti robloxGet, tapi ke avatar.roblox.com (endpoint outfit
// simpanan). Mesej ralat Roblox dibaca supaya game dapat tunjuk sebab
// sebenar (contoh: user tidak wujud -> HTTP 400).
async function avatarGet(path) {
  const res = await fetch(AVATAR_BASE + path, {
    headers: { Accept: "application/json" },
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    data = null;
  }
  if (!res.ok) {
    const msg =
      (data && data.errors && data.errors[0] && data.errors[0].message) ||
      "HTTP " + res.status;
    const err = new Error("avatar.roblox.com: " + msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

// --- Peta kategori: baca dari API ikut NAMA (bukan nombor keras) -----------
// /v1/categories dan /v1/subcategories pulangkan senarai kategori. Kita cari
// nombor kategori ikut nama, supaya kalau Roblox ubah nombor, relay masih jalan.
let categoryMap = null; // { tabName -> { category, subcategory } }
async function loadCategoryMap() {
  try {
    const [cats, subs] = await Promise.all([
      robloxGet("/v1/categories"),
      robloxGet("/v1/subcategories"),
    ]);
    console.log("categories:", JSON.stringify(cats).slice(0, 500));
    console.log("subcategories:", JSON.stringify(subs).slice(0, 500));
    // Bentuk sebenar: cuba cari nombor ikut nama kunci. Kalau bentuk berbeza,
    // log di atas akan tunjuk — betulkan peta di bawah ikut log itu.
    const findNum = (obj, wanted) => {
      if (!obj || typeof obj !== "object") return null;
      for (const [key, val] of Object.entries(obj)) {
        if (key.toLowerCase().includes(wanted.toLowerCase())) {
          if (typeof val === "number") return val;
          if (val && typeof val === "object" && typeof val.id === "number") return val.id;
        }
      }
      return null;
    };
    const accessories = findNum(cats, "accessor") ?? findNum(cats, "all");
    const clothing = findNum(cats, "cloth") ?? findNum(cats, "all");
    const bodyParts = findNum(cats, "body") ?? findNum(cats, "all");
    const all = findNum(cats, "all");
    categoryMap = {
      All: { category: all, subcategory: null },
      Rambut: { category: accessories, subcategory: findNum(subs, "hair") },
      Wajah: { category: accessories, subcategory: findNum(subs, "face") },
      Aksesoris: { category: accessories, subcategory: null },
      "Baju 3D": { category: clothing, subcategory: null },
      Bundle: { category: bodyParts, subcategory: null },
      Home: { category: all, subcategory: null },
    };
    console.log("categoryMap:", JSON.stringify(categoryMap));
  } catch (err) {
    console.error("Gagal baca peta kategori:", err.message);
    categoryMap = {
      All: { category: null, subcategory: null },
      Rambut: { category: null, subcategory: null },
      Wajah: { category: null, subcategory: null },
      Aksesoris: { category: null, subcategory: null },
      "Baju 3D": { category: null, subcategory: null },
      Bundle: { category: null, subcategory: null },
      Home: { category: null, subcategory: null },
    };
  }
}

async function searchCatalog(keyword, categoryName, cursor) {
  const map = (categoryMap && categoryMap[categoryName]) || categoryMap?.All || {};
  const params = new URLSearchParams();
  if (keyword) params.set("Keyword", keyword);
  if (map.category != null) params.set("Category", String(map.category));
  if (map.subcategory != null) params.set("Subcategory", String(map.subcategory));
  params.set("Limit", "30");
  params.set("IncludeNotForSale", "false");
  if (cursor) params.set("Cursor", cursor);
  // Nota: "Bundle" ditapis selepas itu ikut itemType dalam jawapan.
  const data = await throttled(() =>
    robloxGet("/v1/search/items/details?" + params.toString())
  );
  let items = (data.data || []).map((d) => ({
    id: d.id,
    itemType: d.itemType || "Asset",
    name: d.name,
    creatorName: d.creatorName,
    price: d.price || 0,
    assetTypeId: d.assetTypeId || 0,
  }));
  if (categoryName === "Bundle") {
    items = items.filter((i) => i.itemType === "Bundle");
  }
  return { ok: true, items, nextPageCursor: data.nextPageCursor || "" };
}

// --- Outfit simpanan seorang pemain ----------------------------------------
// GET avatar.roblox.com/v1/users/{userId}/outfits?itemsPerPage=N&page=P
// Jawapan: { filteredCount, data: [{id, name, isEditable, outfitType}], total }
// Endpoint ini TIADA nextPageCursor — paginasi guna `page` (1, 2, 3...).
// `total` dihadkan 500 oleh Roblox.
async function getUserOutfits(userId, limit, page) {
  const params = new URLSearchParams();
  params.set("itemsPerPage", String(limit));
  params.set("page", String(page));
  const data = await throttled(() =>
    avatarGet("/v1/users/" + userId + "/outfits?" + params.toString())
  );
  const outfits = (data.data || []).map((d) => ({
    id: d.id,
    name: d.name || "Outfit",
  }));
  return {
    ok: true,
    outfits,
    total: typeof data.total === "number" ? data.total : outfits.length,
    page,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/health") {
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname === "/outfits") {
    const userId = url.searchParams.get("userId") || "";
    if (!/^\d+$/.test(userId)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ ok: false, error: "userId tidak sah — mesti nombor" }));
      return;
    }
    let limit = parseInt(url.searchParams.get("limit") || "25", 10);
    if (!Number.isFinite(limit)) limit = 25;
    limit = Math.min(100, Math.max(1, limit));
    let page = parseInt(url.searchParams.get("page") || "1", 10);
    if (!Number.isFinite(page)) page = 1;
    page = Math.max(1, page);
    const key = "outfits|" + userId + "|" + limit + "|" + page;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.time < CACHE_TTL_MS) {
      res.end(JSON.stringify(hit.data));
      return;
    }
    try {
      const result = await getUserOutfits(userId, limit, page);
      cache.set(key, { data: result, time: Date.now() });
      res.end(JSON.stringify(result));
    } catch (err) {
      console.error("outfits gagal:", err.message);
      res.statusCode = 502;
      res.end(JSON.stringify({ ok: false, error: "avatar.roblox.com gagal: " + err.message }));
    }
    return;
  }
  if (url.pathname !== "/catalog") {
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "endpoint tidak wujud" }));
    return;
  }
  const keyword = url.searchParams.get("keyword") || "";
  const category = url.searchParams.get("category") || "All";
  const cursor = url.searchParams.get("cursor") || "";
  const key = keyword + "|" + category + "|" + cursor;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.time < CACHE_TTL_MS) {
    res.end(JSON.stringify(hit.data));
    return;
  }
  try {
    const result = await searchCatalog(keyword, category, cursor);
    cache.set(key, { data: result, time: Date.now() });
    res.end(JSON.stringify(result));
  } catch (err) {
    console.error("search gagal:", err.message);
    res.statusCode = 502;
    res.end(JSON.stringify({ ok: false, error: "catalog.roblox.com gagal: " + err.message }));
  }
});

loadCategoryMap().then(() => {
  // Segar semula peta kategori setiap 6 jam
  setInterval(loadCategoryMap, 6 * 60 * 60 * 1000).unref?.();
  server.listen(PORT, () => console.log("Tiyaa catalog relay berjalan di port " + PORT));
});
