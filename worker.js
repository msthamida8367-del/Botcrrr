/**
 * mytinymoney — number list bot for Cloudflare Workers (FREE, no server).
 *
 * Features:
 *  - Pretty emoji menu: Get 5 / Get 10 / country filters / Help
 *  - 🇿🇦 / 🇲🇿 / 🌍 filters with ON ✅ / OFF ⬜ toggle — tap a country to turn
 *    it ON, tap it again to turn it OFF (back to All Ranges)
 *  - ➕ Add CC — send any country code (880, 27, 258...) and the bot lists
 *    numbers from that country; ➖ Clear Filter goes back to All
 *  - 🔥 Live Traffic — today's OTPs on your numbers, ranked by country +
 *    service, with a bar chart + earnings (your traffic only — iVAS doesn't
 *    share other users' data)
 *  - 🔍 Search — send 5+ digits (or /search 84) to find numbers containing them
 *  - 🎲 Random — one random number from your list (or from one country)
 *  - 📊 Stats — total numbers + per-country counts + favorites count
 *  - ⭐ Favorites — tap ⭐ on any number to save it, /favorites to see them
 *    (needs a free KV binding named FAVS — see Help; everything else works
 *    without it)
 *  - 📋 Copy All — all numbers in one code block, ready to paste anywhere
 *  - 🆕 New-number digest — every morning the bot tells you if new numbers
 *    appeared on iVAS (needs the FAVS KV binding + a cron trigger, see Help)
 *  - Numbers arrive 5 or 10 per message, each as a tap-to-copy button
 *  - Tap a number -> bot sends it alone in a code block (tap to copy)
 *  - Next / Refresh / Back to menu buttons, with "showing X–Y of Z"
 *  - Menu shows total numbers + per-country counts
 *  - OTP forwarding from iVAS is untouched — codes still arrive automatically
 *
 * Secrets (Cloudflare dashboard -> Settings -> Variables, NEVER in this file):
 *   BOT_TOKEN, IVAS_API_KEY
 * Optional: BATCH (default 5), RANGE_PREFIX (e.g. "+27")
 */

const IVAS_NUMBERS_URL = "https://www.ivasms.com/api/v1/numbers";
// ^ iVAS "My numbers" endpoint (portal -> Developer API -> API documentation).
// Change this one line only if your docs page shows a different path.

const IVAS_MESSAGES_URL = "https://www.ivasms.com/api/v1/messages";
// ^ iVAS message history — used for the 🔥 Live Traffic view (today's OTPs
// on YOUR numbers, grouped by country + service).

const RANGES = [
  { key: "ZA", label: "🇿🇦 South Africa", prefix: "+27" },
  { key: "MZ", label: "🇲🇿 Mozambique", prefix: "+258" },
];

const MAX_FAVS = 50;

function batchSize(env) {
  const n = parseInt(env.BATCH || "5", 10);
  return Number.isFinite(n) && n > 0 && n <= 10 ? n : 5;
}

function rangeLabel(prefix) {
  const r = RANGES.find((x) => x.prefix === prefix);
  if (r) return r.label;
  return prefix ? `📱 ${prefix}` : "🌍 All Ranges";
}

// "za" / "27" / "+27" / "880" -> "+27" / "+880"; "" -> ""
function toPrefix(code) {
  const c = String(code || "")
    .trim()
    .toLowerCase()
    .replace(/^\+/, "");
  if (!c) return "";
  if (c === "za" || c === "southafrica") return "+27";
  if (c === "mz" || c === "mozambique") return "+258";
  if (/^\d{1,4}$/.test(c)) return `+${c}`;
  return "";
}

async function tg(method, body, env) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json().catch(() => ({}));
}

async function fetchNumbers(env) {
  const res = await fetch(IVAS_NUMBERS_URL, {
    headers: { Authorization: `Bearer ${env.IVAS_API_KEY}` },
  });
  if (!res.ok) throw new Error(`iVAS API returned ${res.status}`);
  const data = await res.json();
  const items = Array.isArray(data) ? data : data.data || [];
  const out = [];
  for (const it of items) {
    if (typeof it === "string") out.push(it);
    else if (it && typeof it === "object") {
      const n = it.number || it.phone_number || it.msisdn || it.phone;
      if (n) out.push(String(n));
    }
  }
  const prefix = env.RANGE_PREFIX || "";
  return prefix ? out.filter((n) => n.startsWith(prefix)) : out;
}

