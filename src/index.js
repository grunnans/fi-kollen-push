import { buildPushPayload } from "@block65/webcrypto-web-push";

const APP_ORIGIN = "https://bucolic-liger-cc9e73.netlify.app";
const VAPID_SUBJECT = APP_ORIGIN;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": APP_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json",
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders(),
  });
}

async function subscriptionId(endpoint) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(endpoint)
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function isLastWeekdayInStockholm() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const year = get("year");
  const month = Number(get("month"));
  const day = get("day");

  const next = new Date(Date.UTC(year, month - 1, day));
  do {
    next.setUTCDate(next.getUTCDate() + 1);
  } while (next.getUTCDay() === 0 || next.getUTCDay() === 6);

  return next.getUTCMonth() + 1 !== month;
}

export default {
  async fetch(request, env) {
    const headers = corsHeaders();

    if (request.headers.get("Origin") !== APP_ORIGIN) {
      return new Response("Origin not allowed", { status: 403 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { headers });
    }

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({ status: "FI-kollen push is running" });
    }

    if (request.method === "POST" && url.pathname === "/subscribe") {
      let subscription;

      try {
        subscription = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      if (
        !subscription?.endpoint?.startsWith("https://") ||
        !subscription?.keys?.p256dh ||
        !subscription?.keys?.auth
      ) {
        return json({ error: "Invalid push subscription" }, 400);
      }

      const id = await subscriptionId(subscription.endpoint);
      await env.KV.put(`subscription:${id}`, JSON.stringify(subscription));

      return json({ success: true });
    }

    if (request.method === "DELETE" && url.pathname === "/unsubscribe") {
      let body;

      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      if (!body?.endpoint) {
        return json({ error: "Missing endpoint" }, 400);
      }

      const id = await subscriptionId(body.endpoint);
      await env.KV.delete(`subscription:${id}`);

      return json({ success: true });
    }

    return json({ error: "Not found" }, 404);
  },

  async scheduled(controller, env, ctx) {
    if (!isLastWeekdayInStockholm()) return;

    let cursor;

    do {
      const page = await env.KV.list({
        prefix: "subscription:",
        cursor,
        limit: 100,
      });

      for (const key of page.keys) {
        ctx.waitUntil(
          (async () => {
            const stored = await env.KV.get(key.name);
            if (!stored) return;

            const subscription = JSON.parse(stored);

            try {
              const payload = await buildPushPayload(
                {
                  data: {
                    title: "FI-kollen",
                    body: "Dags att gå igenom FI-kollen och registrera eventuella samtal i Lotsen.",
                    url: APP_ORIGIN,
                  },
                  options: { ttl: 86400 },
                },
                subscription,
                {
                  subject: VAPID_SUBJECT,
                  publicKey: env.VAPID_PUBLIC_KEY,
                  privateKey: env.VAPID_PRIVATE_JWK,
                }
              );

              const response = await fetch(subscription.endpoint, payload);

              if (response.status === 404 || response.status === 410) {
                await env.KV.delete(key.name);
              } else if (!response.ok) {
                console.error("Push failed:", response.status);
              }
            } catch (error) {
              console.error("Push error:", error);
            }
          })()
        );
      }

      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  },
};
