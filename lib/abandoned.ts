/**
 * Abandoned cart / abandoned checkout → Pinggo webhook automations.
 * ─────────────────────────────────────────────────────────────────
 * Run by /api/cron/abandoned every ~15 min (any scheduler). Sends one POST per
 * cart / checkout to the Pinggo webhook URLs once it has been idle for
 * ABANDONED_AFTER_MINUTES (default 60), whether or not the customer is still
 * on the site. Nothing is posted without a valid WhatsApp number.
 *
 * Tracking (Shopify can't list carts): when a known customer changes their
 * cart we save it on their Shopify customer — metafield senz8_cart.pending +
 * tag "cart-pending". Starting checkout marks it checkoutStartedAt instead of
 * dropping it, so someone who opens checkout and leaves at once (before
 * Shopify records an abandoned checkout) is still caught.
 *
 * Each run:
 *   1. Shopify abandoned checkouts (richest data: shipping, tax, discounts)
 *      → checkout webhook.
 *   2. Tracked carts: no order since the last activity and idle long enough →
 *      checkout webhook if checkout was started, else cart webhook.
 *   One checkout message per number per 24 h, whichever path found it.
 *
 * Safety: a lock (shop metafield, optimistic compareDigest) lets only one run
 * work at a time; every send is recorded immediately, so a crash mid-run never
 * leads to a re-send.
 *
 * Env:
 *   PINGGO_ABANDONED_CART_WEBHOOK_URL
 *   PINGGO_ABANDONED_CHECKOUT_WEBHOOK_URL
 *   CRON_SECRET                 required by /api/cron/abandoned
 *   ABANDONED_AFTER_MINUTES     default 60
 *   SITE_URL                    default https://www.senz8.in
 *   PHONE_LOGIN_EMAIL_DOMAIN    placeholder email domain (sent as blank email)
 * Admin API scopes: read_customers, write_customers, read_orders (+ the
 * manage_abandoned_checkouts permission and protected customer data access).
 */

import { randomUUID } from "crypto";
import { adminFetch } from "@/lib/admin/shopify-admin";
import { shopifyFetch } from "@/lib/shopify/client";

const NS = "senz8_cart";
const PENDING_KEY = "pending";
const NOTIFIED_KEY = "notified";
const LOCK_KEY = "job_lock";
const TAG = "cart-pending";

const LOCK_TTL_MS = 10 * 60_000;
const SAME_NUMBER_WINDOW_MS = 24 * 3_600_000;
const NOTIFIED_KEEP_MS = 14 * 86_400_000;

const afterMs = () => Number(process.env.ABANDONED_AFTER_MINUTES || 60) * 60_000;
const siteUrl = () => (process.env.SITE_URL || "https://www.senz8.in").replace(/\/$/, "");
const placeholderDomain = () => (process.env.PHONE_LOGIN_EMAIL_DOMAIN || "wa.senz8.in").toLowerCase();

// ─── Phone ───────────────────────────────────────────────────────────────────
/** Any phone format → "919876543210", or null if it isn't a valid Indian mobile. */
export function normalizeMobile(raw: string | null | undefined): string | null {
    let d = (raw ?? "").replace(/\D/g, "");
    if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
    if (d.length === 10) d = "91" + d;
    return /^91[6-9]\d{9}$/.test(d) ? d : null;
}

// ─── Payload (what Pinggo receives) ──────────────────────────────────────────
export interface AbandonedItem {
    name: string;            // product title
    variant: string;         // "50ml" ("" when the product has no variants)
    quantity: number;
    unit_price: number;
    line_total: number;
    image: string;           // product image URL ("" if none)
    product_url: string;
}

