/**
 * OTP by SMS through the All SMS Solution HTTP API — the fallback when
 * WhatsApp fails, or when the customer picks SMS.
 *
 * Indian DLT rules: the text must match an approved DLT template exactly
 * (same words, spaces and punctuation), sent with that template's ID and an
 * approved sender ID, otherwise the operator silently drops it.
 *
 * Env:
 *   SMS_API_USERNAME   panel username
 *   SMS_API_KEY        panel API key
 *   SMS_SENDER_ID      6-char DLT sender ID, e.g. TXXTOO
 *   SMS_ROUTE          TRANS (default)
 *   SMS_TEMPLATE_ID    DLT template ID of the OTP message
 *   SMS_OTP_MESSAGE    the approved template text; {otp} (or {#var#}) is
 *                      replaced with the code
 *   SMS_API_URL        optional, default https://allsmssolution.in/sms-panel/api/http/index.php
 */

const DEFAULT_URL = "https://allsmssolution.in/sms-panel/api/http/index.php";
const TIMEOUT_MS = 15_000;

export function smsConfigured(): boolean {
    const e = process.env;
    return !!(e.SMS_API_USERNAME && e.SMS_API_KEY && e.SMS_SENDER_ID && e.SMS_TEMPLATE_ID && e.SMS_OTP_MESSAGE);
}

/** Sends the code by SMS. Resolves with the provider's message id (if any); throws on failure. */
export async function sendOtpSms(phone: string, code: string): Promise<string | undefined> {
    if (!smsConfigured()) {
        throw new Error("SMS env vars missing (SMS_API_USERNAME, SMS_API_KEY, SMS_SENDER_ID, SMS_TEMPLATE_ID, SMS_OTP_MESSAGE)");
    }
    const e = process.env;
    const template = e.SMS_OTP_MESSAGE!;
    if (!/\{otp\}|\{#var#\}/i.test(template)) throw new Error("SMS_OTP_MESSAGE must contain {otp}");

    const params = new URLSearchParams({
        username: e.SMS_API_USERNAME!,
        apikey: e.SMS_API_KEY!,
        apirequest: "Text",
        sender: e.SMS_SENDER_ID!,
        route: e.SMS_ROUTE || "TRANS",
        TemplateID: e.SMS_TEMPLATE_ID!,
        mobile: phone, // with country code: 91XXXXXXXXXX
        message: template.replace(/\{otp\}|\{#var#\}/gi, code),
        format: "JSON",
    });

    // Production logs: grep "[sms-otp]". The code and API key are never logged.
    const to = `${phone.slice(0, 2)}******${phone.slice(-4)}`;
    const hide = (t: string) => t.split(code).join("******").split(e.SMS_API_KEY!).join("***");
    console.log(`[sms-otp] sending to=${to} sender=${e.SMS_SENDER_ID} route=${e.SMS_ROUTE || "TRANS"} template=${e.SMS_TEMPLATE_ID} message="${hide(params.get("message")!)}"`);
    const started = Date.now();

    // The panel takes a GET with everything in the query (spaces as %20, like a
    // browser sends it). The URL holds the API key and the code: never log it.
    const url = `${e.SMS_API_URL || DEFAULT_URL}?${params.toString().replace(/\+/g, "%20")}`;
    const res = await fetch(url, {
        method: "GET",
        cache: "no-store",
        signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch((err: Error & { cause?: { code?: string } }) => {
        console.error(`[sms-otp] NO CONNECTION to=${to} after ${Date.now() - started}ms: ${err.name} ${err.message} ${err.cause?.code ?? ""}`);
        throw err;
    });

    const text = await res.text();
    console.log(`[sms-otp] provider reply to=${to} http=${res.status} ${Date.now() - started}ms body=${hide(text).slice(0, 500) || "(empty)"}`);
    let data: Record<string, unknown> | null = null;
    try { data = JSON.parse(text); } catch { /* plain-text reply */ }

    const status = String(data?.status ?? data?.Status ?? "").toLowerCase();
    const reply = String(data?.message ?? data?.Message ?? text).slice(0, 300);
    const failed =
        !res.ok ||
        /error|fail|invalid|insufficient|denied/.test(status) ||
        (!data && /error|fail|invalid|insufficient|denied/i.test(text)) ||
        !text.trim();

    if (failed) throw new Error(`SMS send failed (${res.status}): ${hide(reply) || "empty reply"}`);

    const id = data?.messageid ?? data?.message_id ?? data?.msgid ??
        (data?.data as Record<string, unknown> | undefined)?.messageid;
    return id == null ? undefined : String(id);
}
