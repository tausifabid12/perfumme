/**
 * POST /api/otp/verify  { code }
 * Checks the sign-in code (sent on WhatsApp or SMS). On success:
 *   • sets wa_verified (lets checkout continue even if login below fails)
 *   • logs the customer into Shopify by phone — finds or creates their account
 *     and signs in with the password we manage (lib/phone-login.ts) — and sets
 *     the customer token cookie.
 * → { ok, phone, loggedIn, isNew }
 */

import { NextRequest, NextResponse } from "next/server";
import { checkOtp } from "@/lib/whatsapp-otp";
import { loginWithPhone } from "@/lib/phone-login";
import { getBuyerIp, setTokenCookie } from "@/lib/shopify/auth-cookie";
import { blockedFor, hit } from "@/lib/rate-limit";

const VERIFY_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_PER_IP = 30; // wrong + right guesses per IP per 15 min

export async function POST(req: NextRequest) {
    const { code } = await req.json().catch(() => ({}));

    const ipKey = `otp-verify:ip:${getBuyerIp(req) ?? "unknown"}`;
    const blocked = blockedFor(ipKey, VERIFY_PER_IP);
    if (blocked > 0) {
        return NextResponse.json({ error: "Too many attempts. Please try again in a few minutes." }, { status: 429 });
    }
    hit(ipKey, VERIFY_WINDOW_MS);

    // Collects cookie changes; copied onto whichever response we return.
    const jar = NextResponse.json({});
    const result = checkOtp(req, jar, String(code ?? "").trim());

    let out: NextResponse;
    if (!result.ok) {
        out = NextResponse.json({ error: result.error, attemptsLeft: result.attemptsLeft }, { status: 400 });
    } else {
        try {
            const { accessToken, expiresAt, isNew } = await loginWithPhone(result.phone, getBuyerIp(req));
            out = NextResponse.json({ ok: true, phone: result.phone, loggedIn: true, isNew });
            setTokenCookie(out, accessToken, expiresAt);
        } catch (err) {
            console.error("Phone login failed:", err);
            out = NextResponse.json({ ok: true, phone: result.phone, loggedIn: false });
        }
    }

    jar.cookies.getAll().forEach(c => out.cookies.set(c));
    return out;
}