export interface AbandonedPayload {
    event: "abandoned_cart" | "abandoned_checkout";
    id: string;
    phone: string;           // 919876543210 (country code, no +)
    phone_e164: string;      // +919876543210
    customer_name: string;   // "Aryan Sharma", or "Customer" when unknown
    first_name: string;      // "Aryan", or "Customer" when unknown
    last_name: string;
    email: string;           // "" when unknown
    items: AbandonedItem[];
    items_text: string;      // ready-made multi-line list for the message
    product_names: string;   // "Oud Noir, Velvet Rose"
    product_count: number;   // distinct lines
    total_items: number;     // sum of quantities
    subtotal: number;
    total: number;
    currency: string;
    total_formatted: string; // "₹4,998"
    checkout_url: string;
    last_activity_at: string;
    minutes_idle: number;
}

type PayloadInput = {
    event: AbandonedPayload["event"];
    id: string;
    phone: string;
    firstName: string | null | undefined;
    lastName: string | null | undefined;
    email: string | null | undefined;
    items: AbandonedItem[];
    subtotal: number;
    total: number;
    currency: string;
    checkoutUrl: string;
    lastActivityAt: string;
};

const money = (n: number, currency: string) =>
    currency === "INR"
        ? `₹${Math.round(n).toLocaleString("en-IN")}`
        : new Intl.NumberFormat("en-IN", { style: "currency", currency }).format(n);

const cleanVariant = (v: string | null | undefined) => (!v || v === "Default Title" ? "" : v);

function buildPayload(i: PayloadInput): AbandonedPayload {
    const first = (i.firstName ?? "").trim();
    const last = (i.lastName ?? "").trim();
    const email = (i.email ?? "").trim();
    const isPlaceholder = email.toLowerCase().endsWith(`@${placeholderDomain()}`);
    return {
        event: i.event,
        id: i.id,
        phone: i.phone,
        phone_e164: `+${i.phone}`,
        customer_name: [first, last].filter(Boolean).join(" ") || "Customer",
        first_name: first || "Customer",
        last_name: last,
        email: isPlaceholder ? "" : email,
        items: i.items,
        items_text: i.items
            .map(it => `• ${it.name}${it.variant ? ` (${it.variant})` : ""} × ${it.quantity} — ${money(it.line_total, i.currency)}`)
            .join("\n"),
        product_names: i.items.map(it => it.name).join(", "),
        product_count: i.items.length,
        total_items: i.items.reduce((s, it) => s + it.quantity, 0),
        subtotal: i.subtotal,
        total: i.total,
        currency: i.currency,
        total_formatted: money(i.total, i.currency),
        checkout_url: i.checkoutUrl,
        last_activity_at: i.lastActivityAt,
        minutes_idle: Math.round((Date.now() - Date.parse(i.lastActivityAt)) / 60_000),
    };
}

async function postWebhook(url: string | undefined, payload: AbandonedPayload) {
    if (!url) throw new Error(`Webhook URL for ${payload.event} is not set`);
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        cache: "no-store",
    });
    if (!res.ok) throw new Error(`Pinggo webhook ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
}

// ─── Metafield + tag helpers ─────────────────────────────────────────────────
type UserError = { message: string; code?: string };

const METAFIELDS_SET = /* GraphQL */ `
  mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { compareDigest }
      userErrors { field message code }
    }
  }
`;
const TAGS_ADD = /* GraphQL */ `
  mutation tagsAdd($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }
`;
const TAGS_REMOVE = /* GraphQL */ `
  mutation tagsRemove($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { userErrors { message } } }
