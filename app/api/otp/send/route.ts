/**
 * GET  /api/otp/send                       → { channels: ["whatsapp", "sms"] }  (what's configured)
 * POST /api/otp/send  { phone, channel? }  → { ok, phone, channel, fallback }
 *
 * Sends a 6-digit sign-in code. channel "whatsapp" (default) or "sms". If the
 * chosen channel fails, the other one is tried automatically; the reply says
 * which one actually delivered (`channel`) and whether that was a fallback.
 *
 * Limits (server-side, on top of the 30 s per-browser cooldown):
 *   OTP_SENDS_PER_PHONE_HOUR  default 6
 *   OTP_SENDS_PER_IP_HOUR     default 20
 */

import { NextRequest, NextResponse } from "next/server";
import { newOtp, normalizePhone, resendWait, sendOtpWhatsApp, whatsappConfigured } from "@/lib/whatsapp-otp";
import { sendOtpSms, smsConfigured } from "@/lib/sms-otp";
import { blockedFor, hit } from "@/lib/rate-limit";
import { getBuyerIp } from "@/lib/shopify/auth-cookie";

export const dynamic = "force-dynamic";

type Channel = "whatsapp" | "sms";

const HOUR = 60 * 60 * 1000;
const PER_PHONE = Math.max(1, Number(process.env.OTP_SENDS_PER_PHONE_HOUR) || 6);
const PER_IP = Math.max(1, Number(process.env.OTP_SENDS_PER_IP_HOUR) || 20);

function channels(): Channel[] {
    const list: Channel[] = [];
    if (whatsappConfigured()) list.push("whatsapp");
    if (smsConfigured()) list.push("sms");
    return list;
}

const senders: Record<Channel, (phone: string, code: string) => Promise<unknown>> = {
    whatsapp: sendOtpWhatsApp,
    sms: sendOtpSms,
};

const tooMany = (wait: number, msg: string) =>
    NextResponse.json({ error: msg, retryAfter: wait }, { status: 429 });

export async function GET() {
    return NextResponse.json({ channels: channels() });
}

export async function POST(req: NextRequest) {
    const { phone: raw, channel: wanted } = await req.json().catch(() => ({}));
    const phone = normalizePhone(raw);
    if (!phone) {
        return NextResponse.json({ error: "Enter a valid 10-digit Indian mobile number." }, { status: 400 });
    }

    const available = channels();
    if (!available.length) {
        console.error("OTP send: no channel configured (Pinggo / SMS env vars missing)");
        return NextResponse.json({ error: "Sign-in codes are unavailable right now. Please try again later." }, { status: 503 });
    }

    // Per-browser cooldown
    const wait = resendWait(req);
    if (wait > 0) return tooMany(wait, `Please wait ${wait}s before requesting another code.`);

    // Per-number and per-IP caps (stop SMS pumping / spamming someone's phone)
    const ip = getBuyerIp(req) ?? "unknown";
    const phoneKey = `otp-send:phone:${phone}`, ipKey = `otp-send:ip:${ip}`;
    const blocked = Math.max(blockedFor(phoneKey, PER_PHONE), blockedFor(ipKey, PER_IP));
    if (blocked > 0) {
        const mins = Math.ceil(blocked / 60);
        return tooMany(blocked, `Too many codes requested. Please try again in ${mins} minute${mins === 1 ? "" : "s"}.`);
    }
    hit(phoneKey, HOUR);
    hit(ipKey, HOUR);

    // Chosen channel first, then the other as fallback
    const first: Channel = wanted === "sms" && available.includes("sms") ? "sms"
        : available.includes("whatsapp") ? "whatsapp" : "sms";
    const order = [first, ...available.filter(c => c !== first)];

    const jar = NextResponse.json({});
    const code = newOtp(jar, phone);

    for (const channel of order) {
        try {
            await senders[channel](phone, code);
            const out = NextResponse.json({ ok: true, phone, channel, fallback: channel !== first });
            for (const c of jar.cookies.getAll()) out.cookies.set(c);
            if (channel !== first) console.warn(`OTP: ${first} failed for ${phone.slice(0, 4)}…, sent by ${channel}`);
            return out;
        } catch (err) {
            console.error(`OTP ${channel} send failed:`, err);
        }
    }

    return NextResponse.json(
        { error: "We couldn't send your code right now. Please try again in a minute." },
        { status: 502 },
    );
}
