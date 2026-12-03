/**
 * Who is this request from, if we know their WhatsApp number?
 * Signed-in customer (token cookie) first, else a WhatsApp-verified number
 * matched to a Shopify customer. null → anonymous, can't be reminded.
 */

import type { NextRequest } from "next/server";
import { TOKEN_COOKIE } from "@/lib/shopify/auth-cookie";
import { getCustomer } from "@/lib/shopify/customer-api";
import { verifiedPhone } from "@/lib/whatsapp-otp";
import { findByPhone } from "@/lib/phone-login";

export type KnownCustomer = { gid: string; phone: string };

export async function knownCustomer(req: NextRequest): Promise<KnownCustomer | null> {
    const token = req.cookies.get(TOKEN_COOKIE)?.value;
    const verified = verifiedPhone(req); // digits, e.g. 919876543210

    if (token) {
        const c = await getCustomer(token);
        const phone = (c?.phone ?? "").replace(/\D/g, "") || verified;
        if (c?.id && phone) return { gid: c.id, phone };
    }
    if (verified) {
        const c = await findByPhone(`+${verified}`);
        if (c) return { gid: c.id, phone: verified };
    }
    return null;
}