`;

/** Returns the new compareDigest; throws on errors (STALE_OBJECT when compareDigest no longer matches). */
async function setJsonMetafield(ownerId: string, key: string, value: unknown, compareDigest?: string): Promise<string> {
    const d = await adminFetch<{ metafieldsSet: { metafields: { compareDigest: string }[] | null; userErrors: UserError[] } }>(
        METAFIELDS_SET,
        { metafields: [{ ownerId, namespace: NS, key, type: "json", value: JSON.stringify(value), ...(compareDigest ? { compareDigest } : {}) }] },
    );
    const err = d.metafieldsSet.userErrors[0];
    if (err) throw Object.assign(new Error(`metafieldsSet: ${err.message}`), { code: err.code });
    return d.metafieldsSet.metafields?.[0]?.compareDigest ?? "";
}

// ─── Tracking (called from the site) ─────────────────────────────────────────
type Pending = { cartId: string; phone: string; updatedAt: string; checkoutStartedAt?: string };

async function savePending(customerGid: string, pending: Pending) {
    await setJsonMetafield(customerGid, PENDING_KEY, pending);
    await adminFetch(TAGS_ADD, { id: customerGid, tags: [TAG] });
}

/** A known customer's cart changed → (re)start their timer. No valid number → nothing tracked. */
export async function trackCart(customerGid: string, phone: string, cartId: string) {
    const mobile = normalizeMobile(phone);
    if (!mobile) return false;
    await savePending(customerGid, { cartId, phone: mobile, updatedAt: new Date().toISOString() });
    return true;
}

/** Checkout opened → keep watching, now as a checkout (caught even if Shopify never records it). */
export async function markCheckoutStarted(customerGid: string, phone: string, cartId: string) {
    const mobile = normalizeMobile(phone);
    if (!mobile) return false;
    const now = new Date().toISOString();
    await savePending(customerGid, { cartId, phone: mobile, updatedAt: now, checkoutStartedAt: now });
    return true;
}

/** Stop watching (cart emptied, ordered, or message sent). */
export async function clearCart(customerGid: string) {
    await adminFetch(TAGS_REMOVE, { id: customerGid, tags: [TAG] });
}

// ─── Job state: lock + what was already sent ─────────────────────────────────
type Notified = { checkouts: Record<string, string>; phones: Record<string, string> };

const SHOP_STATE = /* GraphQL */ `
  query {
    shop {
      id
      lock: metafield(namespace: "${NS}", key: "${LOCK_KEY}") { jsonValue compareDigest }
      notified: metafield(namespace: "${NS}", key: "${NOTIFIED_KEY}") { jsonValue }
    }
  }
