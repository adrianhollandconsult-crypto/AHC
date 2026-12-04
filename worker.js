/**
 * Adrian Holland Consult — Cloudflare Worker Gateway
 * Primește cererile POST de pe site (GitHub Pages), validează cheia secretă opțională,
 * trimite ancheta completă + pozele direct pe Telegram și forwardează datele către Google Sheets.
 *
 * Variabile secrete (Cloudflare Worker -> Settings -> Variables and Secrets):
 * - BOT_TOKEN      (obligatoriu pentru Telegram)
 * - CHAT_ID        (obligatoriu pentru Telegram)
 * - SHEET_URL      (opțional — URL-ul /exec din Google Apps Script pentru Google Sheets)
 * - WEBHOOK_SECRET (opțional — cheie secretă partajată cu index.html)
 */

const MAX_BODY_CHARS = 9000000;
const MAX_TEXT_CHARS = 8000;
const MAX_PHOTOS = 6;
const MAX_SINGLE_PHOTO_CHARS = 1500000;

export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "Metoda permisă este POST" }, 405, corsHeaders);
    }

    try {
      const rawText = await request.text();
      if (!rawText || rawText.length > MAX_BODY_CHARS) {
        return jsonResponse({ ok: false, error: "Payload prea mare sau gol" }, 400, corsHeaders);
      }

      let payload;
      try {
        payload = JSON.parse(rawText);
      } catch (_) {
        return jsonResponse({ ok: false, error: "JSON invalid" }, 400, corsHeaders);
      }

      if (!payload || typeof payload !== "object") {
        return jsonResponse({ ok: false, error: "Structură de date invalidă" }, 400, corsHeaders);
      }

      // Verificarea cheii secrete dacă WEBHOOK_SECRET este configurat în Cloudflare
      const expectedSecret = String(env.WEBHOOK_SECRET || "").trim();
      const providedSecret = String(payload.secret || "").trim();
      if (expectedSecret && providedSecret !== expectedSecret) {
        return jsonResponse({ ok: false, error: "Cheie secretă invalidă" }, 401, corsHeaders);
      }

      const eventType = String(payload.eventType || "application").trim().toLowerCase();
      const name = cleanText(payload.name, 160);
      const phone = cleanText(payload.phone, 60);
      const city = cleanText(payload.city, 180);
      const email = cleanText(payload.email, 180);
      const domains = Array.isArray(payload.domains)
        ? payload.domains.slice(0, 20).map((d) => cleanText(d, 100)).filter(Boolean)
        : String(payload.domains || "").split(",").map((d) => cleanText(d, 100)).filter(Boolean);
      const domainsText = domains.join(", ");
      const fullText = cleanText(payload.fullText || payload.summary || "", MAX_TEXT_CHARS);

      const rawPhotos = Array.isArray(payload.photos) ? payload.photos.slice(0, MAX_PHOTOS) : [];
      const validPhotos = rawPhotos.filter(
        (ph) =>
          ph &&
          typeof ph === "object" &&
          typeof ph.dataUrl === "string" &&
          ph.dataUrl.startsWith("data:image/") &&
          ph.dataUrl.length <= MAX_SINGLE_PHOTO_CHARS
      );

      const results = {
        telegramSent: false,
        telegramPhotosSent: 0,
        sheetsForwarded: false
      };

      // 1. Trimitem notificarea pe Telegram (doar pentru aplicări sau dacă se cere explicit)
      if (eventType !== "pageview" && env.BOT_TOKEN && env.CHAT_ID) {
        const tgMessage = buildTelegramMessage({
          name,
          phone,
          city,
          email,
          domainsText,
          fullText,
          photoCount: validPhotos.length
        });

        const msgResp = await sendTelegramText(env.BOT_TOKEN, env.CHAT_ID, tgMessage);
        results.telegramSent = msgResp.ok;

        // Trimitem și pozele atașate direct pe Telegram
        for (let i = 0; i < validPhotos.length; i++) {
          const ph = validPhotos[i];
          const caption = cleanText(ph.title || ph.name || `Poză ${i + 1}`, 200);
          const photoSent = await sendTelegramPhotoFromDataUrl(env.BOT_TOKEN, env.CHAT_ID, ph.dataUrl, caption);
          if (photoSent) {
            results.telegramPhotosSent++;
          }
        }
      }

      // 2. Forwardăm datele către Google Sheets (dacă SHEET_URL este setat în Cloudflare)
      if (env.SHEET_URL) {
        try {
          const sheetResp = await fetch(String(env.SHEET_URL).trim(), {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({
              secret: expectedSecret,
              eventType,
              name,
              phone,
              city,
              email,
              domains,
              summary: fullText,
              fullText,
              photos: validPhotos
            })
          });
          results.sheetsForwarded = sheetResp.ok || sheetResp.status === 302;
        } catch (_) {
          results.sheetsForwarded = false;
        }
      }

      return jsonResponse({ ok: true, results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse(
        { ok: false, error: err && err.message ? err.message : "Eroare internă Worker" },
        500,
        corsHeaders
      );
    }
  }
};

function cleanText(val, maxLen) {
  let str = String(val == null ? "" : val).replace(/\u0000/g, "").trim();
  if (maxLen && str.length > maxLen) {
    str = str.slice(0, maxLen) + "...";
  }
  return str;
}

function buildTelegramMessage({ name, phone, city, email, domainsText, fullText, photoCount }) {
  let text =
    "📩 Aplicare nouă — Adrian Holland Consult\n" +
    "👤 Nume: " + (name || "-") + "\n" +
    "📞 Telefon: " + (phone || "-") + "\n" +
    "📍 Oraș: " + (city || "-") + "\n" +
    (email ? "✉️ Email: " + email + "\n" : "") +
    "💼 Domenii: " + (domainsText || "-") + "\n" +
    "🖼 Poze atașate: " + photoCount + "\n\n" +
    (fullText || "");

  if (text.length > 4000) {
    text = text.slice(0, 3990) + "\n...";
  }
  return text;
}

async function sendTelegramText(botToken, chatId, text) {
  const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text
    })
  });
  return { ok: resp.ok };
}

async function sendTelegramPhotoFromDataUrl(botToken, chatId, dataUrl, caption) {
  try {
    const commaIdx = dataUrl.indexOf(",");
    if (commaIdx === -1) return false;

    const meta = dataUrl.slice(5, commaIdx);
    const mimeType = meta.split(";")[0] || "image/jpeg";
    const ext = mimeType.includes("png") ? "png" : mimeType.includes("webp") ? "webp" : "jpg";
    const base64 = dataUrl.slice(commaIdx + 1);

    const binaryStr = atob(base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }

    const formData = new FormData();
    formData.append("chat_id", String(chatId));
    formData.append("caption", caption || "Poză candidat");
    formData.append("photo", new Blob([bytes], { type: mimeType }), `poza.${ext}`);

    const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
      method: "POST",
      body: formData
    });
    return resp.ok;
  } catch (_) {
    return false;
  }
}

function jsonResponse(obj, status, extraHeaders) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({ "Content-Type": "application/json;charset=utf-8" }, extraHeaders || {})
  });
}
