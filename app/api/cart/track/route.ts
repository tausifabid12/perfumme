/**
 * POST /api/cart/track  { cartId, empty? }
 * Called by the cart after every add / remove / quantity change. For a known
 * customer it (re)starts the abandoned-cart timer; an emptied cart stops it.
 * Anonymous visitors: no-op (no number to remind).
 */

import { NextRequest, NextResponse } from "next/server";
import { knownCustomer } from "@/lib/known-customer";
import { clearCart, trackCart } from "@/lib/abandoned";

export async function POST(req: NextRequest) {
    const { cartId, empty } = await req.json().catch(() => ({}));
    if (!cartId || typeof cartId !== "string" || !cartId.startsWith("gid://shopify/Cart/")) {
        return NextResponse.json({ error: "cartId required" }, { status: 400 });
    }

    try {
        const who = await knownCustomer(req);
        if (!who) return NextResponse.json({ tracked: false });

        if (empty) {
            await clearCart(who.gid);
            return NextResponse.json({ tracked: false });
        }
        // false when the customer has no valid WhatsApp number → nothing to send later
        return NextResponse.json({ tracked: await trackCart(who.gid, who.phone, cartId) });
    } catch (err) {
        console.error("cart track failed:", err);
        return NextResponse.json({ tracked: false }, { status: 500 });
    }
}