`;

class JobState {
    private digest = "";
    constructor(readonly shopId: string, private readonly runId: string, readonly notified: Notified) {}

    static async acquire(now: number): Promise<JobState | null> {
        const { shop } = await adminFetch<{
            shop: {
                id: string;
                lock: { jsonValue: { until: number; run: string }; compareDigest: string } | null;
                notified: { jsonValue: Partial<Notified> } | null;
            };
        }>(SHOP_STATE);

        if (shop.lock && shop.lock.jsonValue?.until > now) return null; // another run is working

        const runId = randomUUID();
        const state = new JobState(shop.id, runId, {
            checkouts: prune(shop.notified?.jsonValue?.checkouts, now),
            phones: prune(shop.notified?.jsonValue?.phones, now),
        });
        try {
            // compareDigest makes this atomic: if another run grabbed the lock
            // since we read it, Shopify rejects our write (STALE_OBJECT).
            state.digest = await setJsonMetafield(shop.id, LOCK_KEY, { until: now + LOCK_TTL_MS, run: runId }, shop.lock?.compareDigest);
        } catch (err) {
            if ((err as { code?: string }).code === "STALE_OBJECT") return null;
            throw err;
        }
        return state;
    }

    /** Read-only view of the state, for dry runs (no lock taken). */
    static async peek(now: number): Promise<JobState> {
        const { shop } = await adminFetch<{ shop: { id: string; notified: { jsonValue: Partial<Notified> } | null } }>(SHOP_STATE);
        return new JobState(shop.id, "dry-run", {
            checkouts: prune(shop.notified?.jsonValue?.checkouts, now),
            phones: prune(shop.notified?.jsonValue?.phones, now),
        });
    }

    /** Same number already got a checkout message recently? */
    recentlyMessaged(phone: string, now: number) {
        const at = this.notified.phones[phone];
        return !!at && now - Date.parse(at) < SAME_NUMBER_WINDOW_MS;
    }

    /** Record a send straight away, so a crash later in the run can't cause a re-send. */
    async record(phone: string, checkoutId?: string) {
        const at = new Date().toISOString();
        this.notified.phones[phone] = at;
        if (checkoutId) this.notified.checkouts[checkoutId] = at;
        await setJsonMetafield(this.shopId, NOTIFIED_KEY, this.notified);
    }

    async release() {
        await setJsonMetafield(this.shopId, LOCK_KEY, { until: 0, run: this.runId }, this.digest).catch(() => {
            /* lock expires by itself after LOCK_TTL_MS */
        });
    }
}

function prune(map: Record<string, string> | undefined, now: number) {
    const out: Record<string, string> = {};
    for (const [k, at] of Object.entries(map ?? {})) if (now - Date.parse(at) < NOTIFIED_KEEP_MS) out[k] = at;
    return out;
}

// ─── 1. Shopify abandoned checkouts ──────────────────────────────────────────
const CHECKOUTS_Q = /* GraphQL */ `
  query abandoned($q: String!, $after: String) {
    abandonedCheckouts(first: 50, after: $after, query: $q, sortKey: CREATED_AT) {
      nodes {
        id updatedAt completedAt abandonedCheckoutUrl
        subtotalPriceSet { shopMoney { amount currencyCode } }
        totalPriceSet { shopMoney { amount currencyCode } }
        customer { id firstName lastName defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } }
        shippingAddress { firstName lastName phone }
        billingAddress { firstName lastName phone }
        lineItems(first: 50) {
          nodes {
            title variantTitle quantity
            originalUnitPriceSet { shopMoney { amount } }
            discountedTotalPriceSet { shopMoney { amount } }
            image { url }
            product { handle featuredImage { url } }
          }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

type Addr = { firstName: string | null; lastName: string | null; phone: string | null } | null;
type CheckoutNode = {
    id: string; updatedAt: string; completedAt: string | null; abandonedCheckoutUrl: string;
    subtotalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
    totalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
    customer: {
        id: string; firstName: string | null; lastName: string | null;
        defaultEmailAddress: { emailAddress: string } | null; defaultPhoneNumber: { phoneNumber: string } | null;
    } | null;
    shippingAddress: Addr; billingAddress: Addr;
    lineItems: {
        nodes: {
            title: string | null; variantTitle: string | null; quantity: number;
            originalUnitPriceSet: { shopMoney: { amount: string } };
            discountedTotalPriceSet: { shopMoney: { amount: string } };
            image: { url: string } | null;
            product: { handle: string; featuredImage: { url: string } | null } | null;
        }[];
    };
};

async function processCheckouts(state: JobState, now: number, log: string[], dry: boolean) {
    // Idle ≥ threshold, but only look back 3 days so old checkouts aren't messaged
    const before = new Date(now - afterMs()).toISOString();
    const since = new Date(now - 3 * 86_400_000).toISOString();
    const q = `status:open AND recovery_state:not_recovered AND updated_at:<'${before}' AND updated_at:>'${since}'`;

    let after: string | null = null;
    do {
        const page: { abandonedCheckouts: { nodes: CheckoutNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } =
            await adminFetch(CHECKOUTS_Q, { q, after });

        for (const co of page.abandonedCheckouts.nodes) {
            if (state.notified.checkouts[co.id] || co.completedAt) continue;
            const phone = normalizeMobile(co.shippingAddress?.phone)
                ?? normalizeMobile(co.billingAddress?.phone)
                ?? normalizeMobile(co.customer?.defaultPhoneNumber?.phoneNumber);
            if (!phone) { log.push(`checkout skip (no number) ${co.id}`); continue; }
            if (state.recentlyMessaged(phone, now)) {
                log.push(`checkout skip (number messaged in last 24h) ${co.id}`);
                continue;
            }

            const name = co.customer?.firstName || co.customer?.lastName ? co.customer : (co.shippingAddress ?? co.billingAddress);
            try {
                const payload = buildPayload({
                    event: "abandoned_checkout",
                    id: co.id,
                    phone,
                    firstName: name?.firstName,
                    lastName: name?.lastName,
                    email: co.customer?.defaultEmailAddress?.emailAddress,
                    items: co.lineItems.nodes.map(l => ({
                        name: l.title ?? "Item",
                        variant: cleanVariant(l.variantTitle),
                        quantity: l.quantity,
                        unit_price: Number(l.originalUnitPriceSet.shopMoney.amount),
                        line_total: Number(l.discountedTotalPriceSet.shopMoney.amount),
                        image: l.image?.url ?? l.product?.featuredImage?.url ?? "",
                        product_url: l.product ? `${siteUrl()}/products/shopify/${l.product.handle}` : siteUrl(),
                    })),
                    subtotal: Number(co.subtotalPriceSet.shopMoney.amount),
                    total: Number(co.totalPriceSet.shopMoney.amount),
                    currency: co.totalPriceSet.shopMoney.currencyCode,
                    checkoutUrl: co.abandonedCheckoutUrl,
                    lastActivityAt: co.updatedAt,
                });
                if (dry) { log.push(`would send abandoned_checkout ${co.id}: ${JSON.stringify(payload)}`); continue; }
                await postWebhook(process.env.PINGGO_ABANDONED_CHECKOUT_WEBHOOK_URL, payload);
                await state.record(phone, co.id);
                if (co.customer?.id) await clearCart(co.customer.id).catch(() => null); // don't also send from the cart path
                log.push(`checkout sent ${co.id}`);
            } catch (err) {
                log.push(`checkout error ${co.id}: ${(err as Error).message}`);
            }
        }
        after = page.abandonedCheckouts.pageInfo.hasNextPage ? page.abandonedCheckouts.pageInfo.endCursor : null;
    } while (after);
}

// ─── 2. Tracked carts (incl. checkouts Shopify never recorded) ───────────────
const PENDING_CUSTOMERS = /* GraphQL */ `
  query pendingCarts($after: String) {
    customers(first: 50, after: $after, query: "tag:${TAG}") {
      nodes {
        id firstName lastName
        defaultEmailAddress { emailAddress }
        metafield(namespace: "${NS}", key: "${PENDING_KEY}") { jsonValue }
        orders(first: 1, sortKey: CREATED_AT, reverse: true) { nodes { createdAt } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const CART_Q = /* GraphQL */ `
  query abandonedCart($id: ID!) {
    cart(id: $id) {
      id checkoutUrl
      cost { subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } }
      lines(first: 50) {
        nodes {
          quantity
          cost { totalAmount { amount } }
          merchandise {
            ... on ProductVariant {
              title
              price { amount }
              image { url }
              product { title handle featuredImage { url } }
            }
          }
        }
      }
    }
  }
`;

type CartLineNode = {
    quantity: number;
    cost: { totalAmount: { amount: string } };
    merchandise: {
        title: string; price: { amount: string }; image: { url: string } | null;
        product: { title: string; handle: string; featuredImage: { url: string } | null };
    };
};
type CartData = {
    cart: {
        id: string; checkoutUrl: string;
        cost: { subtotalAmount: { amount: string; currencyCode: string }; totalAmount: { amount: string; currencyCode: string } };
        lines: { nodes: CartLineNode[] };
    } | null;
};
type PendingCustomer = {
    id: string; firstName: string | null; lastName: string | null;
    defaultEmailAddress: { emailAddress: string } | null;
    metafield: { jsonValue: Pending } | null;
    orders: { nodes: { createdAt: string }[] };
};

async function processCarts(state: JobState | null, now: number, log: string[], dry: boolean) {
    // In a dry run nothing is posted, recorded or cleared
    const clear = (id: string) => (dry ? Promise.resolve() : clearCart(id));
    let after: string | null = null;
    do {
        const page: { customers: { nodes: PendingCustomer[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } =
            await adminFetch(PENDING_CUSTOMERS, { after });

        for (const c of page.customers.nodes) {
            const p = c.metafield?.jsonValue;
            try {
                const phone = normalizeMobile(p?.phone);
                // No valid number → never post; stop watching
                if (!p?.cartId || !phone) { await clear(c.id); log.push(`cart skip (no number) ${c.id}`); continue; }

                const since = p.checkoutStartedAt ?? p.updatedAt;
                const lastOrder = c.orders.nodes[0]?.createdAt;
                if (lastOrder && Date.parse(lastOrder) >= Date.parse(since)) {
                    await clear(c.id); log.push(`cart skip (ordered) ${c.id}`); continue;
                }
                const idleMin = Math.round((now - Date.parse(since)) / 60_000);
                if (now - Date.parse(since) < afterMs()) {
                    log.push(`cart waiting ${c.id}: idle ${idleMin} of ${afterMs() / 60_000} min${p.checkoutStartedAt ? " (checkout started)" : ""}`);
                    continue;
                }

                const isCheckout = !!p.checkoutStartedAt;
                if (isCheckout && state?.recentlyMessaged(phone, now)) {
                    await clear(c.id); log.push(`checkout skip (number messaged in last 24h) ${c.id}`); continue;
                }

                const { cart } = await shopifyFetch<CartData>(CART_Q, { id: p.cartId });
                const lines = cart?.lines.nodes.filter(l => l.quantity > 0) ?? [];
                if (!cart || !lines.length) { await clear(c.id); log.push(`cart skip (empty) ${c.id}`); continue; }

                const event = isCheckout ? "abandoned_checkout" : "abandoned_cart";
                const payload = buildPayload({
                        event,
                        id: cart.id,
                        phone,
                        firstName: c.firstName,
                        lastName: c.lastName,
                        email: c.defaultEmailAddress?.emailAddress,
                        items: lines.map(l => ({
                            name: l.merchandise.product.title,
                            variant: cleanVariant(l.merchandise.title),
                            quantity: l.quantity,
                            unit_price: Number(l.merchandise.price.amount),
                            line_total: Number(l.cost.totalAmount.amount),
                            image: l.merchandise.image?.url ?? l.merchandise.product.featuredImage?.url ?? "",
                            product_url: `${siteUrl()}/products/shopify/${l.merchandise.product.handle}`,
                        })),
                        subtotal: Number(cart.cost.subtotalAmount.amount),
                        total: Number(cart.cost.totalAmount.amount),
                        currency: cart.cost.totalAmount.currencyCode,
                        checkoutUrl: cart.checkoutUrl,
                        lastActivityAt: since,
                    });
                if (dry || !state) { log.push(`would send ${event} ${c.id}: ${JSON.stringify(payload)}`); continue; }
                await postWebhook(
                    isCheckout ? process.env.PINGGO_ABANDONED_CHECKOUT_WEBHOOK_URL : process.env.PINGGO_ABANDONED_CART_WEBHOOK_URL,
                    payload,
                );
                // Record first: if clearing the tag fails, the next run still won't re-send a checkout
                if (isCheckout) await state.record(phone);
                await clearCart(c.id); // one message per cart
                log.push(`${event} sent ${c.id}`);
            } catch (err) {
                log.push(`cart error ${c.id}: ${(err as Error).message}`);
            }
        }
        after = page.customers.pageInfo.hasNextPage ? page.customers.pageInfo.endCursor : null;
    } while (after);
}

/**
 * One pass of the job. Returns a short log.
 * dry: report what would be sent — posts nothing, records nothing, takes no lock.
 */
export async function runAbandonedJob({ dry = false }: { dry?: boolean } = {}): Promise<string[]> {
    const now = Date.now();
    const log: string[] = [];

    if (dry) {
        const state = await JobState.peek(now);
        await processCheckouts(state, now, log, true).catch(e => log.push(`checkouts failed: ${(e as Error).message}`));
        await processCarts(state, now, log, true).catch(e => log.push(`carts failed: ${(e as Error).message}`));
        return log.length ? log : ["nothing pending"];
    }

    const state = await JobState.acquire(now);
    if (!state) return ["skipped: another run is in progress"];

    try {
        // Checkouts first, so the cart path sees which numbers were just messaged.
        // Independent: one failing (e.g. missing scope) must not stop the other.
        await processCheckouts(state, now, log, false).catch(e => log.push(`checkouts failed: ${(e as Error).message}`));
        await processCarts(state, now, log, false).catch(e => log.push(`carts failed: ${(e as Error).message}`));
    } finally {
        await state.release();
    }
    return log;
}