// Escape text for Telegram's Markdown parse mode.
function esc(s) {
  return String(s || "").replace(/([_*`[\]])/g, "\\$1");
}

// Today's received SMS on YOUR numbers (for the 🔥 Live Traffic view).
// Dedupes across pages so a page param the API ignores can't double-count.
async function fetchMessages(env, maxPages = 3) {
  const today = new Date().toISOString().slice(0, 10); // UTC date
  const out = [];
  const seen = new Set();
  for (let page = 1; page <= maxPages; page++) {
    const url = `${IVAS_MESSAGES_URL}?per_page=200&start_date=${today}&page=${page}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${env.IVAS_API_KEY}` },
    });
    if (!res.ok) throw new Error(`iVAS API returned ${res.status}`);
    const data = await res.json();
    const items = Array.isArray(data) ? data : data.data || [];
    let added = 0;
    for (const it of items) {
      const key = `${it.received_at || ""}|${it.number || it.phone_number || ""}|${it.message || ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(it);
        added++;
      }
    }
    if (items.length < 200 || added === 0) break;
  }
  return out;
}

function countryOf(m) {
  const name = String(m.range_name || m.range || "").trim();
  const num = String(m.number || m.phone_number || m.msisdn || "");
  if (/south africa/i.test(name) || num.startsWith("+27")) return "🇿🇦 South Africa";
  if (/mozambique/i.test(name) || num.startsWith("+258")) return "🇲🇿 Mozambique";
  if (name) return `📱 ${name.slice(0, 24)}`;
  const pm = num.match(/^\+(\d{1,4})/);
  return pm ? `📱 +${pm[1]}` : "📱 Unknown";
}

function serviceOf(m) {
  const s = String(m.source || m.service || m.from || "").trim();
  return s || "❓ Unknown";
}

async function sendMessage(chatId, text, keyboard, env) {
  const body = { chat_id: chatId, text, parse_mode: "Markdown" };
  if (keyboard) body.reply_markup = keyboard;
  return tg("sendMessage", body, env);
}

// ---------- KV storage (optional — favorites + new-number digest) ----------
// Create once in the dashboard: Storage & Databases -> KV -> Create namespace
// "mytinymoney-favs", then Worker -> Settings -> Variables -> KV Namespace
// Bindings -> add binding FAVS -> that namespace -> Deploy.
// Without it, favorites + digest show a setup note; everything else works.

async function kvGet(env, key) {
  try {
    if (!env.FAVS) return null;
    return await env.FAVS.get(key);
  } catch (e) {
    return null;
  }
}

async function kvPut(env, key, value) {
  try {
    if (!env.FAVS) return false;
    await env.FAVS.put(key, value);
    return true;
  } catch (e) {
    return false;
  }
}

async function getFavs(env, chatId) {
  const raw = await kvGet(env, `fav:${chatId}`);
  try {
    const arr = JSON.parse(raw || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

async function saveFavs(env, chatId, arr) {
  return kvPut(env, `fav:${chatId}`, JSON.stringify(arr));
}

async function toggleFav(env, chatId, num) {
  if (!env.FAVS) return "⭐ Favorites need KV setup — see Help";
  const favs = await getFavs(env, chatId);
  const i = favs.indexOf(num);
  if (i >= 0) {
    favs.splice(i, 1);
    await saveFavs(env, chatId, favs);
    return "☆ Removed from favorites";
  }
  if (favs.length >= MAX_FAVS) return `⭐ Favorites full (${MAX_FAVS} max)`;
  favs.push(num);
  await saveFavs(env, chatId, favs);
  return "⭐ Added to favorites";
}

// ---------- Menu ----------

// Menu with CC on/off toggles. Tapping a country turns it ON (✅);
// tapping it again turns it OFF (back to All Ranges).
function menuKeyboard(filter) {
  const f = filter || "";
  const zaOn = f === "+27";
  const mzOn = f === "+258";
  const allOn = f === "";
  return {
    inline_keyboard: [
      [
        { text: "📱 Get 5 Numbers", callback_data: `nums:5:0:${f}` },
        { text: "🔟 Get 10 Numbers", callback_data: `nums:10:0:${f}` },
      ],
      [
        { text: `${zaOn ? "✅" : "⬜"} 🇿🇦 South Africa`, callback_data: `f:${zaOn ? "" : "+27"}` },
        { text: `${mzOn ? "✅" : "⬜"} 🇲🇿 Mozambique`, callback_data: `f:${mzOn ? "" : "+258"}` },
      ],
      [
        { text: `${allOn ? "✅" : "⬜"} 🌍 All Ranges`, callback_data: "f:" },
        { text: "➕ Add CC", callback_data: "addcc" },
      ],
      [
        { text: "🎲 Random", callback_data: `rnd:${f}` },
        { text: "📊 Stats", callback_data: "stats" },
      ],
      [
        { text: "🔥 Live Traffic", callback_data: "traffic" },
        { text: "🔍 Search", callback_data: "search" },
      ],
      [
        { text: "⭐ Favorites", callback_data: "favlist" },
        { text: "📋 Copy All", callback_data: `copyall:${f}` },
      ],
      [
        { text: "➖ Clear Filter", callback_data: "f:" },
        { text: "ℹ️ Help", callback_data: "help" },
      ],
    ],
  };
}

async function sendMenu(chatId, env, filter = "") {
  let stats = "";
  try {
    const numbers = await fetchNumbers(env);
    const za = numbers.filter((n) => n.startsWith("+27")).length;
    const mz = numbers.filter((n) => n.startsWith("+258")).length;
    const other = numbers.length - za - mz;
    stats =
      `\n\n📊 Total: *${numbers.length}* numbers` +
      `\n🇿🇦 South Africa: ${za} • 🇲🇿 Mozambique: ${mz}` +
      (other ? ` • 📱 Other: ${other}` : "");
  } catch (e) {
    stats = "";
  }
  const text =
    `👋 *mytinymoney* — your numbers 📱\n` +
    `🔎 Filter: *${rangeLabel(filter)}*${stats}\n\n` +
    `Pick what you need — OTP codes still arrive here automatically from iVAS. ✨`;
  await sendMessage(chatId, text, menuKeyboard(filter), env);
}

// ---------- Number lists ----------

function numbersKeyboard(picked, start, total, batch, prefix) {
  const rows = picked.map((n) => [
    { text: `📋 ${n}`, callback_data: `num:${n}` },
    { text: "⭐", callback_data: `fav:${n}` },
  ]);
  // Quick CC switcher — jump straight to another country, no menu needed.
  rows.push([
    { text: "🇿🇦 +27", callback_data: `nums:${batch}:0:+27` },
    { text: "🇲🇿 +258", callback_data: `nums:${batch}:0:+258` },
    { text: "🌍 All", callback_data: `nums:${batch}:0:` },
    { text: "➕ CC", callback_data: "addcc" },
  ]);
  const nav = [{ text: "🔙 Menu", callback_data: `menu:${prefix}` }];
  nav.push({ text: "🔄 Refresh", callback_data: `nums:${batch}:${start}:${prefix}` });
  if (total > batch) nav.push({ text: "Next ➡️", callback_data: `nums:${batch}:${start + batch}:${prefix}` });
  rows.push(nav);
  return { inline_keyboard: rows };
}

async function sendBatch(chatId, batch, offset, prefix, env) {
  let numbers;
  try {
    numbers = await fetchNumbers(env);
  } catch (e) {
    await sendMessage(
      chatId,
      `⚠️ Could not load numbers from iVAS.\nCheck your API key and the numbers endpoint.\n\`${e.message}\``,
      menuKeyboard(prefix),
      env
    );
    return;
  }
  if (prefix) numbers = numbers.filter((n) => n.startsWith(prefix));
  if (!numbers.length) {
    await sendMessage(
      chatId,
      prefix
        ? `😕 No numbers in ${rangeLabel(prefix)} yet.\nAdd numbers from that range in the iVAS portal first.`
        : "😕 No numbers found on your iVAS account yet.\nAdd numbers from a range in the iVAS portal first.",
      menuKeyboard(prefix),
      env
    );
    return;
  }
  const total = numbers.length;
  const start = ((offset % total) + total) % total;
  const picked = [];
  for (let i = 0; i < Math.min(batch, total); i++) picked.push(numbers[(start + i) % total]);
  const lines = picked.map((n) => `\`${n}\``).join("\n");
  const text =
    `📱 *${rangeLabel(prefix)}* — showing ${start + 1}–${start + picked.length} of ${total}\n${lines}\n\n👆 Tap a number to copy it, ⭐ to save it.`;
  await sendMessage(chatId, text, numbersKeyboard(picked, start, total, batch, prefix), env);
}

async function sendAddCC(chatId, env) {
  const text =
    "➕ *Add a country code*\n\n" +
    "Just send the code — digits only, e.g.:\n" +
    "• `880` — Bangladesh 🇧🇩\n" +
    "• `27` — South Africa 🇿🇦\n" +
    "• `258` — Mozambique 🇲🇿\n\n" +
    "The bot will list numbers from that country. Tap 🔙 Menu to go back.";
  await sendMessage(chatId, text, menuKeyboard(""), env);
}

async function sendHelp(chatId, env) {
  const text =
    "ℹ️ *How this bot works*\n\n" +
    "• 📱 *Get Numbers* — sends your iVAS numbers, 5 or 10 at a time.\n" +
    "• 👆 Tap any number button — the bot sends it alone, tap it to copy, then paste it in the app.\n" +
    "• *Next* — shows the next batch. *Refresh* — reloads the same batch.\n" +
    "• ✅⬜ *Country filters* — tap 🇿🇦 / 🇲🇿 to turn a country ON, tap again to turn it OFF (back to All).\n" +
    "• ➕ *Add CC* — send any country code (`880`, `27`, `258`…) to list numbers from that country.\n" +
    "• 🔍 *Search* — send 5+ digits (e.g. `84123`) to find numbers containing them, or /search 84.\n" +
    "• 🔥 *Live Traffic* — today's OTPs on your numbers, ranked by country + service, with earnings.\n" +
    "• 🎲 *Random* — one random number from your list.\n" +
    "• 📊 *Stats* — totals per country + favorites count.\n" +
    "• ⭐ *Favorites* — tap ⭐ on any number to save it, /favorites to see them.\n" +
    "• 📋 *Copy All* — all numbers in one block, ready to paste anywhere.\n" +
    "• ➖ *Clear Filter* — back to All Ranges.\n" +
    "• OTP codes arrive here automatically from iVAS — you don't need to do anything.\n\n" +
    "Commands: /numbers · /numbers 10 · /numbers za · /numbers 880 · /search 84 · /random · /stats · /traffic · /favorites\n\n" +
    "⭐🆕 *Favorites + morning new-number alert need one free setup:* Cloudflare dashboard → Storage & Databases → KV → Create namespace `mytinymoney-favs` → your Worker → Settings → Variables → KV Namespace Bindings → add binding `FAVS` → pick that namespace → Deploy. For the morning alert also add a cron trigger (Settings → Triggers → Cron Triggers → `0 2 * * *`). Without this, everything else still works.";
  await sendMessage(chatId, text, menuKeyboard(""), env);
}

// ---------- Cool features ----------

async function sendRandom(chatId, prefix, env) {
  let numbers;
  try {
    numbers = await fetchNumbers(env);
  } catch (e) {
    await sendMessage(chatId, `⚠️ Could not load numbers from iVAS.\n\`${e.message}\``, menuKeyboard(prefix), env);
    return;
  }
  if (prefix) numbers = numbers.filter((n) => n.startsWith(prefix));
  if (!numbers.length) {
    await sendMessage(
      chatId,
      prefix ? `😕 No numbers in ${rangeLabel(prefix)} yet.` : "😕 No numbers found on your iVAS account yet.",
      menuKeyboard(prefix),
      env
    );
    return;
  }
  const n = numbers[Math.floor(Math.random() * numbers.length)];
  const text = `🎲 *Random pick* — ${rangeLabel(prefix)}\n\`${n}\`\n\n👆 Tap it to copy.`;
  const kb = {
    inline_keyboard: [
      [
        { text: "⭐ Favorite", callback_data: `fav:${n}` },
        { text: "🎲 Another", callback_data: `rnd:${prefix}` },
      ],
      [{ text: "🔙 Menu", callback_data: `menu:${prefix}` }],
    ],
  };
  await sendMessage(chatId, text, kb, env);
}

async function sendStats(chatId, env) {
  let numbers;
  try {
    numbers = await fetchNumbers(env);
  } catch (e) {
    await sendMessage(chatId, `⚠️ Could not load numbers from iVAS.\n\`${e.message}\``, menuKeyboard(""), env);
    return;
  }
  const za = numbers.filter((n) => n.startsWith("+27")).length;
  const mz = numbers.filter((n) => n.startsWith("+258")).length;
  const other = numbers.length - za - mz;
  const favs = await getFavs(env, chatId);
  const text =
    `📊 *Your numbers — stats*\n\n` +
    `📱 Total: *${numbers.length}*\n` +
    `🇿🇦 South Africa (+27): ${za}\n` +
    `🇲🇿 Mozambique (+258): ${mz}\n` +
    `📱 Other countries: ${other}\n` +
    `⭐ Favorites: ${favs.length}\n` +
    `🔎 Filter: ${rangeLabel("")}`;
  await sendMessage(chatId, text, menuKeyboard(""), env);
}

async function sendFavs(chatId, env) {
  if (!env.FAVS) {
    await sendMessage(
      chatId,
      "⭐ *Favorites need one small setup first:*\n\nCloudflare dashboard → Storage & Databases → KV → Create namespace `mytinymoney-favs` → your Worker → Settings → Variables → KV Namespace Bindings → add binding `FAVS` → pick that namespace → Deploy.\n\nUntil then, everything else in the bot works normally.",
      menuKeyboard(""),
      env
    );
    return;
  }
  const favs = await getFavs(env, chatId);
  if (!favs.length) {
    await sendMessage(
      chatId,
      "⭐ *No favorites yet.*\n\nTap the ⭐ button next to any number to save it here.",
      menuKeyboard(""),
      env
    );
    return;
  }
  const rows = favs.map((n) => [
    { text: `📋 ${n}`, callback_data: `num:${n}` },
    { text: "❌", callback_data: `unfav:${n}` },
  ]);
  rows.push([{ text: "🔙 Menu", callback_data: "menu:" }]);
  const text = `⭐ *Favorites* — ${favs.length} number${favs.length === 1 ? "" : "s"}\n` + favs.map((n) => `\`${n}\``).join("\n");
  await sendMessage(chatId, text, { inline_keyboard: rows }, env);
}

async function sendCopyAll(chatId, prefix, env) {
  let numbers;
  try {
    numbers = await fetchNumbers(env);
  } catch (e) {
    await sendMessage(chatId, `⚠️ Could not load numbers from iVAS.\n\`${e.message}\``, menuKeyboard(prefix), env);
    return;
  }
  if (prefix) numbers = numbers.filter((n) => n.startsWith(prefix));
  if (!numbers.length) {
    await sendMessage(
      chatId,
      prefix ? `😕 No numbers in ${rangeLabel(prefix)} yet.` : "😕 No numbers found on your iVAS account yet.",
      menuKeyboard(prefix),
      env
    );
    return;
  }
  const chunk = 80;
  for (let i = 0; i < numbers.length; i += chunk) {
    const part = numbers.slice(i, i + chunk);
    const last = i + chunk >= numbers.length;
    const text =
      `📋 *${rangeLabel(prefix)}* — all ${numbers.length} numbers (part ${i / chunk + 1})\n` +
      "```\n" +
      part.join("\n") +
      "\n```";
    await sendMessage(chatId, text, last ? menuKeyboard(prefix) : null, env);
  }
}

async function sendSearch(chatId, query, env) {
  const q = String(query || "").replace(/^\+/, "");
  if (!/^\d+$/.test(q)) {
    await sendMessage(chatId, "🔍 Send digits to search — e.g. `84123` or /search 84.", menuKeyboard(""), env);
    return;
  }
  let numbers;
  try {
    numbers = await fetchNumbers(env);
  } catch (e) {
    await sendMessage(chatId, `⚠️ Could not load numbers from iVAS.\n\`${e.message}\``, menuKeyboard(""), env);
    return;
  }
  const hits = numbers.filter((n) => n.replace(/^\+/, "").includes(q));
  if (!hits.length) {
    await sendMessage(chatId, `🔍 No numbers containing \`${q}\` found.`, menuKeyboard(""), env);
    return;
  }
  const picked = hits.slice(0, 10);
  const rows = picked.map((n) => [
    { text: `📋 ${n}`, callback_data: `num:${n}` },
    { text: "⭐", callback_data: `fav:${n}` },
  ]);
  rows.push([{ text: "🔙 Menu", callback_data: "menu:" }]);
  const text =
    `🔍 *Search: ${q}* — ${hits.length} match${hits.length === 1 ? "" : "es"}${hits.length > 10 ? " (showing first 10)" : ""}\n` +
    picked.map((n) => `\`${n}\``).join("\n");
  await sendMessage(chatId, text, { inline_keyboard: rows }, env);
}

async function sendSearchPrompt(chatId, env) {
  const text =
    "🔍 *Search numbers*\n\n" +
    "Send any digits — e.g. `84123` — and I'll find numbers containing them.\n" +
    "Or use /search 84.";
  await sendMessage(chatId, text, menuKeyboard(""), env);
}

// 🔥 Live Traffic — today's OTPs on YOUR numbers, ranked by country + service.
// iVAS only shares your own account's messages, so this is your traffic,
// not iVAS-global demand — but it shows exactly which of your ranges and
// services earn the most right now.
async function sendTraffic(chatId, env) {
  let msgs;
  try {
    msgs = await fetchMessages(env);
  } catch (e) {
    await sendMessage(chatId, `⚠️ Could not load messages from iVAS.\n\`${e.message}\``, menuKeyboard(""), env);
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  if (!msgs.length) {
    await sendMessage(
      chatId,
      `🔥 *Live traffic — today (${today})*\n\n😕 No OTPs received yet today on your numbers.`,
      menuKeyboard(""),
      env
    );
    return;
  }
  const byCountry = {};
  const byService = {};
  let earn = 0;
  let currency = "";
  for (const m of msgs) {
    const c = countryOf(m);
    const s = serviceOf(m);
    byCountry[c] = (byCountry[c] || 0) + 1;
    byService[s] = (byService[s] || 0) + 1;
    const r = parseFloat(m.rate);
    if (Number.isFinite(r)) earn += r;
    if (!currency && m.currency) currency = String(m.currency);
  }
  const top = (obj, n) =>
    Object.entries(obj)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n);
  const bar = (count, max) => "█".repeat(Math.max(1, Math.round((count / max) * 10)));
  const cTop = top(byCountry, 5);
  const sTop = top(byService, 5);
  const cMax = cTop.length ? cTop[0][1] : 1;
  const sMax = sTop.length ? sTop[0][1] : 1;
  let text = `🔥 *Live traffic — today (${today})*\n\n📩 Total OTPs: *${msgs.length}*`;
  if (earn) text += ` • 💰 Earned: ${esc(currency || "$")}${earn.toFixed(2)}`;
  text += `\n\n*🌍 By country:*\n`;
  for (const [label, count] of cTop) text += `${bar(count, cMax)} ${esc(label)} — ${count}\n`;
  text += `\n*📲 By service:*\n`;
  for (const [label, count] of sTop) text += `${bar(count, sMax)} ${esc(label)} — ${count}\n`;
  text += `\n_Your numbers only — iVAS doesn't share other users' traffic._`;
  const kb = {
    inline_keyboard: [
      [
        { text: "🔄 Refresh", callback_data: "traffic" },
        { text: "🔙 Menu", callback_data: "menu:" },
      ],
    ],
  };
  await sendMessage(chatId, text, kb, env);
}

// Morning digest (cron trigger): tells you when new numbers appear on iVAS.
async function runDigest(env) {
  try {
    if (!env.FAVS) return;
    const chatId = await env.FAVS.get("chatid");
    if (!chatId) return;
    const numbers = await fetchNumbers(env);
    const seen = JSON.parse((await env.FAVS.get("seen")) || "[]");
    const fresh = numbers.filter((n) => !seen.includes(n));
    await env.FAVS.put("seen", JSON.stringify(numbers));
    if (!fresh.length) return;
    const shown = fresh.slice(0, 10);
    const text =
      `🆕 *New numbers on iVAS!* (${fresh.length})\n` +
      shown.map((n) => `\`${n}\``).join("\n") +
      (fresh.length > 10 ? `\n…and ${fresh.length - 10} more` : "") +
      `\n\nSend /numbers to see them all.`;
    await sendMessage(chatId, text, menuKeyboard(""), env);
  } catch (e) {
    // stay silent — a missed digest is not worth an error message
  }
}

// ---------- Update handler ----------

async function handleUpdate(update, env) {
  const msg = update.message;
  const cb = update.callback_query;

  if (msg && msg.text) {
    const chatId = msg.chat.id;
    const text = msg.text.trim();
    const parts = text.split(/\s+/);
    const cmd = parts[0];
    if (cmd === "/start") {
      await sendMenu(chatId, env, "");
      await kvPut(env, "chatid", String(chatId)); // for the morning digest
    } else if (cmd === "/menu") await sendMenu(chatId, env, "");
    else if (cmd === "/help") await sendHelp(chatId, env);
    else if (cmd === "/stats") await sendStats(chatId, env);
    else if (cmd === "/traffic") await sendTraffic(chatId, env);
    else if (cmd === "/favorites") await sendFavs(chatId, env);
    else if (cmd === "/random") {
      await sendRandom(chatId, parts[1] ? toPrefix(parts[1]) : env.RANGE_PREFIX || "", env);
    } else if (cmd === "/search") {
      if (parts[1]) await sendSearch(chatId, parts[1], env);
      else await sendMessage(chatId, "🔍 Send digits to search — e.g. /search 84.", menuKeyboard(""), env);
    } else if (cmd === "/numbers") {
      let batch = batchSize(env);
      let prefix = env.RANGE_PREFIX || "";
      if (parts[1]) {
        const n = parseInt(parts[1], 10);
        if (Number.isFinite(n) && n >= 1 && n <= 10) batch = n;
        else prefix = toPrefix(parts[1]);
      }
      if (parts[2]) prefix = toPrefix(parts[2]);
      await sendBatch(chatId, batch, 0, prefix, env);
    } else if (/^\+?\d{2,4}$/.test(text)) {
      // Bare country code, e.g. "880" or "+27" — list numbers from that country.
      await sendBatch(chatId, batchSize(env), 0, `+${text.replace(/^\+/, "")}`, env);
    } else if (/^\+?\d{5,}$/.test(text)) {
      // 5+ digits — search numbers containing them.
      await sendSearch(chatId, text, env);
    } else await sendMenu(chatId, env, "");
  }

  if (cb) {
    const chatId = cb.message.chat.id;
    const data = cb.data || "";
    if (data.startsWith("fav:")) {
      const toast = await toggleFav(env, chatId, data.slice(4));
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: toast }, env);
      return;
    }
    if (data.startsWith("unfav:")) {
      await toggleFav(env, chatId, data.slice(6));
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "❌ Removed from favorites" }, env);
      await sendFavs(chatId, env);
      return;
    }
    await tg("answerCallbackQuery", { callback_query_id: cb.id }, env);
    if (data === "menu" || data.startsWith("menu:")) {
      await sendMenu(chatId, env, data.startsWith("menu:") ? data.slice(5) : "");
    } else if (data === "help") await sendHelp(chatId, env);
    else if (data === "addcc") await sendAddCC(chatId, env);
    else if (data === "traffic") await sendTraffic(chatId, env);
    else if (data === "search") await sendSearchPrompt(chatId, env);
    else if (data === "stats") await sendStats(chatId, env);
    else if (data === "favlist") await sendFavs(chatId, env);
    else if (data.startsWith("rnd:")) await sendRandom(chatId, data.slice(4), env);
    else if (data.startsWith("copyall:")) await sendCopyAll(chatId, data.slice(8), env);
    else if (data.startsWith("f:")) {
      // CC toggle — re-render the menu with the new filter state.
      await sendMenu(chatId, env, data.slice(2));
    } else if (data === "get_numbers") {
      await sendBatch(chatId, batchSize(env), 0, env.RANGE_PREFIX || "", env);
    } else if (data.startsWith("nums:")) {
      const [, b, o, p] = data.split(":");
      await sendBatch(chatId, parseInt(b, 10) || 5, parseInt(o, 10) || 0, p || "", env);
    } else if (data.startsWith("num:")) {
      await sendMessage(chatId, `\`${data.slice(4)}\`\n\n👆 Tap it to copy, then paste it in the app.`, null, env);
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Open https://<your-worker>/setup in a browser to set the webhook —
    // no token link needed, the Worker registers its own URL.
    if (url.pathname === "/setup") {
      const result = await tg("setWebhook", { url: url.origin, drop_pending_updates: true }, env);
      return new Response(JSON.stringify(result, null, 2), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (request.method !== "POST") {
      return new Response("mytinymoney bot is running. Open /setup to connect it to Telegram.", {
        status: 200,
      });
    }
    try {
      const update = await request.json();
      ctx.waitUntil(handleUpdate(update, env));
    } catch (e) {
      // ignore malformed updates
    }
    return new Response("OK", { status: 200 });
  },

  // Morning new-number digest — needs a cron trigger in the dashboard:
  // Worker -> Settings -> Triggers -> Cron Triggers -> Add -> "0 2 * * *"
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDigest(env));
  },
};
