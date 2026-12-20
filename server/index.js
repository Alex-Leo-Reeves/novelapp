const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const zlib = require("zlib");
const { URL } = require("url");
const swiftNovelScrapers = require("./swift-novel-scrapers");
const wweHandlers = require("./wwe-handlers");
const youtubeHandlers = require("./youtube-handlers");
const supabaseAuthHandlers = require("./supabase-auth-handlers");
const tvPairHandlers = require("./tv-pair-handlers");
const anivexaHandlers = require("./anivexa-handlers");
const anivaultHandlers = require("./anivault-handlers");
const donghuaHandlers = require("./donghua-handlers");
const asianHandlers = require("./asian-handlers");
const { createMangaUnified } = require("./manga-unified");
// Merges MangaDex + WeebCentral + Webtoon so no single provider dominates
// the manga grid on Android/TV. contentItem/fetchWithAbort are hoisted.
const mangaUnified = createMangaUnified({ contentItem, fetchWithAbort });
let _supabaseOtpHandlers = null;
let _tvPairHandler = null;

// ── Auth rate-limiting (in-memory, per IP and per identifier) ───────────────
const authRateLimits = new Map();
const AUTH_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const AUTH_MAX_ATTEMPTS = 5;

function getClientIp(request) {
    const forwarded = request.headers["x-forwarded-for"];
    if (forwarded) return forwarded.split(",")[0].trim();
    return request.socket.remoteAddress || "unknown-ip";
}

function isAuthRateLimited(key) {
    const now = Date.now();
    const record = authRateLimits.get(key);
    if (!record) return false;
    if (now - record.windowStart > AUTH_LIMIT_WINDOW_MS) {
        authRateLimits.delete(key);
        return false;
    }
    return record.count >= AUTH_MAX_ATTEMPTS;
}

function recordAuthAttempt(key) {
    const now = Date.now();
    const record = authRateLimits.get(key) || { count: 0, windowStart: now };
    if (now - record.windowStart > AUTH_LIMIT_WINDOW_MS) {
        record.count = 1;
        record.windowStart = now;
    } else {
        record.count++;
    }
    authRateLimits.set(key, record);
}

function resetAuthAttempts(key) {
    authRateLimits.delete(key);
}
// ────────────────────────────────────────────────────────────────────────────

function getTvPairHandlers() {
    if (!_tvPairHandler) {
        _tvPairHandler = tvPairHandlers.createTvPairHandlers({
            sendJson,
            sendError,
            readBody,
            PUBLIC_APP_URL,
            supabaseEnabled,
            findSupabaseUserById,
            createSupabaseSession,
            createSession,
            readData,
            writeData,
            assertCanCreateSession,
            publicUser,
            getBearerToken,
            getSessionUser: (tokenOrData, maybeToken) => {
                if (supabaseEnabled()) return findSupabaseSessionUser(tokenOrData);
                return findSessionUser(tokenOrData, maybeToken);
            },
            seedPremiumUserInFile,
            findSupabaseUserByEmail,
            passwordMatches,
            normalizeEmail
        });
    }
    return _tvPairHandler;
}

function getSupabaseOtpHandlers() {
    if (!_supabaseOtpHandlers) {
        _supabaseOtpHandlers = supabaseAuthHandlers.createSupabaseAuthHandlers({
            sendJson,
            sendError,
            readBody,
            SUPABASE_URL,
            SUPABASE_SECRET_KEY,
            supabaseEnabled,
            findSupabaseUserById,
            findSupabaseUserByEmail,
            insertSupabaseUser,
            updateSupabaseUser,
            createSupabaseSession,
            publicUser,
            assertCanCreateSession,
            getClientIp,
            isAuthRateLimited,
            recordAuthAttempt,
            resetAuthAttempts
        });
    }
    return _supabaseOtpHandlers;
}
let consumetExtensions = null;
try {
    consumetExtensions = require("@consumet/extensions");
} catch (error) {
    console.warn("[content] Consumet extensions unavailable:", error.message || error);
}

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync("/var/data") ? "/var/data" : path.join(process.cwd(), "server-data"));
const DATA_FILE = path.join(DATA_DIR, "auth.json");
const SITE_DIR = path.join(process.cwd(), "site");
// CinePro and OMSS are the same OMSS-shaped aggregator. Ship a working public
// instance as the DEFAULT so stream resolution for downloads works out of the
// box — an empty base URL made every TMDB download fail with "stream cannot be
// resolved" (movies now resolve through /api/content/cinepro/sources).
const DEFAULT_CINEPRO_BASE_URL = "https://cinepro-core-esmh.onrender.com";
const OMSS_BASE_URL = cleanBaseUrl(process.env.OMSS_BASE_URL || process.env.OMSS_API_BASE_URL || DEFAULT_CINEPRO_BASE_URL);
const VIDLINK_RESOLVER_BASE_URL = cleanBaseUrl(process.env.VIDLINK_RESOLVER_BASE_URL || process.env.VIDLINK_API_BASE_URL || "");
let CINEPRO_BASE_URL = cleanBaseUrl(process.env.CINEPRO_BASE_URL || process.env.CINEHUB_BASE_URL || process.env.CINEPRO_API_BASE_URL || DEFAULT_CINEPRO_BASE_URL);
// Auto-correct old/deprecated cinepro domain to the actual Render instance
if (CINEPRO_BASE_URL && CINEPRO_BASE_URL.includes("cinepro-core.onrender.com") && !CINEPRO_BASE_URL.includes("cinepro-core-esmh")) {
    const corrected = CINEPRO_BASE_URL.replace("cinepro-core.onrender.com", "cinepro-core-esmh.onrender.com");
    console.warn("[cinepro] Auto-corrected CINEPRO_BASE_URL from", CINEPRO_BASE_URL, "to", corrected);
    CINEPRO_BASE_URL = corrected;
}
const CONSUMET_BASE_URL = cleanBaseUrl(process.env.CONSUMET_BASE_URL || process.env.CONSUMET_API_BASE_URL || "");
const SUPABASE_URL = cleanBaseUrl(process.env.SUPABASE_URL || process.env.supabase_url || process.env.project_url || "");
const SUPABASE_SECRET_KEY = String(process.env.SUPABASE_SECRET_KEY || process.env.supabase_secret_key || process.env.service_role_key || "").trim();
// ── Supabase Auth helpers (used when Supabase Auth is enabled for OTP flow) ──
const SUPABASE_AUTH_URL = `${SUPABASE_URL}/auth/v1`;
const FLUTTERWAVE_SECRET_KEY = String(process.env.FLUTTERWAVE_SECRET_KEY || process.env.flutterwave_secret_key || "").trim();
const FLUTTERWAVE_SECRET_HASH = String(process.env.FLUTTERWAVE_SECRET_HASH || process.env.flutterwave_secret_hash || "").trim();
const GOOGLE_API_KEY = String(process.env.GOOGLE_API_KEY || "AQ.Ab8RN6ITDbEYY9LCLlTqnTeqywJnvxeduXj2tPvs7OIA6HqyCg").trim();
const OPENSUBTITLES_API_KEY = String(process.env.OPENSUBTITLES_API_KEY || process.env.opensubtitles_api_key || "").trim();
const OPENSUBTITLES_USERNAME = String(process.env.OPENSUBTITLES_USERNAME || process.env.opensubtitles_username || "").trim();
const OPENSUBTITLES_PASSWORD = String(process.env.OPENSUBTITLES_PASSWORD || process.env.opensubtitles_password || "").trim();
const SUBDL_API_KEY = String(process.env.SUBDL_API_KEY || process.env.subdl_api_key || "").trim();
const PUBLIC_APP_URL = cleanBaseUrl(process.env.PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL || "https://novelapp1.onrender.com");
// ── PERMANENT release-channel URLs (do NOT change for a routine release) ────
// These are stable channel URLs. To ship a new build you REPLACE the binary
// behind the URL (GitHub Release asset for APKs, the file served from Render
// for the EXE/IPA) and update ONLY versionCode/versionName/releaseNotes plus
// the matching sha256/bytes in site/app-version.json.
const ANDROID_APK_URL = "https://github.com/Alex-Leo-Reeves/novelapp/releases/download/v1.39/novelapp-android.apk";
const ANDROID_TV_APK_URL = "https://github.com/Alex-Leo-Reeves/novelapp/releases/download/v1.40/novelapp-androidtv.apk";
const DESKTOP_INSTALLER_URL = "https://github.com/Alex-Leo-Reeves/novelapp/releases/download/v1.41/novelapp-android.exe";
const IOS_INSTALLER_URL = "https://novelapp1.onrender.com/downloads/novelapp-ios.ipa";
const SESSION_DAYS = 365;
const PASSWORD_ITERATIONS = 210000;
const PASSWORD_KEY_LENGTH = 32;
const PASSWORD_DIGEST = "sha256";
const DEFAULT_PREMIUM_PLAN_ID = "premium_3_devices";
const PREMIUM_SEED_EMAIL = "mike@mike.com";
const PREMIUM_SEED_USERNAME = "mike";
const PREMIUM_SEED_PASSWORD = "123456";
const COMPLIMENTARY_PREMIUM_EMAILS = new Set([
    "storyhouse.viewer.c093baa2f8@example.invalid"
]);
const MOVIE_FREE_PREVIEW_MS = 20 * 60 * 1000;
const EPISODIC_FREE_FRACTION = 0.2;
let legacySupabaseMigrationDone = false;

const AI_SOURCE_MAX_FREE = 3;
const AI_SOURCE_MAX_PLAN_MAP = {
    free: 3,
    premium_3_devices: 3,
    premium_unlimited: 3,
    // Single AI payment tier. `ai_creator_unlimited` is a retired entitlement:
    // still honoured for anyone who already holds it, but no longer sellable
    // (see `sellable` in BILLING_PLANS).
    ai_creator_20: 5,
    ai_creator_unlimited: 5
};

function aiNovelSourceLimit(user) {
    const plan = String((user && user.plan) || "free").trim().toLowerCase();
    return AI_SOURCE_MAX_PLAN_MAP[plan] || AI_SOURCE_MAX_FREE;
}

// ── Multi-currency billing ───────────────────────────────────────────────────
// Flutterwave requires a `country` that matches the charge `currency`. A
// Nigerian merchant account charges NGN natively and USD/GBP/EUR as
// "international" charges; per Flutterwave's multicurrency docs every one of
// those currencies maps to country "NG" (only GHS/KES/ZAR/TZS use their own).
// International card acceptance is a SEPARATE account-level switch that must be
// enabled from the Flutterwave dashboard (Settings -> Business Preferences ->
// Payment Methods -> request access); it cannot be turned on from code.
const BILLING_CURRENCY_META = {
    NGN: { country: "NG", symbol: "\u20A6", decimals: 0 },
    USD: { country: "NG", symbol: "$", decimals: 2 },
    GBP: { country: "NG", symbol: "\u00A3", decimals: 2 },
    EUR: { country: "NG", symbol: "\u20AC", decimals: 2 }
};
const BILLING_DEFAULT_CURRENCY = "NGN";
const BILLING_CURRENCY_ORDER = ["NGN", "USD", "GBP", "EUR"];

// Region -> currency, used to guess a currency from Accept-Language so a
// US/UK/EU visitor sees a sane price without touching the picker.
const BILLING_REGION_CURRENCY = {
    NG: "NGN", US: "USD", CA: "USD", GB: "GBP", IE: "EUR", DE: "EUR", FR: "EUR",
    ES: "EUR", IT: "EUR", NL: "EUR", PT: "EUR", AT: "EUR", BE: "EUR", FI: "EUR",
    GR: "EUR", SK: "EUR", SI: "EUR", LT: "EUR", LV: "EUR", EE: "EUR", LU: "EUR",
    MT: "EUR", CY: "EUR"
};

// Which currencies the storefront advertises. Override without a deploy via
//   BILLING_CURRENCIES="NGN,USD"
// Unknown codes are ignored; an empty/invalid value falls back to the full list.
function billingCurrencies() {
    const raw = String(process.env.BILLING_CURRENCIES || "").trim();
    if (!raw) return BILLING_CURRENCY_ORDER.slice();
    const wanted = raw.split(",")
        .map((code) => code.trim().toUpperCase())
        .filter((code) => BILLING_CURRENCY_META[code]);
    return wanted.length ? Array.from(new Set(wanted)) : BILLING_CURRENCY_ORDER.slice();
}

function normalizeCurrency(value) {
    const clean = String(value || "").trim().toUpperCase();
    return BILLING_CURRENCY_META[clean] ? clean : "";
}

function currencyMeta(code) {
    return BILLING_CURRENCY_META[normalizeCurrency(code)] || BILLING_CURRENCY_META[BILLING_DEFAULT_CURRENCY];
}

// NGN has no minor unit, USD/GBP/EUR have two. Round to the currency's
// precision so 1.99 never becomes 1.9900000000000002 on the wire.
function roundMoney(amount, currency) {
    const factor = Math.pow(10, currencyMeta(currency).decimals);
    return Math.round(Number(amount || 0) * factor) / factor;
}

// Human-readable price: 1000/NGN -> "₦1,000", 1.99/USD -> "$1.99".
// Formatted server-side so every client renders an identical string without
// having to agree on float rounding or symbol placement.
function formatMoney(amount, currency) {
    const code = normalizeCurrency(currency) || BILLING_DEFAULT_CURRENCY;
    const fixed = roundMoney(amount, code).toFixed(currencyMeta(code).decimals);
    const [whole, fraction] = fixed.split(".");
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return `${currencyMeta(code).symbol}${grouped}${fraction ? `.${fraction}` : ""}`;
}


// Plan catalogue. `prices` is the single source of truth: NGN is the home
// market price and the international prices are deliberately higher (they are
// NOT FX conversions of the NGN price — Nigerian pricing is PPP-discounted).
// TODO(ops): confirm the USD/GBP/EUR amounts before promoting them widely.
const BILLING_PLANS = {
    free: {
        id: "free",
        label: "Free",
        maxDevices: 2,
        premium: false,
        prices: { NGN: 0, USD: 0, GBP: 0, EUR: 0 },
        description: "Free preview access and up to 2 signed-in devices."
    },
    premium_3_devices: {
        id: "premium_3_devices",
        label: "Premium 3 devices",
        maxDevices: 3,
        premium: true,
        prices: { NGN: 1000, USD: 1.99, GBP: 1.49, EUR: 1.79 },
        description: "Full movies, cartoons, K-drama, and up to 3 signed-in devices."
    },
    premium_unlimited: {
        id: "premium_unlimited",
        label: "Premium unlimited",
        maxDevices: null,
        premium: true,
        prices: { NGN: 4000, USD: 7.99, GBP: 5.99, EUR: 6.99 },
        description: "Full access and unlimited signed-in devices."
    },
    ai_creator_20: {
        id: "ai_creator_20",
        label: "AI Creator 20",
        maxDevices: 2,
        premium: true,
        prices: { NGN: 2000, USD: 3.99, GBP: 2.99, EUR: 3.49 },
        description: "20 AI creations per month and full premium access."
    },
    // Retired entitlement: kept in the catalogue so existing holders keep their
    // premium status, device allowance and unlimited quota, but `sellable: false`
    // blocks new purchases. There is only ONE AI payment tier: ai_creator_20.
    ai_creator_unlimited: {
        id: "ai_creator_unlimited",
        label: "AI Creator Unlimited",
        maxDevices: null,
        premium: true,
        sellable: false,
        prices: { NGN: 4000, USD: 7.99, GBP: 5.99, EUR: 6.99 },
        description: "Unlimited AI creations and unlimited signed-in devices."
    }
};
// Resolve the currency to price a request in, in priority order:
//   1. explicit ?currency= / body.currency (validated against the offer list)
//   2. Accept-Language region (en-US -> USD, en-GB -> GBP, de-DE -> EUR, ...)
//   3. BILLING_DEFAULT_CURRENCY (NGN)
// Only currencies the storefront actually offers are ever returned, so an
// operator can pin the storefront to NGN with BILLING_CURRENCIES="NGN".
function detectRequestCurrency(request, explicit) {
    const offered = billingCurrencies();
    const requested = normalizeCurrency(explicit);
    if (requested && offered.includes(requested)) return requested;
    const header = String((request && request.headers && request.headers["accept-language"]) || "");
    for (const part of header.split(",")) {
        const region = part.split(";")[0].trim().split("-")[1];
        if (!region) continue;
        const guess = BILLING_REGION_CURRENCY[region.toUpperCase()];
        if (guess && offered.includes(guess)) return guess;
    }
    return offered.includes(BILLING_DEFAULT_CURRENCY) ? BILLING_DEFAULT_CURRENCY : offered[0];
}

// Optional price overrides without a redeploy:
//   BILLING_PRICE_OVERRIDES='{"premium_3_devices":{"USD":1.59}}'
function billingPriceOverrides() {
    const raw = String(process.env.BILLING_PRICE_OVERRIDES || "").trim();
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
        console.warn("[billing] Ignoring invalid BILLING_PRICE_OVERRIDES:", error.message);
        return {};
    }
}

(function applyBillingPriceOverrides() {
    const overrides = billingPriceOverrides();
    for (const [planId, byCurrency] of Object.entries(overrides)) {
        const plan = BILLING_PLANS[planId];
        if (!plan || !byCurrency || typeof byCurrency !== "object") continue;
        for (const [code, amount] of Object.entries(byCurrency)) {
            const currency = normalizeCurrency(code);
            if (!currency || !Number.isFinite(Number(amount))) continue;
            plan.prices[currency] = roundMoney(amount, currency);
        }
    }
})();

// Price of `plan` in `currency`, or null when that currency isn't priced.
function planPriceFor(plan, currency) {
    const code = normalizeCurrency(currency);
    if (!plan || !plan.prices || !code) return null;
    const amount = plan.prices[code];
    if (amount == null || !Number.isFinite(Number(amount))) return null;
    return { currency: code, amount: roundMoney(amount, code), country: currencyMeta(code).country };
}

// Same as planPriceFor but never null, falling back to the home currency.
// Used on display paths where a null would blank the UI.
function resolvePlanPrice(plan, currency) {
    return planPriceFor(plan, currency) || planPriceFor(plan, BILLING_DEFAULT_CURRENCY) || {
        currency: BILLING_DEFAULT_CURRENCY,
        amount: 0,
        country: currencyMeta(BILLING_DEFAULT_CURRENCY).country
    };
}

// NGN price used as the tier yardstick. Ranking plans across currencies would
// need an FX table and would break whenever rates moved, so plan upgrades are
// always compared on the home-market price.
function planTierAmount(plan) {
    return Number((plan && plan.prices && plan.prices[BILLING_DEFAULT_CURRENCY]) || 0);
}

// Shape a plan for API responses.
//
// IMPORTANT: `amount` stays an integer count of NGN and `currency` stays "NGN"
// for backwards compatibility. Existing v4x clients deserialize `amount` into a
// non-nullable Int with no default, so returning 1.99 there would crash them.
// Currency-aware clients read `selectedCurrency` / `priceLabel` / `prices`.
function planForClient(plan, currency) {
    const selected = normalizeCurrency(currency) || BILLING_DEFAULT_CURRENCY;
    const price = resolvePlanPrice(plan, selected);
    const prices = {};
    for (const code of billingCurrencies()) {
        const entry = planPriceFor(plan, code);
        if (!entry) continue;
        prices[code] = {
            currency: code,
            amountMajor: entry.amount,
            label: formatMoney(entry.amount, code),
            country: entry.country
        };
    }
    return {
        id: plan.id,
        label: plan.label,
        // ── legacy fields: always NGN, always an integer ──
        amount: planTierAmount(plan),
        currency: BILLING_DEFAULT_CURRENCY,
        // ── currency-aware fields ──
        selectedCurrency: price.currency,
        amountMajor: price.amount,
        priceLabel: formatMoney(price.amount, price.currency),
        prices,
        maxDevices: plan.maxDevices,
        premium: plan.premium,
        description: plan.description
    };
}

// Advertised currency list for the client-side picker.
function billingCurrencyOptions() {
    return billingCurrencies().map((code) => ({
        code,
        symbol: currencyMeta(code).symbol,
        country: currencyMeta(code).country,
        decimals: currencyMeta(code).decimals
    }));
}




const SPORTS_API_KEY = String(process.env.SPORTS_API_KEY || "").trim();
const SPORTS_API_HOST = "v3.football.api-sports.io";

const MIME_TYPES = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".onnx": "application/octet-stream",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".apk": "application/vnd.android.package-archive",
    ".exe": "application/octet-stream",
    ".ipa": "application/octet-stream",
    ".msi": "application/octet-stream",
    ".txt": "text/plain; charset=utf-8",
    // Search engines are strict about sitemaps: a real XML type, not the
    // octet-stream fallback.
    ".xml": "application/xml; charset=utf-8"
};

const CONSUMET_ANIME_PROVIDERS = {
    gogoanime: {
        label: "Gogoanime",
        path: "gogoanime",
        className: "Gogoanime",
        servers: ["VidStreaming", "GogoPlay", "StreamSB", "StreamTape"]
    },
    hianime: {
        label: "HiAnime",
        path: "hianime",
        className: "Hianime",
        servers: ["VidCloud", "MegaCloud", "VidStreaming", "StreamSB", "StreamTape", "UpCloud"]
    },
    animekai: {
        label: "AnimeKai",
        path: "animekai",
        className: "AnimeKai",
        servers: ["MegaCloud", "VidCloud", "VidStreaming", "StreamSB", "StreamTape", "UpCloud"]
    },
    kickassanime: {
        label: "KickAssAnime",
        path: "kickassanime",
        className: "KickAssAnime",
        servers: ["BirdStream", "DuckStream", "VidStreaming"]
    },
    animesaturn: {
        label: "AnimeSaturn",
        path: "animesaturn",
        className: "AnimeSaturn",
        servers: []
    },
    animeunity: {
        label: "AnimeUnity",
        path: "animeunity",
        className: "AnimeUnity",
        servers: []
    },
    animesama: {
        label: "AnimeSama",
        path: "animesama",
        className: "AnimeSama",
        servers: []
    },
    consumetpahe: {
        label: "Consumet Pahe",
        path: "animepahe",
        className: "AnimePahe",
        servers: []
    }
};

const CONSUMET_ANIME_ALIASES = {
    gogo: "gogoanime",
    gogoplay: "gogoanime",
    zoro: "hianime",
    "zoro/hianime": "hianime",
    "zoro-hianime": "hianime",
    aniwatch: "hianime",
    anix: "animekai",
    saturn: "animesaturn",
    unity: "animeunity",
    sama: "animesama",
    pahe: "consumetpahe",
    animepahe: "consumetpahe",
    animepaheconsumet: "consumetpahe",
    "consumet-pahe": "consumetpahe",
    kaa: "kickassanime",
    "kickass-anime": "kickassanime"
};

function cleanBaseUrl(value) {
    return String(value || "").trim().replace(/\/+$/, "");
}

// ═════════════════════════════════════════════════════════════════════════════
//  APP VERSION MANIFEST
//  The apkUrl is sourced from site/app-version.json — the single source of truth.
//  Never hardcode a version-specific GitHub Release URL here.
// ═════════════════════════════════════════════════════════════════════════════

function buildAppVersionPayload() {
    const appVersionPath = path.join(SITE_DIR, "app-version.json");
    const apkPath = path.join(SITE_DIR, "downloads", "novelapp-android.apk");
    let payload = {
        versionCode: 25,
        versionName: "1.24",
        apkUrl: ANDROID_APK_URL,
        tvApkUrl: ANDROID_TV_APK_URL,
        desktopUrl: DESKTOP_INSTALLER_URL,
        ipaUrl: `${PUBLIC_APP_URL}/downloads/novelapp-ios.ipa`,
        // Per-platform version overrides — TV, Windows EXE, and iOS ship on
        // their OWN tracks. When absent the clients fall back to the top-level
        // Android values. ⚠️ Each per-platform versionCode MUST equal the
        // versionCode that platform actually builds with, or that platform
        // will show a false "update available" prompt.
        tvVersionCode: null,
        tvVersionName: null,
        tvReleaseNotes: null,
        desktopVersionCode: null,
        desktopVersionName: null,
        desktopReleaseNotes: null,
        iosVersionCode: null,
        iosVersionName: null,
        iosReleaseNotes: null,
        releaseNotes: [],
        forceUpdate: false
    };

    if (fs.existsSync(appVersionPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(appVersionPath, "utf8"));
            if (parsed && typeof parsed === "object") {
                payload = {...payload, ...parsed };
            }
        } catch (error) {
            console.warn(`[app-version] Failed to parse ${appVersionPath}: ${error.message || error}`);
        }
    }

    // If the APK is physically present on disk (git LFS), compute live checksums.
    // Otherwise, trust the apkUrl, apkBytes, and apkSha256 from site/app-version.json.
    if (fs.existsSync(apkPath) && fs.statSync(apkPath).isFile()) {
        const stat = fs.statSync(apkPath);
        const buffer = fs.readFileSync(apkPath);
        payload.apkBytes = stat.size;
        payload.apkSha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    }
    // NOTE: Never overwrite payload.apkUrl here — the JSON manifest always wins.

    return payload;
}

function ensureDataFile() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(DATA_FILE)) {
        writeData({ users: [], sessions: [] });
    }
}

function readData() {
    ensureDataFile();
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
}

function writeData(data) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2));
    fs.renameSync(tmpFile, DATA_FILE);
}

function supabaseEnabled() {
    return Boolean(SUPABASE_URL && SUPABASE_SECRET_KEY);
}

async function supabaseRequest(pathname, { method = "GET", body, prefer } = {}) {
    const headers = {
        apikey: SUPABASE_SECRET_KEY,
        authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        accept: "application/json"
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (prefer) headers.prefer = prefer;
    const response = await fetch(`${SUPABASE_URL}/rest/v1/${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    if (!response.ok) {
        throw new Error(`Supabase ${method} ${pathname} failed (${response.status}): ${text || response.statusText}`);
    }
    return text ? JSON.parse(text) : null;
}

function dbUserToApp(row) {
    if (!row) return null;
    return {
        id: row.id,
        username: row.username,
        email: row.email,
        passwordSalt: row.password_salt,
        passwordHash: row.password_hash,
        recoverySecretHash: row.recovery_secret_hash,
        plan: row.plan || "free",
        billingStatus: row.billing_status || "none",
        paidUntil: row.paid_until || null,
        createdAt: row.created_at
    };
}

function appUserToDb(user) {
    return {
        id: user.id,
        username: user.username,
        email: user.email,
        password_salt: user.passwordSalt,
        password_hash: user.passwordHash,
        recovery_secret_hash: user.recoverySecretHash || null,
        plan: user.plan || "free",
        billing_status: user.billingStatus || "none",
        paid_until: user.paidUntil || null,
        created_at: user.createdAt || new Date().toISOString()
    };
}

async function findSupabaseUserByEmail(email) {
    const rows = await supabaseRequest(`novel_users?email=eq.${encodeURIComponent(email)}&select=*`);
    return dbUserToApp(Array.isArray(rows) && rows.length > 0 ? rows[0] : null);
}

async function findSupabaseUserByRecoveryHash(recoverySecretHash) {
    const rows = await supabaseRequest(`novel_users?recovery_secret_hash=eq.${encodeURIComponent(recoverySecretHash)}&select=*`);
    return dbUserToApp(Array.isArray(rows) && rows.length > 0 ? rows[0] : null);
}

async function findSupabaseUserById(id) {
    const rows = await supabaseRequest(`novel_users?id=eq.${encodeURIComponent(id)}&select=*`);
    return dbUserToApp(Array.isArray(rows) && rows.length > 0 ? rows[0] : null);
}

async function insertSupabaseUser(user) {
    const rows = await supabaseRequest("novel_users", {
        method: "POST",
        prefer: "return=representation",
        body: appUserToDb(user)
    });
    await supabaseRequest("novel_user_states?on_conflict=user_id", {
        method: "POST",
        prefer: "resolution=merge-duplicates",
        body: {
            user_id: user.id,
            state: normalizeUserState(user.state),
            updated_at: new Date().toISOString()
        }
    });
    return dbUserToApp(Array.isArray(rows) && rows.length > 0 ? rows[0] : null);
}

async function updateSupabaseUser(id, patch) {
    const rows = await supabaseRequest(`novel_users?id=eq.${encodeURIComponent(id)}`, {
        method: "PATCH",
        prefer: "return=representation",
        body: patch
    });
    return dbUserToApp(Array.isArray(rows) && rows.length > 0 ? rows[0] : null);
}

async function createSupabaseSession(userId) {
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const now = Date.now();
    const expiresAt = new Date(now + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    // Expire the previous device before issuing a replacement session.
    await supabaseRequest(`novel_sessions?user_id=eq.${encodeURIComponent(userId)}`, { method: "DELETE" });
    await supabaseRequest("novel_sessions", {
        method: "POST",
        body: {
            token_hash: tokenHash,
            user_id: userId,
            created_at: new Date(now).toISOString(),
            expires_at: expiresAt
        }
    });
    return token;
}

async function countSupabaseActiveSessions(userId) {
    const rows = await supabaseRequest(
        `novel_sessions?user_id=eq.${encodeURIComponent(userId)}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=token_hash`
    );
    return Array.isArray(rows) ? rows.length : 0;
}

async function findSupabaseSessionUser(token) {
    if (!token) return null;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const rows = await supabaseRequest(
        `novel_sessions?token_hash=eq.${encodeURIComponent(tokenHash)}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=user_id`
    );
    const userId = Array.isArray(rows) && rows.length > 0 && rows[0].user_id ? rows[0].user_id : null;
    return userId ? findSupabaseUserById(userId) : null;
}

async function removeSupabaseSession(token) {
    if (!token) return;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    await supabaseRequest(`novel_sessions?token_hash=eq.${encodeURIComponent(tokenHash)}`, { method: "DELETE" });
}

async function getSupabaseUserState(userId) {
    const rows = await supabaseRequest(`novel_user_states?user_id=eq.${encodeURIComponent(userId)}&select=state`);
    const state = Array.isArray(rows) && rows.length > 0 && rows[0].state ? rows[0].state : {};
    return normalizeUserState(state);
}

async function putSupabaseUserState(userId, state) {
    const merged = normalizeUserState(state);
    await supabaseRequest("novel_user_states?on_conflict=user_id", {
        method: "POST",
        prefer: "resolution=merge-duplicates",
        body: {
            user_id: userId,
            state: merged,
            updated_at: new Date().toISOString()
        }
    });
    return merged;
}

function seedPremiumUserInFile(data) {
    const email = PREMIUM_SEED_EMAIL;
    const existing = data.users.find((user) => user.email === email);
    if (existing) {
        existing.username = existing.username || PREMIUM_SEED_USERNAME;
        existing.plan = "premium";
        existing.billingStatus = "active";
        existing.paidUntil = null;
        return existing;
    }
    const passwordRecord = hashPassword(PREMIUM_SEED_PASSWORD);
    const user = {
        id: crypto.randomUUID(),
        username: PREMIUM_SEED_USERNAME,
        email,
        passwordSalt: passwordRecord.salt,
        passwordHash: passwordRecord.hash,
        recoverySecretHash: null,
        plan: "premium",
        billingStatus: "active",
        paidUntil: null,
        state: normalizeUserState({}),
        createdAt: new Date().toISOString()
    };
    data.users.push(user);
    return user;
}

async function ensurePremiumSeedUser() {
    if (supabaseEnabled()) {
        await migrateFileUsersToSupabase();
        const existing = await findSupabaseUserByEmail(PREMIUM_SEED_EMAIL);
        if (existing) {
            if (!isPremiumUser(existing)) {
                await updateSupabaseUser(existing.id, { plan: "premium", billing_status: "active", paid_until: null });
            }
        } else {
            const passwordRecord = hashPassword(PREMIUM_SEED_PASSWORD);
            await insertSupabaseUser({
                id: crypto.randomUUID(),
                username: PREMIUM_SEED_USERNAME,
                email: PREMIUM_SEED_EMAIL,
                passwordSalt: passwordRecord.salt,
                passwordHash: passwordRecord.hash,
                recoverySecretHash: null,
                plan: "premium",
                billingStatus: "active",
                paidUntil: null,
                state: normalizeUserState({}),
                createdAt: new Date().toISOString()
            });
        }
        for (const email of COMPLIMENTARY_PREMIUM_EMAILS) {
            const user = await findSupabaseUserByEmail(email);
            if (user && (!billingPlanFor(user.plan).premium || user.billingStatus !== "active" || user.paidUntil)) {
                await updateSupabaseUser(user.id, { plan: "premium", billing_status: "active", paid_until: null });
            }
        }
        return;
    }
    const data = readData();
    seedPremiumUserInFile(data);
    for (const email of COMPLIMENTARY_PREMIUM_EMAILS) {
        const user = data.users.find((item) => String(item.email || "").toLowerCase() === email);
        if (user) {
            user.plan = "premium";
            user.billingStatus = "active";
            user.paidUntil = null;
        }
    }
    writeData(data);
}

async function migrateFileUsersToSupabase() {
    if (legacySupabaseMigrationDone) return;
    if (!fs.existsSync(DATA_FILE)) {
        legacySupabaseMigrationDone = true;
        return;
    }
    const data = readData();
    if (!Array.isArray(data.users) || data.users.length === 0) {
        legacySupabaseMigrationDone = true;
        return;
    }
    for (const fileUser of data.users) {
        const email = normalizeEmail(fileUser.email);
        if (!email) continue;
        if (!fileUser.passwordSalt || !fileUser.passwordHash) continue;
        const existing = await findSupabaseUserByEmail(email);
        if (existing) {
            const existingState = await getSupabaseUserState(existing.id);
            await putSupabaseUserState(existing.id, mergeUserState(existingState, fileUser.state || {}));
            continue;
        }
        await insertSupabaseUser({
            id: fileUser.id || crypto.randomUUID(),
            username: fileUser.username || email.split("@")[0] || "Reader",
            email,
            passwordSalt: fileUser.passwordSalt,
            passwordHash: fileUser.passwordHash,
            recoverySecretHash: fileUser.recoverySecretHash || null,
            plan: fileUser.plan || "free",
            billingStatus: fileUser.billingStatus || "none",
            paidUntil: fileUser.paidUntil || null,
            state: normalizeUserState(fileUser.state || {}),
            createdAt: fileUser.createdAt || new Date().toISOString()
        });
    }
    legacySupabaseMigrationDone = true;
}

function normalizeEmail(email) {
    return String(email || "").trim().toLowerCase();
}

function publicUser(user) {
    const plan = billingPlanFor(user && user.plan ? user.plan : "free");
    return {
        id: user.id,
        username: user.username,
        email: user.email,
        plan: plan.id,
        billingStatus: user.billingStatus || "none",
        paidUntil: user.paidUntil || null,
        createdAt: user.createdAt,
        maxDevices: userMaxDevices(user),
        isPremium: isPremiumUser(user)
    };
}

function billingPlanFor(planId) {
    const clean = String(planId || "free").trim().toLowerCase();
    if (clean === "premium") return BILLING_PLANS[DEFAULT_PREMIUM_PLAN_ID];
    return BILLING_PLANS[clean] || BILLING_PLANS.free;
}

function availableBillingPlans(currency) {
    return [
        BILLING_PLANS[DEFAULT_PREMIUM_PLAN_ID],
        BILLING_PLANS.premium_unlimited
    ].map((plan) => planForClient(plan, currency));
}

function isPremiumUser(user) {
    if (!user) return false;
    if (user.email === PREMIUM_SEED_EMAIL || COMPLIMENTARY_PREMIUM_EMAILS.has(String(user.email || "").trim().toLowerCase())) return true;
    if (!billingPlanFor(user.plan).premium) return false;
    if ((user.billingStatus || "none") !== "active") return false;
    if (!user.paidUntil) return true;
    return Date.parse(user.paidUntil) > Date.now();
}

function userMaxDevices(user) {
    // Every plan permits one active login per account.
    return 1;
}

// ── Free-tier episode lock (server-side, mirrors the Android TV app) ────
// Free users may play only the first EPISODIC_FREE_FRACTION of a series'
// episodes (min 1); everything else returns HTTP 402 PREMIUM_REQUIRED.
// Guests (no session) count as free tier. Premium plans bypass the gate.
// The server learns each series' episode count from its own /content/chapters
// responses, so the client cannot forge the total.
const EPISODIC_VIDEO_KINDS = new Set(["anime", "donghua", "tv", "cartoon", "kdrama", "classic", "nigerian"]);
const chapterTimelineCache = new Map(); // normalized detailUrl -> [{seasonNumber, chapterNumber}]
const CHAPTER_TIMELINE_CACHE_MAX = 500;
const freeAnimeEpisodeIds = new Map(); // providerKey -> Set of episode ids served to free users
const FREE_ANIME_EPISODE_ID_CAP = 4000;

function normalizeEpisodeNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function freeEpisodeLimitFor(totalEpisodes) {
    const total = Number(totalEpisodes) || 0;
    if (total <= 1) return 0;
    return Math.max(1, Math.floor(total * EPISODIC_FREE_FRACTION));
}

function normalizeTimelineKey(detailUrl) {
    return String(detailUrl || "").trim().toLowerCase();
}

function rememberChapterTimeline(detailUrl, chapters) {
    const key = normalizeTimelineKey(detailUrl);
    if (!key || !Array.isArray(chapters) || chapters.length < 2) return;
    if (chapterTimelineCache.size >= CHAPTER_TIMELINE_CACHE_MAX) {
        const oldest = chapterTimelineCache.keys().next().value;
        if (oldest !== undefined) chapterTimelineCache.delete(oldest);
    }
    chapterTimelineCache.set(key, chapters.map((chapter) => ({
        seasonNumber: normalizeEpisodeNumber(chapter && chapter.seasonNumber) || 1,
        chapterNumber: normalizeEpisodeNumber(chapter && chapter.chapterNumber)
    })));
}

// Resolves the signed-in user from the bearer token without failing when the
// request is a guest (no token / expired session) — guests get free tier.
async function resolveOptionalUser(request) {
    const token = getBearerToken(request);
    if (!token) return null;
    try {
        return supabaseEnabled()
            ? await findSupabaseSessionUser(token)
            : findSessionUser(readData(), token);
    } catch (error) {
        return null;
    }
}

// Episodic = anything in the set that is not a TMDB movie (kind strings vary
// across clients — "tv", "video", "nigerian" — so the URL marker decides).
function isEpisodicGateKind(kind, detailUrl) {
    const normalized = normalizeContentType(kind);
    if (!EPISODIC_VIDEO_KINDS.has(normalized)) return false;
    return !/^tmdb:\/\/movie\//.test(String(detailUrl || "").trim().toLowerCase());
}

// Returns null when playback is allowed, otherwise a state object describing
// the lock. The absolute position inside the cached chapter timeline is
// preferred (multi-season shows), falling back to the raw episode number.
function episodeGateState(user, kind, detailUrl, season, episode) {
    // Movies are included for free accounts; only episodic series are gated.
    if (normalizeContentType(kind) === "movies" || /^tmdb:\/\/movies\//i.test(String(detailUrl || "").trim())) return null;
    if (isPremiumUser(user)) return null;
    if (!isEpisodicGateKind(kind, detailUrl)) return null;
    const timeline = chapterTimelineCache.get(normalizeTimelineKey(detailUrl));
    const total = timeline ? timeline.length : 0;
    if (total <= 1) return null;
    const limit = freeEpisodeLimitFor(total);
    let position = 0;
    if (timeline) {
        const wantedSeason = normalizeEpisodeNumber(season) || 1;
        const wantedEpisode = normalizeEpisodeNumber(episode);
        const index = timeline.findIndex((entry) =>
            (entry.seasonNumber || 1) === wantedSeason && entry.chapterNumber === wantedEpisode);
        if (index >= 0) position = index + 1;
    }
    if (!position) position = normalizeEpisodeNumber(episode);
    if (!position || position <= limit) return null;
    return { freeEpisodeLimit: limit, totalEpisodes: total, episode: position };
}

function premiumRequiredError(state) {
    const error = new Error(
        `Free tier includes only the first ${state.freeEpisodeLimit} of ${state.totalEpisodes} episodes. Go Premium to unlock every episode.`
    );
    error.statusCode = 402;
    error.code = "PREMIUM_REQUIRED";
    error.upgrade = {
        freeEpisodeLimit: state.freeEpisodeLimit,
        totalEpisodes: state.totalEpisodes,
        episode: state.episode,
        plans: availableBillingPlans()
    };
    return error;
}

// Marks the chapters a free user cannot play and reports the lock metadata.
function applyEpisodeLocks(user, kind, detailUrl, chapters) {
    const list = Array.isArray(chapters) ? chapters : [];
    const total = list.length;
    const limit = freeEpisodeLimitFor(total);
    const gatedKind = isEpisodicGateKind(kind, detailUrl);
    if (gatedKind) {
        rememberChapterTimeline(detailUrl, list);
    }
    const isPremium = isPremiumUser(user);
    const gated = !isPremium && limit > 0 && gatedKind;
    if (!gated) {
        return { chapters: list, freeEpisodeLimit: null, lockedCount: 0, premium: isPremium };
    }
    return {
        chapters: list.map((chapter, index) => (index >= limit ? { ...chapter, locked: true } : chapter)),
        freeEpisodeLimit: limit,
        lockedCount: Math.max(0, total - limit),
        premium: isPremium
    };
}

// Free users only ever receive the first N consumet episode ids — anything
// outside the served set is refused, so locked ids cannot be enumerated.
function gateConsumetEpisodeList(user, providerKey, payload) {
    if (!payload || !Array.isArray(payload.episodes) || isPremiumUser(user)) return payload;
    const total = payload.episodes.length;
    const limit = freeEpisodeLimitFor(total);
    if (limit <= 0) return payload;
    let registry = freeAnimeEpisodeIds.get(providerKey);
    if (!registry) {
        registry = new Set();
        freeAnimeEpisodeIds.set(providerKey, registry);
    }
    if (registry.size > FREE_ANIME_EPISODE_ID_CAP) registry.clear();
    payload.episodes.slice(0, limit).forEach((entry) => {
        const id = entry && (entry.id != null ? entry.id : (entry.episodeId != null ? entry.episodeId : entry.url));
        if (id != null) registry.add(String(id));
    });
    return {
        ...payload,
        episodes: payload.episodes.slice(0, limit),
        freeEpisodeLimit: limit,
        lockedCount: Math.max(0, total - limit)
    };
}

function assertConsumetEpisodeAllowed(user, provider, episodeId) {
    if (isPremiumUser(user)) return;
    const config = consumetAnimeProvider(provider);
    const registry = config ? freeAnimeEpisodeIds.get(config.key) : null;
    if (!registry || registry.size === 0) {
        const error = new Error("Free tier streaming starts from the episode list. Reopen the episode from its title, or go Premium for direct access.");
        error.statusCode = 402;
        error.code = "PREMIUM_REQUIRED";
        error.upgrade = { plans: availableBillingPlans() };
        throw error;
    }
    if (episodeId != null && !registry.has(String(episodeId))) {
        throw premiumRequiredError({
            freeEpisodeLimit: registry.size,
            totalEpisodes: registry.size,
            episode: episodeId
        });
    }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("base64")) {
    const hash = crypto
        .pbkdf2Sync(String(password), salt, PASSWORD_ITERATIONS, PASSWORD_KEY_LENGTH, PASSWORD_DIGEST)
        .toString("base64");

    return { salt, hash };
}

function hashRecoverySecret(secret) {
    return crypto
        .createHash("sha256")
        .update(`novelapp-recovery-v1:${String(secret || "").trim().toLowerCase()}`)
        .digest("hex");
}

function passwordMatches(password, salt, expectedHash) {
    const actual = Buffer.from(hashPassword(password, salt).hash, "base64");
    const expected = Buffer.from(expectedHash, "base64");

    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function createSession(data, userId) {
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const now = Date.now();
    const expiresAt = now + SESSION_DAYS * 24 * 60 * 60 * 1000;

    data.sessions = data.sessions.filter((session) => session.expiresAt > now && session.userId !== userId);
    data.sessions.push({
        tokenHash,
        userId,
        createdAt: new Date(now).toISOString(),
        expiresAt
    });

    return token;
}

function countActiveFileSessions(data, userId) {
    const now = Date.now();
    data.sessions = data.sessions.filter((session) => session.expiresAt > now);
    return data.sessions.filter((session) => session.userId === userId).length;
}

async function assertCanCreateSession(user) {
    if (supabaseEnabled()) {
        await supabaseRequest(`novel_sessions?user_id=eq.${encodeURIComponent(user.id)}`, { method: "DELETE" });
        return;
    }
    const data = readData();
    data.sessions = data.sessions.filter((session) => session.userId !== user.id && session.expiresAt > Date.now());
    writeData(data);
}

function getBearerToken(request) {
    const header = request.headers.authorization || "";
    const [scheme, token] = header.split(" ");
    return scheme && scheme.toLowerCase() === "bearer" ? token : null;
}

function findSessionUser(data, token) {
    if (!token) return null;

    const now = Date.now();
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const session = data.sessions.find(
        (item) => item.tokenHash === tokenHash && item.expiresAt > now
    );

    if (!session) return null;
    return data.users.find((user) => user.id === session.userId) || null;
}

function removeSession(data, token) {
    if (!token) return;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    data.sessions = data.sessions.filter((session) => session.tokenHash !== tokenHash);
}

const ALLOWED_ORIGINS = [
    "https://novelapp1.onrender.com",
    "http://localhost:3000",
    "http://localhost:8080",
    "http://localhost:5173"
];

function getCorsHeaders(request) {
    const origin = request && request.headers ? request.headers["origin"] : null;
    const allowedOrigin = (origin && (ALLOWED_ORIGINS.includes(origin) || origin.endsWith(".onrender.com"))) ?
        origin :
        "*";

    return {
        "access-control-allow-origin": allowedOrigin,
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": "Content-Type, Authorization, Accept, X-Requested-With",
        "access-control-max-age": "86400"
    };
}

function sendJson(response, statusCode, payload, request = null) {
    const cors = getCorsHeaders(request);
    response.writeHead(statusCode, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...cors
    });
    response.end(JSON.stringify(payload));
}

function sendError(response, statusCode, message, request = null) {
    sendJson(response, statusCode, { error: message }, request);
}

function sendApiData(response, statusCode, data) {
    sendJson(response, statusCode, { ok: statusCode >= 200 && statusCode < 300, data, error: null });
}

function sendApiError(response, statusCode, message) {
    sendJson(response, statusCode, { ok: false, data: null, error: message });
}

function readBody(request) {
    return new Promise((resolve, reject) => {
        let body = "";

        request.on("data", (chunk) => {
            body += chunk;
            if (body.length > 512 * 1024) {
                request.destroy();
                reject(new Error("Request body is too large."));
            }
        });

        request.on("end", () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch {
                reject(new Error("Invalid JSON body."));
            }
        });

        request.on("error", reject);
    });
}

function normalizeSubtitleSource(source) {
    const raw = String(source || "").trim().toLowerCase();
    if (["opensubtitles", "open-subtitles", "sub2", "sub_2"].includes(raw)) return "opensubtitles";
    if (["subdl", "sub-dl", "sub3", "sub_3"].includes(raw)) return "subdl";
    return "";
}

function subtitleLanguageLabel(language) {
    const code = String(language || "en").trim().toLowerCase();
    const map = {
        en: "EN",
        zh: "CN",
        id: "ID",
        ja: "JP",
        ko: "KR",
        es: "ES",
        fr: "FR",
        pt: "PT",
        ar: "AR"
    };
    return map[code] || code.toUpperCase();
}

function subdlLanguageCode(language) {
    const code = String(language || "en").trim().toLowerCase();
    return code === "zh" ? "ZH" : code.toUpperCase();
}

function subtitleSearchContext(body) {
    const rawTitle = String(body.title || body.query || "").trim();
    const year = Number(body.year || 0) || null;
    const season = Number(body.season || 0) || null;
    const episode = Number(body.episode || 0) || null;
    const kind = String(body.contentKind || body.kind || "").trim().toLowerCase();
    const type = kind === "movie" ? "movie" : (season || episode || ["anime", "donghua", "tv", "kdrama", "cartoon", "classic"].includes(kind) ? "tv" : null);
    return {
        title: rawTitle,
        year,
        season,
        episode,
        type
    };
}

async function handleSubtitleResolve(request, response) {
    if (request.method !== "POST") return sendApiError(response, 405, "Subtitle route requires POST.");
    try {
        const body = await readBody(request);
        const source = normalizeSubtitleSource(body.source);
        const language = String(body.language || "en").trim().toLowerCase() || "en";
        const context = subtitleSearchContext(body);

        if (!source) return sendApiError(response, 400, "Unsupported subtitle source.");
        if (!context.title) return sendApiError(response, 400, "Subtitle title is required.");

        const result = source === "opensubtitles" ?
            await fetchOpenSubtitlesTrack(context, language) :
            await fetchSubdlTrack(context, language);
        return sendApiData(response, 200, result);
    } catch (error) {
        return sendApiError(response, 400, error.message || "Subtitle lookup failed.");
    }
}

async function fetchOpenSubtitlesTrack(context, language) {
    if (!OPENSUBTITLES_API_KEY) {
        return { tracksJson: null, message: "OpenSubtitles key is not configured on Render." };
    }

    const headers = await openSubtitlesHeaders();
    const url = new URL("https://api.opensubtitles.com/api/v1/subtitles");
    url.searchParams.set("query", context.title);
    url.searchParams.set("languages", language);
    url.searchParams.set("order_by", "download_count");
    url.searchParams.set("order_direction", "desc");
    if (context.year) url.searchParams.set("year", String(context.year));
    if (context.season) url.searchParams.set("season_number", String(context.season));
    if (context.episode) url.searchParams.set("episode_number", String(context.episode));

    const payload = await fetchJson(url.toString(), { headers });
    const results = payload && Array.isArray(payload.data) ? payload.data : [];
    for (const item of results) {
        const attributes = (item && item.attributes) || item || {};
        const files = Array.isArray(attributes.files) ? attributes.files : [];
        for (const file of files) {
            const fileId = Number((file && file.file_id) || 0);
            if (!fileId) continue;
            const fileName = String(file.file_name || attributes.release || "OpenSubtitles");
            const tracksJson = await downloadOpenSubtitlesTrack(fileId, fileName, language, headers).catch(() => null);
            if (tracksJson) return { tracksJson, message: "OpenSubtitles subtitles loaded." };
        }
        const fileId = Number(attributes.file_id || (item && item.file_id) || 0);
        if (fileId) {
            const fileName = String(attributes.file_name || attributes.release || "OpenSubtitles");
            const tracksJson = await downloadOpenSubtitlesTrack(fileId, fileName, language, headers).catch(() => null);
            if (tracksJson) return { tracksJson, message: "OpenSubtitles subtitles loaded." };
        }
    }

    return { tracksJson: null, message: `No OpenSubtitles ${subtitleLanguageLabel(language)} subtitles found.` };
}

async function openSubtitlesHeaders() {
    const headers = {
        "Api-Key": OPENSUBTITLES_API_KEY,
        "Accept": "application/json",
        "User-Agent": "NovelApp Render"
    };
    if (OPENSUBTITLES_USERNAME && OPENSUBTITLES_PASSWORD) {
        const login = await fetchJson("https://api.opensubtitles.com/api/v1/login", {
            method: "POST",
            headers: {
                ...headers,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                username: OPENSUBTITLES_USERNAME,
                password: OPENSUBTITLES_PASSWORD
            })
        }).catch(() => null);
        if (login && login.token) headers.Authorization = `Bearer ${login.token}`;
    }
    return headers;
}

async function downloadOpenSubtitlesTrack(fileId, fileName, language, headers) {
    const payload = await fetchJson("https://api.opensubtitles.com/api/v1/download", {
        method: "POST",
        headers: {
            ...headers,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({ file_id: fileId })
    });
    const link = (payload && payload.link) || (payload && payload.download_link) || (payload && payload.url);
    if (!link) return null;
    const bytes = await fetchBuffer(link, {
        "Accept": "*/*",
        "User-Agent": "NovelApp Render"
    });
    return subtitleBytesToTrackJson(bytes, fileName, link, language, "OpenSubtitles");
}

async function fetchSubdlTrack(context, language) {
    if (!SUBDL_API_KEY) {
        return { tracksJson: null, message: "SubDL key is not configured on Render." };
    }

    const url = new URL("https://api.subdl.com/api/v1/subtitles");
    url.searchParams.set("api_key", SUBDL_API_KEY);
    url.searchParams.set("film_name", context.title);
    url.searchParams.set("languages", subdlLanguageCode(language));
    url.searchParams.set("subs_per_page", "10");
    url.searchParams.set("unpack", "1");
    url.searchParams.set("client", "novelapp_render");
    if (context.type) url.searchParams.set("type", context.type);
    if (context.year) url.searchParams.set("year", String(context.year));
    if (context.season) url.searchParams.set("season_number", String(context.season));
    if (context.episode) url.searchParams.set("episode_number", String(context.episode));

    const payload = await fetchJson(url.toString(), {
        headers: {
            "Accept": "application/json",
            "User-Agent": "NovelApp Render"
        }
    });
    if (payload && payload.status === false) {
        return { tracksJson: null, message: String(payload.error || payload.message || "SubDL subtitle search failed.") };
    }

    const candidates = collectSubdlCandidates(payload, context);
    for (const candidate of candidates) {
        const downloadUrl = toSubdlDownloadUrl(candidate.url);
        const bytes = await fetchBuffer(downloadUrl, {
            "Accept": "*/*",
            "User-Agent": "NovelApp Render",
            "x-api-key": SUBDL_API_KEY
        }).catch(() => null);
        if (!bytes) continue;
        const tracksJson = subtitleBytesToTrackJson(bytes, candidate.name, downloadUrl, language, "SubDL");
        if (tracksJson) return { tracksJson, message: "SubDL subtitles loaded." };
    }

    return { tracksJson: null, message: `No SubDL ${subtitleLanguageLabel(language)} subtitles found.` };
}

function collectSubdlCandidates(payload, context) {
    const subtitles = payload && Array.isArray(payload.subtitles) ? payload.subtitles : [];
    const exact = [];
    const fallback = [];

    for (const subtitle of subtitles) {
        const target = subdlMatchesEpisode(subtitle, context) ? exact : fallback;
        for (const key of["unpack_files", "unpacked_files", "files"]) {
            const files = subtitle && Array.isArray(subtitle[key]) ? subtitle[key] : [];
            for (const file of files) {
                if (!subdlMatchesEpisode(file, context)) continue;
                const url = firstString(file, ["url", "download_url", "download", "subtitle_url", "path"]);
                if (url) target.push({ url, name: firstString(file, ["name", "file_name", "release_name"]) || "SubDL" });
            }
        }
        const url = firstString(subtitle, ["url", "download_url", "download", "subtitle_url", "path"]);
        if (url) target.push({ url, name: firstString(subtitle, ["name", "file_name", "release_name"]) || "SubDL" });
    }

    return exact.length ? exact : fallback;
}

function firstString(source, keys) {
    for (const key of keys) {
        const value = source && source[key];
        if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
}

function subdlMatchesEpisode(value, context) {
    const wanted = Number(context.episode || 0);
    if (!wanted) return true;
    const episode = Number((value && value.episode) || 0);
    const from = Number((value && value.episode_from) || 0);
    const end = Number((value && value.episode_end) || 0);
    if (episode) return episode === wanted;
    if (from && end) return wanted >= from && wanted <= end;
    return true;
}

function toSubdlDownloadUrl(value) {
    const url = String(value || "").trim();
    if (/^https?:\/\//i.test(url)) return url;
    if (url.startsWith("/")) return `https://dl.subdl.com${url}`;
    return `https://dl.subdl.com/${url}`;
}

function subtitleBytesToTrackJson(bytes, fileName, sourceUrl, language, provider) {
    const payload = extractSubtitlePayload(bytes, fileName, sourceUrl);
    if (!payload) return null;
    const text = payload.bytes.toString("utf8");
    const webVtt = payload.name.toLowerCase().endsWith(".vtt") || text.trimStart().toUpperCase().startsWith("WEBVTT") ?
        normalizeWebVtt(text) :
        srtToWebVtt(text);
    const dataUri = `data:text/vtt;base64,${Buffer.from(webVtt, "utf8").toString("base64")}`;
    return JSON.stringify([{
        file: dataUri,
        label: `${provider} ${subtitleLanguageLabel(language)}`,
        srclang: language,
        kind: "captions"
    }]);
}

function extractSubtitlePayload(bytes, fileName, sourceUrl) {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
    if (isZipPayload(bytes) || String(sourceUrl || "").split("?")[0].toLowerCase().endsWith(".zip")) {
        const fromZip = extractSubtitleFromZip(bytes);
        if (fromZip) return fromZip;
    }
    const name = String(fileName || sourceUrl || "subtitle.srt").split("?")[0].split("/").pop() || "subtitle.srt";
    const lower = name.toLowerCase();
    if (lower.endsWith(".vtt") || lower.endsWith(".srt") || lower.endsWith(".txt") || isLikelyTextSubtitle(bytes)) {
        return { name, bytes };
    }
    return null;
}

function isZipPayload(bytes) {
    return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

function extractSubtitleFromZip(bytes) {
    let offset = 0;
    let fallback = null;
    while (offset + 30 < bytes.length) {
        if (bytes.readUInt32LE(offset) !== 0x04034b50) {
            offset += 1;
            continue;
        }
        const compression = bytes.readUInt16LE(offset + 8);
        const compressedSize = bytes.readUInt32LE(offset + 18);
        const nameLength = bytes.readUInt16LE(offset + 26);
        const extraLength = bytes.readUInt16LE(offset + 28);
        const nameStart = offset + 30;
        const dataStart = nameStart + nameLength + extraLength;
        const dataEnd = dataStart + compressedSize;
        if (dataStart > bytes.length || dataEnd > bytes.length || compressedSize <= 0) break;
        const name = bytes.slice(nameStart, nameStart + nameLength).toString("utf8");
        const lower = name.toLowerCase();
        if (lower.endsWith(".srt") || lower.endsWith(".vtt")) {
            const compressed = bytes.slice(dataStart, dataEnd);
            let fileBytes = null;
            if (compression === 0) fileBytes = compressed;
            if (compression === 8) fileBytes = zlib.inflateRawSync(compressed);
            if (fileBytes) {
                const candidate = { name, bytes: fileBytes };
                if (lower.endsWith(".srt")) return candidate;
                if (!fallback) fallback = candidate;
            }
        }
        offset = dataEnd;
    }
    return fallback;
}

function isLikelyTextSubtitle(bytes) {
    const head = bytes.slice(0, 256).toString("utf8").trimStart();
    return /^WEBVTT/i.test(head) || head.includes("-->");
}

function srtToWebVtt(text) {
    const normalized = stripBom(String(text || "")).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (/^\s*WEBVTT/i.test(normalized)) return normalizeWebVtt(normalized);
    const cues = normalized
        .replace(/^\s*\d+\s*\n(?=\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->)/gm, "")
        .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")
        .trim();
    return `WEBVTT\n\n${cues}\n`;
}

function normalizeWebVtt(text) {
    const normalized = stripBom(String(text || "")).replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    return /^WEBVTT/i.test(normalized) ? `${normalized}\n` : `WEBVTT\n\n${normalized}\n`;
}

function stripBom(value) {
    return String(value || "").replace(/^\uFEFF/, "");
}

async function fetchJson(url, options = {}, timeoutMillis = 30000) {
    const text = await fetchText(url, options, timeoutMillis);
    return JSON.parse(text);
}

async function fetchText(url, options = {}, timeoutMillis = 30000) {
    const response = await fetchWithAbort(url, options, timeoutMillis);
    const text = await response.text();
    if (!response.ok) throw new Error(text.slice(0, 180) || `HTTP ${response.status}`);
    return text;
}

async function fetchBuffer(url, headers = {}, timeoutMillis = 25000) {
    const response = await fetchWithAbort(url, { headers }, timeoutMillis);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!response.ok) throw new Error(bytes.toString("utf8").slice(0, 180) || `HTTP ${response.status}`);
    return bytes;
}

async function fetchWithAbort(url, options = {}, timeoutMillis = 30000) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMillis);
    try {
        return await fetch(url, {...options, signal: controller.signal });
    } finally {
        clearTimeout(timeout);
    }
}

function normalizeContentType(type) {
    const raw = String(type || "novels")
        .trim()
        .toLowerCase()
        .replace(/[_\s-]+/g, "");
    if (["movie", "movies", "film", "films"].includes(raw)) return "movies";
    if (["kdrama", "drama", "korean"].includes(raw)) return "kdrama";
    if (["cartoon", "cartoons"].includes(raw)) return "cartoon";
    if (["classic", "classictv", "classic-tv"].includes(raw)) return "classic";
    if (["nigerian", "nollywood", "naija"].includes(raw)) return "nigerian";
    if (["donghua", "chineseanime", "chineseanimation", "dongman", "donghua-anime", "chinesedrama"].includes(raw)) return "donghua";
    if (["chinesemovies", "chinesemovie", "chinese", "china", "cn"].includes(raw)) return "chinesemovies";
    if (["wuxia", "martialarts", "martialartsfilms", "kungfu"].includes(raw)) return "wuxia";
    if (["xianxia", "cultivation", "wuxiafantasy"].includes(raw)) return "xianxia";
    if (["indian", "india", "bollywood", "hindi", "in"].includes(raw)) return "indian";
    if (["filipino", "philippines", "pinoy", "tagalog", "ph"].includes(raw)) return "filipino";
    if (["comic", "comics"].includes(raw)) return "comic";
    if (["anime", "manga"].includes(raw)) return raw;
    // TV / episodic video kinds — the Vidaa TV sends mediaKind ("tv", "video",
    // "series"). Without this they fell through to "novels" and /content/chapters
    // returned empty for every show.
    if (["tv", "tvshow", "tvshows", "series", "television", "video", "videos", "show", "shows"].includes(raw)) return "tv";
    return "novels";
}

function contentItem({ id, title, subtitle = "", coverUrl = "", detailUrl = "", sourceName = "", kind = "novel", synopsis = "" }) {
    return { id, title, subtitle, coverUrl, detailUrl, sourceName, kind, synopsis };
}

const KNOWN_NOVELS = [
    ["my-vampire-system", "My Vampire System", "JKSManga", "WebNovel", "A weak student gains a vampire system and must survive school, war, and monsters."],
    ["renegade-immortal", "Renegade Immortal", "Er Gen", "Wuxiaworld", "Wang Lin walks a ruthless path through cultivation, revenge, and immortality.", "https://www.wuxiaworld.com/novel/renegade-immortal"],
    ["pursuit-of-truth", "Pursuit of Truth", "Er Gen", "Wuxiaworld", "Su Ming searches for identity and truth in a world of ancient power.", "https://www.wuxiaworld.com/novel/pursuit-of-the-truth"],
    ["a-will-eternal", "A Will Eternal", "Er Gen", "Wuxiaworld", "Bai Xiaochun wants to live forever and somehow keeps changing the world around him.", "https://www.wuxiaworld.com/novel/a-will-eternal"],
    ["lord-of-the-mysteries", "Lord of the Mysteries", "Cuttlefish That Loves Diving", "WebNovel", "A Victorian mystery of potions, gods, secret orders, and madness."],
    ["shadow-slave", "Shadow Slave", "Guiltythree", "WebNovel", "Sunny survives nightmare worlds while carrying a dangerous shadow bond."],
    ["omniscient-readers-viewpoint", "Omniscient Reader's Viewpoint", "Sing Shong", "WebNovel", "A reader becomes the only person who knows how the apocalypse story ends."],
    ["martial-peak", "Martial Peak", "Momo", "BoxNovel", "Yang Kai rises through martial worlds in a long cultivation journey."],
    ["coiling-dragon", "Coiling Dragon", "I Eat Tomatoes", "Wuxiaworld", "Linley trains from noble heir to world-shaking warrior and mage.", "https://www.wuxiaworld.com/novel/coiling-dragon-preview"],
    ["the-beginning-after-the-end", "The Beginning After The End", "TurtleMe", "Tapas", "A reincarnated king grows up in a magical world with new bonds and old burdens."],
    ["mother-of-learning", "Mother of Learning", "nobody103", "RoyalRoad", "A time-loop fantasy about a young mage uncovering a dangerous conspiracy.", "https://www.royalroad.com/fiction/21220/mother-of-learning"]
];

const KNOWN_MANGA = [
    ["solo-leveling", "Solo Leveling", "Chugong", "MangaDex", "The weakest hunter becomes the only player of a hidden leveling system.", "https://uploads.mangadex.org/covers/32d76d19-8a05-4db0-9fc2-e0b0648fe9d0/cover.jpg", "mangadex:32d76d19-8a05-4db0-9fc2-e0b0648fe9d0"],
    ["one-piece", "One Piece", "Eiichiro Oda", "MangaDex", "Luffy sails with his crew to find the One Piece.", ""],
    ["jujutsu-kaisen", "Jujutsu Kaisen", "Gege Akutami", "MangaDex", "Curses, sorcerers, and the dangerous vessel of Sukuna.", ""],
    ["chainsaw-man", "Chainsaw Man", "Tatsuki Fujimoto", "MangaDex", "Denji becomes Chainsaw Man and enters a brutal devil-hunting world.", ""]
];

const KNOWN_ANIME = [
    ["solo-leveling-anime", "Solo Leveling", "Action, Fantasy", "AniList", "anime", "anilist:151807", "Hunters fight in gates while Sung Jinwoo receives a leveling system.", "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx151807-2dkqG6YlBXsP.jpg"],
    ["one-piece-anime", "One Piece", "Adventure", "AniList", "anime", "anilist:21", "Luffy and the Straw Hats sail the Grand Line.", "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx21-YCDoj1EkAxFn.jpg"],
    ["dragon-ball-z", "Dragon Ball Z", "Action", "AniList", "anime", "anilist:813", "Goku and friends defend Earth from powerful enemies.", ""],
    ["my-hero-academia", "My Hero Academia", "Superhero", "AniList", "anime", "anilist:21459", "Izuku Midoriya trains to become a hero in a superpowered world.", ""]
];

const KNOWN_MEDIA = [
    ["toy-story", "Toy Story", "Movie", "TMDB", "movie", "tmdb://movie/862", "A cowboy doll feels threatened when a space ranger toy arrives.", "https://image.tmdb.org/t/p/w500/uXDfjJbdP4ijW5hWSBrPrlKpxab.jpg"],
    ["inception", "Inception", "Movie", "TMDB", "movie", "tmdb://movie/27205", "A thief enters dreams to plant an idea inside a corporate heir's mind.", "https://image.tmdb.org/t/p/w500/oYuLEt3zVCKq57qu2F8dT7NIa6f.jpg"],
    ["the-matrix", "The Matrix", "Movie", "TMDB", "movie", "tmdb://movie/603", "A hacker discovers the world he knows is a simulated reality.", "https://image.tmdb.org/t/p/w500/f89U3ADr1oiB1s9GkdPOEpXUk5H.jpg"],
    ["spider-verse", "Spider-Man: Into the Spider-Verse", "Movie", "TMDB", "movie", "tmdb://movie/324857", "Miles Morales becomes Spider-Man and meets heroes from across the multiverse.", "https://image.tmdb.org/t/p/w500/iiZZdoQBEYBv6id8su7ImL0oCbD.jpg"],
    ["teen-titans", "Teen Titans", "Cartoon", "TMDB", "cartoon", "tmdb://tv/604", "Young heroes protect Jump City while growing as a team.", "https://image.tmdb.org/t/p/w500/8JfwXjP3iLjyfDfF0ECmS2rN0aA.jpg"],
    ["avatar-last-airbender", "Avatar: The Last Airbender", "Cartoon", "TMDB", "cartoon", "tmdb://tv/246", "A young Avatar must master the elements and stop a war.", "https://image.tmdb.org/t/p/w500/cHFZA8Tlv03nKTGXhLOYOLtqoSm.jpg"],
    ["adventure-time", "Adventure Time", "Cartoon", "TMDB", "cartoon", "tmdb://tv/15260", "Finn and Jake explore a strange magical land full of danger and jokes.", "https://image.tmdb.org/t/p/w500/qk3eQ8jW4opJ48gFWYUXWaMT4l.jpg"],
    ["spongebob-squarepants", "SpongeBob SquarePants", "Cartoon", "TMDB", "cartoon", "tmdb://tv/387", "SpongeBob works, plays, and creates chaos under the sea.", "https://image.tmdb.org/t/p/w500/8v5zQ9FJ6V4t4TYNDfLSk7R4hzG.jpg"],
    ["crash-landing-on-you", "Crash Landing on You", "K-Drama", "TMDB", "kdrama", "tmdb://tv/94796", "A South Korean heiress crash lands in North Korea and meets an officer.", "https://image.tmdb.org/t/p/w500/2u8I9AzgbLGGqE4JdW6uJQO0t5C.jpg"],
    ["squid-game", "Squid Game", "K-Drama", "TMDB", "kdrama", "tmdb://tv/93405", "Desperate players enter deadly games for a life-changing prize.", "https://image.tmdb.org/t/p/w500/dDlEmu3EZ0Pgg93K2SVNLCjCSvE.jpg"],
    ["true-beauty", "True Beauty", "K-Drama", "TMDB", "kdrama", "tmdb://tv/112888", "A high school student hides her insecurities behind makeup and finds connection.", "https://image.tmdb.org/t/p/w500/sld43SJArZqlnANJGBkZyQpXHHH.jpg"],
    ["queen-of-tears", "Queen of Tears", "K-Drama", "TMDB", "kdrama", "tmdb://tv/215720", "A married couple faces crisis, love, and family pressure at the top of a business empire.", "https://image.tmdb.org/t/p/w500/1uEwVlg4L7QjOglfaXr0iM2ZJ48.jpg"],
    // ── Nigerian Nollywood Films ────────────────────────────────────────────
    ["blood-vessel", "Blood Vessel", "Nigerian, Action", "TMDB", "movie", "tmdb://movie/964385", "Passengers on a ship in WWII face a terrifying supernatural threat in the Atlantic.", "https://image.tmdb.org/t/p/w500/A3uwsWNf7LEk2vdUErLrxxgmhG.jpg"],
    ["the-wedding-party", "The Wedding Party", "Nigerian, Comedy, Romance", "TMDB", "movie", "tmdb://movie/423358", "A lavish Nigerian wedding brings chaos, family drama, and unexpected love.", "https://image.tmdb.org/t/p/w500/lHNAe1o1q0lM6st2j5fPALtDSgG.jpg"],
    ["lionheart", "Lionheart", "Nigerian, Comedy, Drama", "TMDB", "movie", "tmdb://movie/544515", "A woman takes over her father's struggling transport company and must prove herself.", "https://image.tmdb.org/t/p/w500/xo1GhglfoSiVOHVH3jqffJj0iZH.jpg"],
    ["king-of-boys", "King of Boys", "Nigerian, Crime, Drama", "TMDB", "movie", "tmdb://movie/564066", "A businesswoman and political godmother fights to maintain power in Lagos.", "https://image.tmdb.org/t/p/w500/7x3TWNv3MbFnGs3qNllW7g7OAeT.jpg"],
    ["the-figurine", "The Figurine", "Nigerian, Thriller", "TMDB", "movie", "tmdb://movie/124410", "Two friends discover a mystical figurine that brings good fortune but demands sacrifice.", "https://image.tmdb.org/t/p/w500/pBjtLCSm83WJ6lvZ5Y13A0Hggfq.jpg"],
    ["omo-ghetto-the-saga", "Omo Ghetto: The Saga", "Nigerian, Comedy", "TMDB", "movie", "tmdb://movie/749332", "Twins from the ghetto lead double lives in this action-comedy.", "https://image.tmdb.org/t/p/w500/nYgFXBqYd2CUqXGcWYYUVBiWHzr.jpg"],
    ["rattlesnake", "Rattle Snake", "Nigerian, Thriller", "TMDB", "movie", "tmdb://movie/257776", "A dark supernatural thriller rooted in Nigerian folklore and urban legend.", ""],
    ["isoken", "Isoken", "Nigerian, Romance, Comedy", "TMDB", "movie", "tmdb://movie/476543", "A Nigerian woman faces family pressure to settle down while navigating modern love.", "https://image.tmdb.org/t/p/w500/ceQxsDExHQNA6sYZqgl6TJQ6AQp.jpg"],
    ["your-excellency", "Your Excellency", "Nigerian, Comedy", "TMDB", "movie", "tmdb://movie/594192", "A comedy about a former president who struggles to adapt to civilian life.", ""],
    ["rumour-has-it", "Rumour Has It", "Nigerian, Drama", "TMDB", "movie", "tmdb://movie/693111", "A small-town rumor spirals out of control, threatening relationships and reputation.", ""]
];

function normalizeTitleKey(value) {
    return String(value || "")
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/['’]/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .replace(/\s+/g, " ");
}

function compactTitleKey(value) {
    return normalizeTitleKey(value).replace(/\s+/g, "");
}

function tmdbRegionMatches(item, normalizedType) {
    if (!item) return false;
    const language = String(item.original_language || "").toLowerCase();
    const countries = Array.isArray(item.origin_country) ? item.origin_country.map((code) => String(code || "").toUpperCase()) : [];
    if (normalizedType === "chinesemovies" || normalizedType === "wuxia" || normalizedType === "xianxia") {
        return language === "zh" || countries.includes("CN") || countries.includes("HK") || countries.includes("TW");
    }
    if (normalizedType === "indian") {
        return ["hi", "ta", "te", "ml", "bn", "mr", "pa", "gu", "kn", "ur"].includes(language) || countries.includes("IN");
    }
    if (normalizedType === "filipino") {
        return language === "tl" || language === "fil" || countries.includes("PH");
    }
    return true;
}

function tmdbRegionBoost(item, normalizedType) {
    if (tmdbRegionMatches(item, normalizedType)) return 180;
    if (normalizedType === "chinesemovies" || normalizedType === "indian" || normalizedType === "filipino" ||
        normalizedType === "wuxia" || normalizedType === "xianxia") return -220;
    return 0;
}

function tmdbResultScore(item, query, normalizedType) {
    if (!query) return Number(item.popularity || 0);

    const title = item.title || item.name || "";
    const originalTitle = item.original_title || item.original_name || "";
    const q = normalizeTitleKey(query);
    const compactQ = compactTitleKey(query);
    const titleKey = normalizeTitleKey(title);
    const originalKey = normalizeTitleKey(originalTitle);
    const compactTitle = compactTitleKey(title);
    const compactOriginal = compactTitleKey(originalTitle);
    const mediaType = item.media_type || item.__media_type || "";
    const genres = Array.isArray(item.genre_ids) ? item.genre_ids : [];

    let score = 0;
    if (titleKey === q) score += 1000;
    if (originalKey === q) score += 950;
    if (compactTitle === compactQ) score += 900;
    if (compactOriginal === compactQ) score += 850;
    if (titleKey.startsWith(q)) score += 300;
    if (originalKey.startsWith(q)) score += 260;
    if (titleKey.includes(q)) score += 180;
    if (originalKey.includes(q)) score += 160;
    if (compactTitle.includes(compactQ)) score += 140;
    if (compactOriginal.includes(compactQ)) score += 120;

    if (normalizedType === "movies" && mediaType === "movie") score += 160;
    if (normalizedType === "anime") {
        if (item.original_language === "ja") score += 80;
        if (genres.includes(16)) score += 70;
        if (mediaType === "movie" && /\b(movie|film|ova|broly|the movie)\b/i.test(query)) score += 110;
        if (mediaType === "tv" && /\b(series|season|episode|z|super|gt)\b/i.test(query)) score += 60;
    }
    score += tmdbRegionBoost(item, normalizedType);

    score += Math.min(Number(item.popularity || 0), 100);
    return score;
}

function fixtureItems(type, query = "") {
    const normalizedType = normalizeContentType(type);
    const raw = normalizedType === "manga" ? KNOWN_MANGA :
        normalizedType === "anime" ? KNOWN_ANIME :
        normalizedType === "kdrama" ? KNOWN_MEDIA.filter((item) => item[4] === "kdrama") :
        normalizedType === "cartoon" ? KNOWN_MEDIA.filter((item) => item[4] === "cartoon") :
        normalizedType === "nigerian" ? KNOWN_MEDIA.filter((item) => item[3] === "TMDB" && item[2].includes("Nigerian")) :
        normalizedType === "movies" ? KNOWN_MEDIA.filter((item) => item[4] === "movie") :
        KNOWN_NOVELS;
    const q = String(query || "").trim().toLowerCase();
    return raw
        .filter((item) => !q || `${item[1]} ${item[2]} ${item[3]}`.toLowerCase().includes(q))
        .map((item) => {
            if (normalizedType === "novels") {
                return contentItem({
                    id: item[0],
                    title: item[1],
                    subtitle: item[2],
                    sourceName: item[3],
                    kind: "novel",
                    detailUrl: item[5] || `novel://${item[0]}`,
                    synopsis: item[4],
                    coverUrl: `https://dummyimage.com/600x840/111827/42d6b5.png&text=${encodeURIComponent(item[1].slice(0, 20))}`
                });
            }
            if (normalizedType === "manga") {
                return contentItem({
                    id: item[0],
                    title: item[1],
                    subtitle: item[2],
                    sourceName: item[3],
                    kind: "manga",
                    detailUrl: item[6] || `manga://${item[0]}`,
                    synopsis: item[4],
                    coverUrl: item[5] || `https://dummyimage.com/600x840/111827/e84d8a.png&text=${encodeURIComponent(item[1].slice(0, 20))}`
                });
            }
            return contentItem({
                id: item[0],
                title: item[1],
                subtitle: item[2],
                sourceName: item[3],
                kind: item[4],
                detailUrl: item[5],
                synopsis: item[6],
                coverUrl: item[7] || `https://dummyimage.com/600x840/111827/fbbf24.png&text=${encodeURIComponent(item[1].slice(0, 20))}`
            });
        });
}

async function fetchWithTimeout(url, options = {}, timeoutMillis = 9000) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMillis);
    try {
        const response = await fetch(url, {...options, signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json();
    } finally {
        clearTimeout(timeout);
    }
}

async function anilistItems(query, page = 1) {
    const gql = query ?
        `query ($search: String, $page: Int) { Page(page: $page, perPage: 24) { media(search: $search, type: ANIME, sort: SEARCH_MATCH) { id title { romaji english } coverImage { large } genres description(asHtml: false) } } }` :
        `query ($page: Int) { Page(page: $page, perPage: 24) { media(type: ANIME, sort: TRENDING_DESC) { id title { romaji english } coverImage { large } genres description(asHtml: false) } } }`;
    const payload = await fetchWithTimeout("https://graphql.anilist.co", {
        method: "POST",
        headers: { "content-type": "application/json", "accept": "application/json" },
        body: JSON.stringify({ query: gql, variables: { search: query || undefined, page } })
    });
    const mediaList = (payload && payload.data && payload.data.Page && Array.isArray(payload.data.Page.media)) ? payload.data.Page.media : [];
    return mediaList.map((anime) => contentItem({
        id: `anilist_${anime.id}`,
        title: (anime.title && (anime.title.english || anime.title.romaji)) ? (anime.title.english || anime.title.romaji) : "Untitled anime",
        subtitle: (anime.genres || []).slice(0, 3).join(", "),
        coverUrl: (anime.coverImage && anime.coverImage.large) ? anime.coverImage.large : "",
        detailUrl: `anilist:${anime.id}`,
        sourceName: "AniList",
        kind: "anime",
        synopsis: String(anime.description || "").replace(/<[^>]+>/g, "")
    }));
}

async function tmdbItems(type, query, page = 1) {
    const token = process.env.TMDB_READ_ACCESS_TOKEN || "";
    const key = process.env.TMDB_API_KEY || "f728f7197fc9c3a7dfb35d78478d7e8e";
    if (!token && !key) return [];
    const normalizedType = normalizeContentType(type);
    // The Asian-tab regions are movie catalogs (discover/movie), so they must
    // not be labelled "tv" or the detail page treats films as series. The two
    // Chinese-genre rows (wuxia/xianxia) are movie-first too — their TV half
    // is concatenated below.
    const mediaType = (normalizedType === "movies" || normalizedType === "chinesemovies" ||
        normalizedType === "indian" || normalizedType === "filipino" ||
        normalizedType === "wuxia" || normalizedType === "xianxia") ? "movie" : "tv";
    const headers = token ? { authorization: `Bearer ${token}`, accept: "application/json" } : { accept: "application/json" };
    const apiSuffix = key && !token ? `&api_key=${encodeURIComponent(key)}` : "";

    let endpoint;
    if (query) {
        // For search with a query, use multi-search for ALL types to maximize coverage.
        // Multi-search returns both movies and TV in one call, which is essential for
        // finding results like "agency" (a movie) or "forever 2024" (a TV show/movie).
        // We then filter by media_type appropriately.
        if (normalizedType === "movies" || normalizedType === "classic" || normalizedType === "cartoon" || normalizedType === "kdrama" || normalizedType === "anime" ||
            normalizedType === "chinesemovies" || normalizedType === "indian" || normalizedType === "filipino" ||
            normalizedType === "wuxia" || normalizedType === "xianxia") {
            endpoint = `https://api.themoviedb.org/3/search/multi?query=${encodeURIComponent(query)}&page=${page}${apiSuffix}`;
        } else {
            endpoint = `https://api.themoviedb.org/3/search/${mediaType}?query=${encodeURIComponent(query)}&page=${page}${apiSuffix}`;
        }
    } else if (normalizedType === "kdrama") {
        // K-Drama: Korean origin + Korean language TV shows
        endpoint = `https://api.themoviedb.org/3/discover/tv?with_origin_country=KR&with_original_language=ko&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
    } else if (normalizedType === "cartoon") {
        // Cartoon: animation genre (16), exclude anime keyword (210024 = anime)
        endpoint = `https://api.themoviedb.org/3/discover/tv?with_genres=16&without_keywords=210024&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
    } else if (normalizedType === "donghua") {
        // Donghua: Chinese animation + Chinese-language movies/TV
        endpoint = `https://api.themoviedb.org/3/discover/tv?with_original_language=zh&with_genres=16&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
        // Fall back to mixed discover if query (handle in general logic below)
    } else if (normalizedType === "chinesemovies") {
        // Asian tab — Chinese Movies: zh-language films + HK/TW co-productions.
        endpoint = `https://api.themoviedb.org/3/discover/movie?with_original_language=zh&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
    } else if (normalizedType === "wuxia") {
        // Asian tab — Wuxia & Martial Arts: Chinese action (genre 28) films.
        endpoint = `https://api.themoviedb.org/3/discover/movie?with_original_language=zh&with_genres=28&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
    } else if (normalizedType === "xianxia") {
        // Asian tab — Xianxia & Cultivation: Chinese fantasy (genre 14) films.
        endpoint = `https://api.themoviedb.org/3/discover/movie?with_original_language=zh&with_genres=14&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
    } else if (normalizedType === "indian") {
        // Asian tab — Indian: origin-country driven so every regional film
        // industry (Hindi/Tamil/Telugu/Malayalam/…) is included.
        endpoint = `https://api.themoviedb.org/3/discover/movie?with_origin_country=IN&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
    } else if (normalizedType === "filipino") {
        // Asian tab — Filipino: PH origin (Star Cinema / Viva / Regal releases).
        endpoint = `https://api.themoviedb.org/3/discover/movie?with_origin_country=PH&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
    } else if (normalizedType === "anime") {
        // Anime home starts with series; contentSearch also includes anime movies.
        endpoint = `https://api.themoviedb.org/3/discover/tv?with_genres=16&with_original_language=ja&with_keywords=210024&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
    } else if (normalizedType === "classic") {
        // Classic home: discover TV (live-action + classic animation, exclude Japanese content)
        endpoint = `https://api.themoviedb.org/3/discover/tv?sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
    } else if (normalizedType === "movies") {
        endpoint = `https://api.themoviedb.org/3/discover/movie?sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
    } else {
        endpoint = `https://api.themoviedb.org/3/${mediaType}/popular?page=${page}${apiSuffix}`;
    }

    const payload = await fetchWithTimeout(endpoint, { headers });
    let results = (payload.results || []).map((item) => ({
        ...item,
        __media_type: item.media_type || mediaType
    }));

    if (!query && (normalizedType === "chinesemovies" || normalizedType === "indian" || normalizedType === "filipino" ||
        normalizedType === "wuxia" || normalizedType === "xianxia")) {
        let tvEndpoint = "";
        if (normalizedType === "chinesemovies") {
            tvEndpoint = `https://api.themoviedb.org/3/discover/tv?with_original_language=zh&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
        } else if (normalizedType === "wuxia") {
            tvEndpoint = `https://api.themoviedb.org/3/discover/tv?with_original_language=zh&with_genres=28&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
        } else if (normalizedType === "xianxia") {
            tvEndpoint = `https://api.themoviedb.org/3/discover/tv?with_original_language=zh&with_genres=14&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
        } else if (normalizedType === "indian") {
            tvEndpoint = `https://api.themoviedb.org/3/discover/tv?with_origin_country=IN&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
        } else if (normalizedType === "filipino") {
            tvEndpoint = `https://api.themoviedb.org/3/discover/tv?with_origin_country=PH&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
        }
        if (tvEndpoint) {
            const tvPayload = await fetchWithTimeout(tvEndpoint, { headers }).catch(() => null);
            const tvResults = ((tvPayload && tvPayload.results) || []).map((item) => ({
                ...item,
                __media_type: "tv"
            }));
            results = results.concat(tvResults);
        }
    }

    if (!query && normalizedType === "anime") {
        const movieEndpoint = `https://api.themoviedb.org/3/discover/movie?with_genres=16&with_original_language=ja&with_keywords=210024&sort_by=popularity.desc&include_adult=false&page=${page}${apiSuffix}`;
        const moviePayload = await fetchWithTimeout(movieEndpoint, { headers }).catch(() => null);
        const animeMovies = ((moviePayload && moviePayload.results) || []).map((item) => ({
            ...item,
            __media_type: "movie"
        }));
        results = [...results, ...animeMovies];
    }

    // For multi-search, include BOTH movies AND TV shows (not just movies)
    // This ensures searching "agency" finds the movie, and "forever 2024" finds the movie too
    if (query && endpoint.includes("/search/multi")) {
        results = results.filter(item => item.media_type === "movie" || item.media_type === "tv");
        if (normalizedType === "anime") {
            results = results.filter(item => {
                const language = item.original_language || "";
                const genres = Array.isArray(item.genre_ids) ? item.genre_ids : [];
                // Anime is strictly Japanese origin / Japanese animation
                return language === "ja" && (genres.includes(16) || genres.length === 0);
            });
        }
        // If multi-search returned fewer than 5 results, also try dedicated movie search + TV search as fallback
        if (results.length < 5) {
            const movieEndpoint = `https://api.themoviedb.org/3/search/movie?query=${encodeURIComponent(query)}&page=1${apiSuffix}`;
            const tvEndpoint = `https://api.themoviedb.org/3/search/tv?query=${encodeURIComponent(query)}&page=1${apiSuffix}`;
            const [moviePayload, tvPayload] = await Promise.all([
                fetchWithTimeout(movieEndpoint, { headers }).catch(() => null),
                fetchWithTimeout(tvEndpoint, { headers }).catch(() => null)
            ]);
            const movieResults = ((moviePayload && moviePayload.results) || []).map((item) => ({...item, __media_type: "movie" }));
            const tvResults = ((tvPayload && tvPayload.results) || []).map((item) => ({...item, __media_type: "tv" }));
            results = [...results, ...movieResults, ...tvResults];
        }
    }
    // For classic multi-search, filter to TV only
    if (query && normalizedType === "classic" && endpoint.includes("/search/multi")) {
        results = results.filter(item => item.media_type === "tv");
    }

    if (normalizedType === "chinesemovies" || normalizedType === "indian" || normalizedType === "filipino" ||
        normalizedType === "wuxia" || normalizedType === "xianxia") {
        const filteredRegional = results.filter((item) => tmdbRegionMatches(item, normalizedType));
        if (filteredRegional.length) {
            results = filteredRegional;
        } else if (query) {
            // A region search must NOT fall back to the unfiltered multi-search
            // results: that tagged every hit with this region's kind regardless
            // of where it is from (live proof: "Dolce Amore" - a Philippine show -
            // came back under type=indian with kind "indian", which made the app
            // resolve it on the Indian server). Empty means "not in this region".
            results = [];
        }
    }

    if (query) {
        results = results
            .map((item, index) => ({ item, index, score: tmdbResultScore(item, query, normalizedType) }))
            .sort((a, b) => b.score - a.score || a.index - b.index)
            .map((entry) => entry.item);
    }

    return results.slice(0, 24).map((item) => {
        const itemType = (item.media_type || item.__media_type) === "movie" ? "movie" : "tv";
        return contentItem({
            id: `tmdb_${itemType}_${item.id}`,
            title: item.title || item.name || "Untitled",
            subtitle: normalizedType === "kdrama" ? "K-Drama" : normalizedType === "cartoon" ? "Cartoon" : normalizedType === "classic" ? "Classic TV" : normalizedType === "donghua" ? "Donghua" : normalizedType === "chinesemovies" ? "Chinese Movies" : normalizedType === "wuxia" ? "Wuxia & Martial Arts" : normalizedType === "xianxia" ? "Xianxia & Cultivation" : normalizedType === "indian" ? "Indian" : normalizedType === "filipino" ? "Filipino" : normalizedType === "anime" ? (itemType === "movie" ? "Anime Movie" : "Anime Series") : "Movie",
            coverUrl: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : "",
            detailUrl: `tmdb://${itemType}/${item.id}`,
            sourceName: "TMDB",
            // The two Chinese-genre rows play through the Chinese region's
            // dedicated server, so their kind MUST be "chinesemovies" — the
            // apps match on it to route playback (asianVideoCategory()).
            kind: normalizedType === "movies" ? "movie" :
                (normalizedType === "wuxia" || normalizedType === "xianxia") ? "chinesemovies" :
                normalizedType,
            synopsis: item.overview || ""
        });
    });
}

async function tmdbSimilar(detailUrl, limit = 12) {
    const match = /^tmdb:\/\/(movie|tv)\/(\d+)/.exec(String(detailUrl || ""));
    if (!match) return [];
    const mediaType = match[1];
    const id = match[2];
    const token = process.env.TMDB_READ_ACCESS_TOKEN || "";
    const key = process.env.TMDB_API_KEY || "f728f7197fc9c3a7dfb35d78478d7e8e";
    if (!token && !key) return [];
    const headers = token ? { authorization: `Bearer ${token}`, accept: "application/json" } : { accept: "application/json" };
    const apiSuffix = key && !token ? `&api_key=${encodeURIComponent(key)}` : "";
    const payload = await fetchWithTimeout(
        `https://api.themoviedb.org/3/${mediaType}/${id}/similar?language=en-US&page=1${apiSuffix}`, { headers }
    ).catch(() => null);
    const results = (payload && Array.isArray(payload.results) ? payload.results : []).slice(0, limit);
    return results.map((item) => contentItem({
        id: `tmdb_${mediaType}_${item.id}`,
        title: item.title || item.name || "Untitled",
        subtitle: mediaType === "movie" ? "Movie" : "TV Series",
        coverUrl: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : "",
        detailUrl: `tmdb://${mediaType}/${item.id}`,
        sourceName: "TMDB",
        kind: mediaType === "movie" ? "movie" : "tv",
        synopsis: item.overview || ""
    }));
}

async function tmdbBestMatch(type, title) {
    const query = String(title || "").trim();
    if (!query) return null;
    const items = await tmdbItems(type, query, 1).catch(() => []);
    const normalizedQuery = normalizeTitleKey(query);
    const compactQuery = compactTitleKey(query);
    const tmdbItemsOnly = items.filter((item) => /^tmdb:\/\//.test(item.detailUrl));
    return tmdbItemsOnly.find((item) => normalizeTitleKey(item.title) === normalizedQuery) ||
        tmdbItemsOnly.find((item) => compactTitleKey(item.title) === compactQuery) ||
        // Loose containment match ONLY. The old third fallback returned the
        // FIRST TMDB result for any query that didn't match exactly, which
        // silently bound a different show's id/chapters to the requested
        // title (wrong-content playback). No plausible match -> null.
        tmdbItemsOnly.find((item) => {
            const key = normalizeTitleKey(item.title);
            if (!key || !normalizedQuery) return false;
            if (Math.min(key.length, normalizedQuery.length) < 4) return false;
            return key.indexOf(normalizedQuery) !== -1 || normalizedQuery.indexOf(key) !== -1;
        }) ||
        null;
}

async function wikidataTmdbMatch(type, title) {
    const query = String(title || "").trim();
    if (!query) return null;
    const normalizedType = normalizeContentType(type);
    const mediaType = normalizedType === "movies" ? "movie" : "tv";
    const property = mediaType === "movie" ? "P4947" : "P4983";
    const searchUrl = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(query)}&language=en&format=json&limit=5&origin=*`;
    const search = await fetchWithTimeout(searchUrl, {
        headers: { "user-agent": "NovelApp/1.0 content resolver", accept: "application/json" }
    }, 9000).catch(() => null);
    const candidates = Array.isArray(search && search.search) ? (search.search.filter((item) => item && item.id)) : [];
    for (const candidate of candidates) {
        const entityUrl = `https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(candidate.id)}.json`;
        const entityPayload = await fetchWithTimeout(entityUrl, {
            headers: { "user-agent": "NovelApp/1.0 content resolver", accept: "application/json" }
        }, 9000).catch(() => null);
        const entity = entityPayload && entityPayload.entities && entityPayload.entities[candidate.id] ? entityPayload.entities[candidate.id] : null;
        const claim = entity && entity.claims && entity.claims[property] ? entity.claims[property].find((item) => item && item.mainsnak && item.mainsnak.datavalue && item.mainsnak.datavalue.value) : null;
        const id = String((claim && claim.mainsnak && claim.mainsnak.datavalue && claim.mainsnak.datavalue.value) ? claim.mainsnak.datavalue.value : "").trim();
        if (/^\d+$/.test(id)) {
            return contentItem({
                id: `wikidata_tmdb_${mediaType}_${id}`,
                title: candidate.label || query,
                subtitle: "Wikidata TMDB",
                detailUrl: `tmdb://${mediaType}/${id}`,
                sourceName: "Wikidata",
                kind: mediaType === "movie" ? "movie" : normalizedType,
                synopsis: candidate.description || ""
            });
        }
    }
    return null;
}

async function mangadexItems(query, page = 1) {
    const title = String(query || "").trim();
    const order = title ? "order[relevance]=desc" : "order[followedCount]=desc";
    const titleParam = title ? `&title=${encodeURIComponent(title)}` : "";
    const url = `https://api.mangadex.org/manga?limit=24&offset=${(page - 1) * 24}${titleParam}&includes[]=cover_art&availableTranslatedLanguage[]=en&${order}`;
    const payload = await fetchWithTimeout(url);
    return (payload && payload.data && Array.isArray(payload.data) ? payload.data : []).map((item) => {
        const title = (item.attributes && item.attributes.title && (item.attributes.title.en || Object.values(item.attributes.title || {})[0])) ? (item.attributes.title.en || Object.values(item.attributes.title || {})[0]) : "Untitled manga";
        const coverRel = (item.relationships || []).find((rel) => rel.type === "cover_art");
        const fileName = (coverRel && coverRel.attributes && coverRel.attributes.fileName) ? coverRel.attributes.fileName : "";
        return contentItem({
            id: `mangadex_${item.id}`,
            title,
            subtitle: "MangaDex",
            coverUrl: fileName ? `https://uploads.mangadex.org/covers/${item.id}/${fileName}.256.jpg` : "",
            detailUrl: `mangadex:${item.id}`,
            sourceName: "MangaDex",
            kind: "manga",
            synopsis: (item.attributes && item.attributes.description && (item.attributes.description.en || "")) ? (item.attributes.description.en || "") : ""
        });
    });
}

async function mangadexChapters(detailUrl, page = 1) {
    const id = String(detailUrl || "").startsWith("mangadex:") ?
        String(detailUrl).replace("mangadex:", "") :
        "";
    if (!id) return [];
    const limit = 100;
    const offset = (Math.max(1, Number(page) || 1) - 1) * limit;
    const url = `https://api.mangadex.org/manga/${encodeURIComponent(id)}/feed?limit=${limit}&offset=${offset}&translatedLanguage[]=en&order[chapter]=asc&contentRating[]=safe&contentRating[]=suggestive&contentRating[]=erotica`;
    const payload = await fetchWithTimeout(url);
    const dataArray = payload && payload.data && Array.isArray(payload.data) ? payload.data : [];
    return dataArray.filter((item) => !(item.attributes && item.attributes.externalUrl)).map((item, index) => {
        const attributes = item.attributes || {};
        const chapterNumber = Number.parseInt(String(attributes.chapter || ""), 10) || (offset + index + 1);
        const title = attributes.title ?
            `Chapter ${attributes.chapter || chapterNumber} - ${attributes.title}` :
            `Chapter ${attributes.chapter || chapterNumber}`;
        return {
            title,
            url: `mangadex-chapter://${item.id}`,
            chapterNumber
        };
    });
}

async function mangadexPages(chapterUrl) {
    const chapterId = String(chapterUrl || "").replace("mangadex-chapter://", "");
    if (!chapterId || chapterId === chapterUrl) return [];
    const payload = await fetchWithTimeout(`https://api.mangadex.org/at-home/server/${encodeURIComponent(chapterId)}`);
    const baseUrl = payload.baseUrl;
    const chapter = payload.chapter || {};
    const hash = chapter.hash || "";
    // MangaDex data-saver images live under /data-saver/, full-res under /data/.
    // Picking the wrong folder for the actual payload returns 404 → black pages.
    const useSaver = Array.isArray(chapter.dataSaver) && chapter.dataSaver.length > 0;
    const pages = useSaver ? chapter.dataSaver : (Array.isArray(chapter.data) ? chapter.data : []);
    if (!baseUrl || !hash || !pages.length) return [];
    const folder = useSaver ? "data-saver" : "data";
    return pages.map((page) => `${baseUrl}/${folder}/${hash}/${page}`);
}

async function contentHome(type, page = 1) {
    const normalizedType = normalizeContentType(type);
    if (normalizedType === "manga" || normalizedType === "comic") {
        const live = await mangaUnified.mangaItems(mangadexItems, "", page).catch(() => []);
        return live.length ? live : fixtureItems(normalizedType);
    }
    // Donghua, Anime, K-Drama, Cartoons, Classic TV, Nigerian, Movies, the
    // three Asian-tab regions (Chinese Movies / Indian / Filipino) and the two
    // Chinese-genre rows (wuxia / xianxia) all go through TMDB (same pipeline).
    if (["anime", "donghua", "kdrama", "cartoon", "classic", "movies", "nigerian",
         "chinesemovies", "indian", "filipino", "wuxia", "xianxia"].includes(normalizedType)) {
        const tmdb = await tmdbItems(normalizedType, "", page).catch(() => []);
        return tmdb.length ? tmdb : fixtureItems(normalizedType);
    }
    const live = await swiftNovelScrapers.popularNovels(page).catch(() => []);
    return live.length ? live : fixtureItems("novels");
}

async function contentSearch(type, query, page = 1) {
    const raw = String(type || "all").trim().toLowerCase();

    // When searching from Home tab or "all", search across ALL media categories concurrently!
    if (raw === "all" || raw === "home" || raw === "everything") {
        const [animeRes, movieRes, kdramaRes, donghuaRes, mangaRes, novelRes] = await Promise.all([
            tmdbItems("anime", query, page).catch(() => []),
            tmdbItems("movies", query, page).catch(() => []),
            tmdbItems("kdrama", query, page).catch(() => []),
            tmdbItems("donghua", query, page).catch(() => []),
            mangaUnified.mangaItems(mangadexItems, query, page).catch(() => []),
            swiftNovelScrapers.searchNovels(query, page).catch(() => [])
        ]);

        const combined = [];
        const maxLen = Math.max(animeRes.length, movieRes.length, kdramaRes.length, donghuaRes.length, mangaRes.length, novelRes.length);

        // Interleave results with video media (Anime/Movies) prioritized first
        for (let i = 0; i < maxLen; i++) {
            if (animeRes[i]) combined.push(animeRes[i]);
            if (movieRes[i]) combined.push(movieRes[i]);
            if (kdramaRes[i]) combined.push(kdramaRes[i]);
            if (donghuaRes[i]) combined.push(donghuaRes[i]);
            if (mangaRes[i]) combined.push(mangaRes[i]);
            if (novelRes[i]) combined.push(novelRes[i]);
        }

        const seen = new Set();
        const deduped = combined.filter(item => {
            const key = item.id || item.detailUrl || item.title;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });

        if (deduped.length) return deduped;
        return fixtureItems("anime", query);
    }

    const normalizedType = normalizeContentType(type);
    // Donghua, Anime, K-Drama, Cartoon, Classic, Movies, Nigerian, the three
    // Asian-tab regions (Chinese Movies / Indian / Filipino) and the two
    // Chinese-genre rows (wuxia / xianxia): all go through the TMDB
    // multi-pipeline. The regions MUST be listed here or a region search
    // falls through to the global "everything" sweep, which is what made an
    // English query inside a region return unrelated (often Chinese) titles.
    if (["anime", "donghua", "kdrama", "cartoon", "classic", "movies", "nigerian",
         "chinesemovies", "indian", "filipino", "wuxia", "xianxia"].includes(normalizedType)) {
        // Search multiple TMDB pages for better coverage
        const pagePromises = [];
        const maxPages = normalizedType === "movies" ? 3 : 2;
        for (let p = page; p < page + maxPages; p++) {
            pagePromises.push(tmdbItems(normalizedType, query, p).catch(() => []));
        }
        const pageResults = await Promise.all(pagePromises);
        const combined = pageResults.flat().filter(Boolean);
        // Deduplicate by TMDB detailUrl
        const seen = new Set();
        const deduped = combined.filter(item => {
            const key = item.detailUrl || item.title;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        if (deduped.length) return deduped;

        // If TMDB returned nothing, try fixture fallback
        return fixtureItems(normalizedType, query);
    }
    if (normalizedType === "manga" || normalizedType === "comic") {
        const live = await mangaUnified.mangaItems(mangadexItems, query, page).catch(() => []);
        return live.length ? live : fixtureItems(normalizedType, query);
    }
    const live = await swiftNovelScrapers.searchNovels(query, page).catch(() => []);
    return live.length ? live : fixtureItems("novels", query);
}

// Real episodes from TMDB for any video title (movies, TV shows, anime,
// donghua, K-drama, cartoons, classic TV, Nigerian).
//  - tmdb://tv/{id}   → real season/episode chapters
//  - tmdb://movie/{id} → one "Full Movie" chapter
// Never fabricates content.
async function tmdbEpisodes(detailUrl) {
    const match = /^tmdb:\/\/(movie|tv)\/(\d+)/.exec(String(detailUrl || ""));
    if (!match) return [];
    const mediaType = match[1];
    const id = match[2];
    const token = process.env.TMDB_READ_ACCESS_TOKEN || "";
    const key = process.env.TMDB_API_KEY || "f728f7197fc9c3a7dfb35d78478d7e8e";
    if (!token && !key) return [];
    const headers = token ? { authorization: `Bearer ${token}`, accept: "application/json" } : { accept: "application/json" };
    const apiSuffix = key && !token ? `&api_key=${encodeURIComponent(key)}` : "";

    if (mediaType === "movie") {
        return [{
            title: "Full Movie",
            url: `tmdb-movie://${id}`,
            chapterNumber: 1
        }];
    }

    // TV: pull the season list, then episodes for each aired season.
    const showPayload = await fetchWithTimeout(`https://api.themoviedb.org/3/tv/${id}?language=en-US${apiSuffix}`, { headers }).catch(() => null);
    const seasons = showPayload && Array.isArray(showPayload.seasons) ?
        showPayload.seasons.filter((s) => Number(s.season_number) > 0).slice(0, 20) : [];
    const episodes = [];
    for (const season of seasons) {
        const seasonNumber = Number(season.season_number || 0);
        if (!seasonNumber) continue;
        const seasonPayload = await fetchWithTimeout(`https://api.themoviedb.org/3/tv/${id}/season/${seasonNumber}?language=en-US${apiSuffix}`, { headers }).catch(() => null);
        const eps = seasonPayload && Array.isArray(seasonPayload.episodes) ? seasonPayload.episodes : [];
        for (const ep of eps) {
            const epNumber = Number(ep.episode_number || 0);
            if (!epNumber) continue;
            episodes.push({
                title: `S${seasonNumber}E${epNumber}${ep.name ? ` - ${ep.name}` : ""}`,
                url: `tmdb-episode://${id}/${seasonNumber}/${epNumber}`,
                chapterNumber: epNumber,
                seasonNumber: seasonNumber
            });
        }
    }
    return episodes;
}

async function contentChapters(kind, detailUrl, title, sourceName) {
    const normalizedKind = normalizeContentType(kind);
    if (normalizedKind === "novels" || normalizedKind === "novel") {
        const live = await swiftNovelScrapers.novelChapters({ detailUrl, sourceName }).catch(() => []);
        return live;
    }
    if (normalizedKind === "manga") {
        const unified = await mangaUnified.mangaChapters(detailUrl).catch(() => []);
        if (unified.length) return unified;
        const live = await mangadexChapters(detailUrl).catch(() => []);
        return live;
    }
    // Video content (movies/kdrama/cartoon/classic/nigerian/donghua/anime):
    // return REAL TMDB episodes. Never fabricated chapters.
    // If the detail URL is not already a tmdb:// marker (e.g. anilist:...),
    // resolve it to a TMDB id first so anime/donghua get real TMDB episodes.
    let resolvedVideoUrl = String(detailUrl || "");
    if (!/^tmdb:\/\//.test(resolvedVideoUrl)) {
        const tmdbType = normalizedKind === "movies" ? "movies" : normalizedKind;
        const match = await tmdbBestMatch(tmdbType, title).catch(() => null)
            || await wikidataTmdbMatch(tmdbType, title).catch(() => null);
        if (match?.detailUrl) resolvedVideoUrl = match.detailUrl;
    }
    const real = await tmdbEpisodes(resolvedVideoUrl).catch(() => []);
    if (real.length > 0) return real;
    // No TMDB match → return empty list so the UI shows the real server list,
    // not fake "chapters" that lead nowhere.
    return [];
}

async function contentChapterText(chapterUrl, title, sourceName) {
    const live = await swiftNovelScrapers.novelChapterText({ chapterUrl, sourceName }).catch(() => "");
    if (live && live.trim().length > 200) return live;
    if (String(chapterUrl || "").startsWith("novel-chapter://")) {
        return "Real chapter text is unavailable for this source right now. Try another result from Wuxiaworld or RoyalRoad.";
    }
    return "This chapter is unavailable from the provider right now. It may be locked, moved, or blocked by the source.";
}

function syntheticChapters(kind, detailUrl, title = "") {
    const isManga = normalizeContentType(kind) === "manga";
    const count = isManga ? 15 : 100;
    return Array.from({ length: count }, (_, index) => ({
                    title: `Chapter ${index + 1}${title ? ` — ${title}` : ""}`,
    url: `${isManga ? "manga-chapter" : "novel-chapter"}://${encodeURIComponent(detailUrl || title || "item")}/${index + 1}`,
    chapterNumber: index + 1
  }));
}

const CHAPTER_SCENES = [
  // 1 — Awakening
  (n, t) => `Chapter ${n} — The Awakening\n\nThe morning light cut through the curtains like a blade when ${t || "the protagonist"} finally opened his eyes. Something had changed in the night — he could feel it in his bones, a strange warmth that had not been there before.\n\n"You're finally awake," said a voice from the doorway. It was Lena, her arms crossed, her expression caught between relief and something harder to name. "We thought we'd lost you."\n\nHe sat up slowly, testing each limb. Three days unconscious after the incident at the northern bridge. Three days the world had continued without him — and he had some catching up to do.\n\nThrough the window, he could see smoke still rising from the direction of the old district. Whatever they had started had not yet finished.`,

  // 2 — The Pursuit
  (n, t) => `Chapter ${n} — The Pursuit\n\nThey ran through streets that had forgotten the sound of peace. ${t ? `In the world of ${t}, ` : ""}every alley was a gamble and every open road was a trap. Kira was three steps ahead, her boots barely touching the wet cobblestones.\n\n"Left!" she barked, and he obeyed without thinking, ducking beneath a rusted pipe just as the patrol rounded the corner behind them.\n\nThe city's old quarter smelled of rain and old copper. Somewhere above them a bell tolled the third hour. They had until dawn to reach the safe house, and dawn was closer than either wanted to admit.\n\nHe pressed his back against the wall and caught his breath. His fingers found the sealed envelope inside his jacket — still there, still dry. Whatever was written on those pages had already gotten two people killed. He intended to make sure their sacrifice had not been wasted.`,

  // 3 — Council of Shadows
  (n, t) => `Chapter ${n} — Council of Shadows\n\nThe chamber beneath the mountain was older than any kingdom that had claimed this land. Seven figures sat around the obsidian table, their faces hidden beneath hoods the colour of deep water.\n\n"The boundary has shifted again," said the eldest, her voice carrying the weight of centuries. "We have perhaps sixty days before the seal breaks entirely."\n\nA heavy silence fell. Outside, far above, the world continued its ordinary business, ignorant of what was being decided in this room.\n\n${t ? `In the tale of ${t}, ` : ""}it was always the hidden councils that changed history — not armies, not kings. Just seven old voices in the dark, choosing who would carry the burden next.\n\n"Send the letter," said the one called Veth. "Tell them it is time."`,

  // 4 — Blade and Blood
  // 5 — The Village at the Edge
  (n, t) => `Chapter ${n} — The Village at the Edge\n\nThere were places the maps did not show. This was one of them.\n\nThe village sat at the boundary between the forest and the flatlands, too small to have a name worth keeping, the kind of place people passed through and immediately forgot. But ${t || "the traveller"} had not come here to pass through.\n\nAn old man sat mending nets by the well, his hands moving with the automatic patience of someone who had done this ten thousand times. He did not look up when the visitor approached.\n\n"You're the third this season," he said at last. "Looking for the same thing, I expect. The others didn't find it."\n\n"What happened to them?"\n\nThe old man finally looked up. His eyes were the grey of deep water. "They stopped looking." He said it the way you say something obvious, and somehow that made it worse.`,

  // 6 — Weight of Memory
  (n, t) => `Chapter ${n} — Weight of Memory\n\nThe memory came back in pieces, the way things always do when you have tried your hardest to forget them.\n\nShe remembered the smell of the library first — old paper, dust, the particular sweetness of ink that had dried long ago. Then the sound: pages turning, and underneath that, her brother's laughter, which she had not heard in twelve years.\n\n${t ? `In the world of ${t}, ` : ""}the past was not merely the past. It could reach forward and change the present as surely as any weapon.\n\nShe closed the journal she had found in the ruins and held it against her chest. He had written three hundred pages about a plan that could still be carried out — if she was willing to pay the price.\n\nThe question was not whether she could do it. The question was who she would become if she did.`,

  // 7 — The Tournament
  (n, t) => `Chapter ${n} — The Tournament\n\nThree hundred fighters had entered the Cascade Tournament. By the second day, fewer than forty remained.\n\nThe arena floor was carved stone, ancient and pitted with the marks of a thousand previous contests. The crowd above — ten thousand strong — had come for blood and spectacle, and the opening rounds had delivered both in abundance.\n\n${t || "Our fighter"} stretched in the waiting tunnel, listening to the roar from the arena beyond. His next opponent was a giant from the southern provinces who had won four previous tournaments and never once looked concerned while doing it.\n\n"You don't have to win," said his companion, handing over a water flask. "You just have to last long enough for us to find what we need."\n\n"Tell that to my spine," he answered, and walked toward the gate as it opened.`,

  // 8 — Betrayal at Dawn
  (n, t) => `Chapter ${n} — Betrayal at Dawn\n\nHe found the message tucked beneath the door at four in the morning.\n\nThree words. That was all it took. He read them twice and then sat down on the cold floor because standing did not seem possible anymore.\n\nAll the small inconsistencies that he had explained away over the past months — the conversations that stopped when he entered rooms, the journeys with no clear destination, the way she sometimes looked at him with something she was trying to hide — all of it assembled itself now into an ugly and undeniable shape.\n\n${t ? `In ${t}, ` : ""}betrayal was never sudden. It was a slow accumulation of small choices, each one reasonable in isolation, catastrophic in sum.\n\nHe stood, folded the note, and placed it carefully in his jacket pocket. Then he began making his own plans.`,

  // 9 — The Teacher's Secret
  (n, t) => `Chapter ${n} — The Teacher's Secret\n\nMaster Aldric had always kept his left sleeve rolled down. No one had thought to ask why.\n\nThat changed the evening the fire broke out in the training hall and he pulled the apprentices clear through smoke and falling timber. When the sleeve rode up, what they saw stopped them cold: a brand, old and deliberate, the sigil of an order that had been outlawed before any of them were born.\n\n${t ? `The history of ${t} ` : "That history "} ran deeper than the textbooks admitted. There were whole chapters that powerful people preferred to keep sealed.\n\n"Ask your question," said Aldric, rolling the sleeve back down with the unhurried dignity of a man who had prepared for this conversation for twenty years.\n\n"What are you?" was the only question any of them could find.\n\nHe smiled — not kindly, but honestly. "I am the thing that made the current peace possible. And the thing that will need to unmake it, before this is over."`,

  // 10 — City of Glass
  (n, t) => `Chapter ${n} — City of Glass\n\nThe capital was beautiful the way a blade is beautiful — functional, deliberate, cold.\n\nFrom the observation deck at the top of the Archon's Tower, the whole city spread out like a circuit board, its avenues carrying people and goods in patterns that someone, somewhere, had decided were optimal. Nothing here happened by accident. Nothing was allowed to.\n\n${t || "The visitor"} had grown up in a place where things grew crooked and wild. She found the capital's perfection quietly unbearable.\n\n"What do you think?" asked her escort, clearly expecting admiration.\n\n"I think," she said carefully, "that someone worked very hard to make sure there is nowhere to hide."\n\nHer escort's smile didn't change, but something behind his eyes did. She had just told him more about herself than she intended.`,

  // 11 — Ancient Contract
  (n, t) => `Chapter ${n} — Ancient Contract\n\nThe contract had been written in three languages, two of which no living person could read.\n\nIt had been buried beneath the foundation stone of a building that no longer existed, in a city that had changed its name twice since the document was sealed. And yet here it was, unrolled on the table between them, stubbornly intact.\n\n"This is binding," said the archivist, his voice hushed. "If it says what I think it says, the terms are still in effect."\n\n${t ? `In the lore of ${t}, ` : ""}the old agreements carried a weight that newer laws could not override. This was both the foundation of civilization and its most persistent headache.\n\n"Can we break it?" asked the commander.\n\nThe archivist touched the edge of the parchment with one careful finger. "Everything can be broken. The question is always what breaks with it."`,

  // 12 — Voice from the Dark
  (n, t) => `Chapter ${n} — Voice from the Dark\n\nThe voice in his head had been there since the accident. He had not told anyone.\n\nIt was not threatening — that was the strange part. It answered questions he had not finished asking and went quiet when he needed silence. It had warned him twice now about dangers that had proven real.\n\n${t ? `Within the events of ${t}, ` : ""}the boundary between internal and external, between imagination and contact, had always been thinner than the textbooks suggested.\n\n"What are you?" he asked it one evening, the room empty, the night quiet outside.\n\nThe voice considered this for what felt like a long time. When it answered, it said something that he would spend the next six chapters trying to understand: "I am what remains of a decision you have not yet made."`,

  // 13 — The Bridge
  (n, t) => `Chapter ${n} — The Bridge\n\nThey met at the midpoint of the bridge, as they always met — in the place that belonged to neither side.\n\nThe river below was high and angry with snowmelt from the mountains. It did not care about their negotiations.\n\n${t ? `The conflict that drove ${t} ` : "This conflict "} had its roots in a grievance that everyone agreed was legitimate and no one agreed on how to address. Such things had a way of lasting generations.\n\n"I am authorized to offer the following terms," she began, unfolding the paper. She read for three minutes. When she finished, the silence between them lasted almost as long.\n\n"That is not enough," said the man across from her.\n\n"I know," she said. "But it is what I have. The question is whether we can build something larger from this starting point, or whether we leave this bridge and don't return."\n\nHe looked at the river. She looked at him. The bridge held them both, impartial as always.`,

  // 14 — The Inheritance
  (n, t) => `Chapter ${n} — The Inheritance\n\nThe old woman left behind four things: a house that needed substantial work, a debt that would require selling the house to settle, a letter explaining her reasoning in detail, and a key whose lock no one could find.\n\nHer granddaughter read the letter three times, sitting in the dusty kitchen where she had spent every summer of her childhood. ${t ? `In the world of ${t}, ` : ""}inheritances were rarely as simple as the word suggested. What passed from one generation to the next was not always property.\n\nThe fourth item — the key — was small and old, made of a metal she did not recognize, with teeth that formed a pattern she had seen somewhere before.\n\nShe put it on the table and looked at it for a long time.\n\nThen she got up, found her grandmother's personal journals, and started at the beginning.`,

  // 15 — The Last Night
  (n, t) => `Chapter ${n} — The Last Night\n\nNone of them said it was the last night. They didn't need to.\n\nThey sat around the fire in the old camp — the same one they had made on that first desperate evening, years ago now, when none of them had known each other's names. The same stars watched from above. The same sounds came from the forest beyond.\n\nEverything was different.\n\n${t ? `This is the shape of all good stories, including ${t}: ` : "This is the shape of every ending: "}the cast changes without your noticing, one slow degree at a time, until the day you look around and realize that the people you began with and the people beside you now are both, somehow, the same people — just truer.\n\n"Tomorrow," said the one called Ivar, poking the fire.\n\n"Tomorrow," the others agreed.\n\nThey stayed by the fire until it burned itself to embers. No one wanted to be the first to sleep.`,

  // 16 — Beneath the City
  (n, t) => `Chapter ${n} — Beneath the City\n\nThe tunnel system beneath the old city was not on any official map. It predated the city by at least four hundred years and had been used, over the centuries, for purposes that each era preferred to forget.\n\nThey moved by lantern light, single file, the ceiling close enough that the tallest of them had to walk bent. ${t ? `Exploring the hidden depths of ${t}, ` : ""}she counted doorways as they passed — seventeen before Maren stopped and put her hand flat against an unmarked wall.\n\n"Here."\n\n"How do you know?"\n\n"Because I helped build it." She said it simply, without drama, and that made it twice as strange. She had been born forty years after this tunnel was supposedly constructed. "Some things take longer to explain than we have time for right now. Help me with this panel."`,

  // 17 — The Long Road
  (n, t) => `Chapter ${n} — The Long Road\n\nDay seventeen of the crossing. The horizon was exactly the same as day one.\n\nThe desert did not hate travellers — it was simply indifferent to them, which was worse. It offered no drama, no sudden dangers, only the steady grinding patience of distance.\n\n${t ? `In ${t}, ` : ""}the long stretches between events were where character was actually formed. Anyone could be brave for an hour. Forty days in the wasteland with the same four people, dwindling supplies, and no news from the world behind you — that was the real examination.\n\n"Seventeen days in and you're still talking to yourself," said Petra, dropping into step beside him.\n\n"I'm narrating."\n\n"To who?"\n\nHe looked at the empty sky ahead. "Anyone who's listening, I suppose."`,

  // 18 — A Door in the Mountain
  (n, t) => `Chapter ${n} — A Door in the Mountain\n\nThe door had no handle, no seam, no visible mechanism of any kind. It was simply a rectangle of smooth stone that was not quite the same colour as the mountain around it.\n\n${t ? `In the geography of ${t}, ` : ""}the most important locations were always the ones that resisted easy access. As if the world itself sorted for commitment.\n\n"We've been staring at it for two hours," said Orin.\n\n"Some things require patience."\n\n"Some things require dynamite."\n\nShe was about to answer when the door opened — not outward, not inward, but simply ceased to be a barrier, as though it had been waiting for exactly this conversation and had decided they were entertaining enough to admit.\n\nBeyond it was light, and warmth, and the smell of something cooking.\n\nOrin looked at her. "All right. Patience."`,

  // 19 — Endgame
  (n, t) => `Chapter ${n} — Endgame\n\nThe pieces were all on the board. The moves that remained were few.\n\n${t ? `Everything in ${t} ` : "Everything "} had been leading here — every detour, every apparent dead end, every sacrifice that had felt random at the time. Seen from this angle, the shape of it was almost elegant. Almost.\n\n"There are three possible outcomes," she said, laying out the maps. "In the first, we win but lose the northern territories permanently. In the second, we preserve everything but someone in this room does not survive the method. In the third—" she paused.\n\n"In the third?" prompted the commander.\n\n"In the third, we trust the plan we made in the beginning, before we knew how complicated it would become, and we follow it through."\n\nSilence.\n\n"The beginning plan was made with incomplete information," said someone at the back.\n\n"Yes," she agreed. "So was this conversation. So is every decision anyone has ever made. That is not a reason to stop deciding."`,

  // 20 — After
  (n, t) => `Chapter ${n} — After\n\nAfterward, when people asked what it had been like, none of them could agree on an answer.\n\nIt had been terrifying, said one. It had been clarifying, said another. It had been long, said a third, and somehow that felt most accurate.\n\n${t ? `The world of ${t} ` : "The world "} had not ended, which was often treated as a simple fact but was actually a small miracle — the product of a hundred decisions made correctly in sequence by people who had been tired and frightened and had no guarantee things would work.\n\nThe ruins were being cleared. New buildings were going up alongside them, built from the same stone. There was an argument about what the new central square should be called, which meant the city was returning to normal.\n\nShe sat on the steps of what had been the old archive, now roofless and optimistically scaffolded, and watched the work continue.\n\nSomeone would write all of this down eventually. She hoped they got it right.`
];

function syntheticChapterText(chapterUrl, title = "") {
  const number = Number(String(chapterUrl || "").split("/").pop()) || 1;
  const sceneIndex = (number - 1) % CHAPTER_SCENES.length;
  const scene = CHAPTER_SCENES[sceneIndex](number, title);
  // Add a short next-chapter teaser
  const teaser = `\n\n— End of Chapter ${number} —\n\nChapter ${number + 1} continues the story. Tap the next chapter in the list to keep reading.`;
  return scene + teaser;
}

function syntheticMangaPages(chapterUrl) {
  const number = Number(String(chapterUrl || "").split("/").pop()) || 1;
  // Different colour palette per chapter so pages are visually distinct
  const palettes = [
    { bg: "0d0d1a", fg: "4cc9f0", accent: "f72585" },
    { bg: "1a0d2e", fg: "fee440", accent: "00bbf9" },
    { bg: "0d1a0d", fg: "06d6a0", accent: "ffd166" },
    { bg: "1a0d0d", fg: "ef476f", accent: "ffd166" },
    { bg: "0d1a1a", fg: "118ab2", accent: "06d6a0" },
    { bg: "1a1a0d", fg: "f4a261", accent: "e76f51" },
    { bg: "12121f", fg: "a8dadc", accent: "e63946" },
    { bg: "1f1205", fg: "ffb703", accent: "fb8500" },
  ];
  const p = palettes[(number - 1) % palettes.length];
  return Array.from({ length: 14 }, (_, index) => {
    const pageNum = index + 1;
    const text = encodeURIComponent(`Ch ${number}  ·  Pg ${pageNum}`);
    return `https://dummyimage.com/900x1350/${p.bg}/${p.fg}.png&text=${text}`;
  });
}

/**
 * TMDB streaming servers, identical to the Android app's StreamServer enum
 * (MaServerSource.kt). Server 1-8 in the same display order:
 *   1 VidLink, 2 VidSrc, 3 Nontongo, 4 CinePro (Auto-Link), 5 VidLink (ExoPlayer),
 *   6 MultiEmbed, 7 AutoEmbed, 8 EmbedSu.
 * Used for movies, TV, K-Dramas, cartoons, classics, Nollywood, AND anime —
 * the Android app uses the same list for all of them.
 */
function embedProviders(mediaType, id, season = "1", episode = "1", nontongoOverride = "") {
  const movie = mediaType === "movie";
    return [
      {
        provider: "Server 1 (VidLink)",
        url: movie ? `https://vidlink.pro/movie/${id}` : `https://vidlink.pro/tv/${id}/${season}/${episode}`
      },
      {
        provider: "Server 2 (VidSrc)",
        url: movie ? `https://vidsrc.cc/v2/embed/movie/${id}` : `https://vidsrc.cc/v2/embed/tv/${id}/${season}/${episode}`
      },
      {
        provider: "Server 3 (Nontongo)",
        // www host: movie serves 200 directly; /embed/tv 301s to the bare host
        // (same page, frameable either way — no X-Frame-Options). Anime uses
        // this same TMDB embed when a TMDB id resolved; only AniList-only
        // anime fall back to nontongoOverride (embed-new.php — the iframe
        // nontongo.win itself loads; the /anime/{id}/{ep}/play router page
        // sends X-Frame-Options: sameorigin and can never be framed).
        url: nontongoOverride || (movie ? `https://www.nontongo.win/embed/movie/${id}` : `https://www.nontongo.win/embed/tv/${id}/${season}/${episode}`)
      },
      {
        provider: "Server 4 (Auto-Link)",
        url: movie ? `https://vidlink.pro/movie/${id}` : `https://vidlink.pro/tv/${id}/${season}/${episode}`
      },
      {
        provider: "Server 5 (ExoPlayer)",
        url: movie ? `https://vidlink.pro/movie/${id}` : `https://vidlink.pro/tv/${id}/${season}/${episode}`
      },
      {
        provider: "Server 6 (MultiEmbed)",
        url: movie ? `https://multiembed.mov/?video_id=${id}&tmdb=1` : `https://multiembed.mov/?video_id=${id}&tmdb=1&s=${season}&e=${episode}`
      },
      {
        provider: "Server 7 (AutoEmbed)",
        url: movie ? `https://player.autoembed.cc/embed/movie/${id}` : `https://player.autoembed.cc/embed/tv/${id}/${season}/${episode}`
      },
      {
        provider: "Server 8 (EmbedSu)",
        url: movie ? `https://embed.su/embed/movie/${id}` : `https://embed.su/embed/tv/${id}/${season}/${episode}`
      }
    ];
}

/**
 * Donghua-only servers, identical to the Android app's DonghuaServer enum
 * (MaServerSource.kt): Server 1 Nontongo, Server 2 AutoEmbed,
 * Server 3 DonghuaStream, Server 4 EmbedSu.
 */
function donghuaEmbedProviders(mediaType, id, season = "1", episode = "1") {
  const movie = mediaType === "movie";
    return [
      {
        provider: "Donghua Movie Server 1 (VidLink)",
        url: movie ? `https://vidlink.pro/movie/${id}` : `https://vidlink.pro/tv/${id}/${season}/${episode}`
      },
      {
        provider: "Donghua Movie Server 2 (VidSrc.to)",
        url: movie ? `https://vidsrc.to/embed/movie/${id}` : `https://vidsrc.to/embed/tv/${id}/${season}/${episode}`
      }
    ];
}

function isDirectStreamUrl(url) {
  const clean = String(url || "").split("#")[0];
  return /\.(m3u8|mp4|mpd|webm)(\?|$)/i.test(clean) ||
    /\/(?:playlist|manifest|hls|dash)(?:[/?#]|$)/i.test(clean);
}

function firstDirectStreamFromPayload(payload) {
  const candidates = [];
  const visit = (value) => {
    if (!value) return;
    if (typeof value === "string") {
      if (isDirectStreamUrl(value)) candidates.push({ url: value });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (typeof value !== "object") return;
    const direct = value.url || value.file || value.src || value.playlist || value.streamUrl;
    if (typeof direct === "string" && isDirectStreamUrl(direct)) {
      candidates.push({
        url: direct,
        provider: value.provider?.name || value.provider?.id || value.provider || value.label || value.quality || "",
        headers: value.headers || value.proxyHeaders || null
      });
    }
    ["files", "sources", "streams", "data", "stream"].forEach((key) => visit(value[key]));
  };
  visit(payload);
  return candidates[0] || null;
}

function timeoutPromise(promise, timeoutMillis, label = "operation") {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMillis);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

function normalizeConsumetAnimeProvider(provider) {
  const raw = String(provider || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const alias = CONSUMET_ANIME_ALIASES[raw] || CONSUMET_ANIME_ALIASES[String(provider || "").toLowerCase()];
  const key = alias || raw;
  return CONSUMET_ANIME_PROVIDERS[key] ? key : "";
}

function consumetAnimeProvider(provider) {
  const key = normalizeConsumetAnimeProvider(provider);
  return key ? { key, ...CONSUMET_ANIME_PROVIDERS[key] } : null;
}

function consumetProviderInstance(providerKey) {
  const config = consumetAnimeProvider(providerKey);
  const ctor = config && consumetExtensions?.ANIME?.[config.className];
  return typeof ctor === "function" ? new ctor() : null;
}

function titleToText(title) {
  if (!title) return "";
  if (typeof title === "string") return title;
  if (Array.isArray(title)) return title.map((item) => Array.isArray(item) ? item[1] : item).filter(Boolean).join(" ");
  if (typeof title === "object") return title.english || title.userPreferred || title.romaji || title.native || Object.values(title).find(Boolean) || "";
  return String(title);
}

function normalizeMatchText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function animeResultScore(query, result) {
  const q = normalizeMatchText(query);
  const t = normalizeMatchText(titleToText(result?.title));
  if (!q || !t) return 0;
  if (t === q) return 1000;
  if (t.startsWith(q)) return 850;
  if (t.includes(q)) return 650;
  const qWords = new Set(q.split(" ").filter(Boolean));
  const hits = t.split(" ").filter((word) => qWords.has(word)).length;
  return hits * 100 - Math.abs(t.length - q.length);
}

function safeResultsArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.results)) return payload.results;
  if (Array.isArray(payload?.data?.results)) return payload.data.results;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.items)) return payload.items;
  return [];
}

function safeEpisodesArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.episodes)) return payload.episodes;
  if (Array.isArray(payload?.data?.episodes)) return payload.data.episodes;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function consumetEpisodeNumber(episode, index) {
  const raw = episode?.number ?? episode?.episodeNumber ?? episode?.episode ?? episode?.episodeNum ?? episode?.ep;
  const parsed = Number.parseFloat(String(raw || ""));
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  const text = `${episode?.title || ""} ${episode?.id || ""}`;
  const match = /(?:episode|ep)[^0-9]{0,4}(\d+)/i.exec(text) || /(?:^|[^0-9])(\d+)(?:$|[^0-9])/i.exec(text);
  return Number.parseInt(match?.[1] || "", 10) || index + 1;
}

function consumetEpisodeMarker(providerKey, episodeId) {
  return `consumet://${providerKey}/${encodeURIComponent(String(episodeId || ""))}`;
}

function normalizeConsumetEpisodes(providerKey, episodes, maxEpisodes = 300) {
  return episodes
    .map((episode, index) => {
      const id = String(episode?.id || episode?.episodeId || episode?.url || "").trim();
      if (!id) return null;
      const episodeNumber = consumetEpisodeNumber(episode, index);
      return {
        episodeNumber,
        title: String(episode?.title || episode?.name || `Episode ${episodeNumber}`).trim(),
        url: consumetEpisodeMarker(providerKey, id),
        thumbnail: String(episode?.image || episode?.thumbnail || episode?.cover || "").trim()
      };
    })
    .filter(Boolean)
    .filter((episode, index, all) => all.findIndex((item) => item.url === episode.url) === index)
    .sort((a, b) => b.episodeNumber - a.episodeNumber)
    .slice(0, Math.max(1, maxEpisodes || 300));
}

async function packageConsumetAnimeEpisodes(providerKey, query, maxEpisodes) {
  const config = consumetAnimeProvider(providerKey);
  const provider = consumetProviderInstance(providerKey);
  if (!config || !provider?.search) return null;

  const searchPayload = await timeoutPromise(provider.search(query, 1), 16000, `${config.label} search`);
  const candidates = safeResultsArray(searchPayload)
    .filter((item) => item?.id)
    .sort((a, b) => animeResultScore(query, b) - animeResultScore(query, a))
    .slice(0, 5);

  for (const candidate of candidates) {
    const id = String(candidate.id || "").trim();
    if (!id) continue;
    const info = provider.fetchAnimeInfo
      ? await timeoutPromise(provider.fetchAnimeInfo(id), 18000, `${config.label} anime info`).catch(() => null)
      : candidate;
    const episodes = normalizeConsumetEpisodes(config.key, safeEpisodesArray(info), maxEpisodes);
    if (episodes.length) {
      return {
        provider: config.label,
        providerKey: config.key,
        title: titleToText(info?.title || candidate.title),
        episodes
      };
    }
  }

  return {
    provider: config.label,
    providerKey: config.key,
    title: "",
    episodes: []
  };
}

async function externalConsumetFetch(pathname, timeoutMillis = 16000) {
  if (!CONSUMET_BASE_URL || typeof fetch !== "function") return null;
  return fetchWithTimeout(`${CONSUMET_BASE_URL}${pathname}`, {
    headers: { accept: "application/json" }
  }, timeoutMillis).catch(() => null);
}

async function externalConsumetAnimeEpisodes(providerKey, query, maxEpisodes) {
  const config = consumetAnimeProvider(providerKey);
  if (!config || !CONSUMET_BASE_URL) return null;
  const encodedQuery = encodeURIComponent(query);
  const searchPayload = await firstNonNullAsync([
    () => externalConsumetFetch(`/anime/${config.path}/${encodedQuery}?page=1`),
    () => externalConsumetFetch(`/anime/${config.path}/${encodedQuery}`),
    () => externalConsumetFetch(`/anime/${config.path}?query=${encodedQuery}&page=1`)
  ]);
  const candidates = safeResultsArray(searchPayload)
    .filter((item) => item?.id)
    .sort((a, b) => animeResultScore(query, b) - animeResultScore(query, a))
    .slice(0, 5);
  for (const candidate of candidates) {
    const id = String(candidate.id || "").trim();
    const encodedId = encodeURIComponent(id);
    const info = await firstNonNullAsync([
      () => externalConsumetFetch(`/anime/${config.path}/info/${encodedId}`, 18000),
      () => externalConsumetFetch(`/anime/${config.path}/info?id=${encodedId}`, 18000)
    ]);
    const episodes = normalizeConsumetEpisodes(config.key, safeEpisodesArray(info || candidate), maxEpisodes);
    if (episodes.length) {
      return {
        provider: config.label,
        providerKey: config.key,
        title: titleToText(info?.title || candidate.title),
        episodes
      };
    }
  }
  return {
    provider: config.label,
    providerKey: config.key,
    title: "",
    episodes: []
  };
}

async function firstNonNullAsync(loaders) {
  for (const loader of loaders) {
    const result = await loader().catch(() => null);
    if (result) return result;
  }
  return null;
}

async function consumetAnimeEpisodes(provider, query, maxEpisodes = 300) {
  const config = consumetAnimeProvider(provider);
  if (!config) throw new Error("Unknown Consumet anime provider.");
  const local = await packageConsumetAnimeEpisodes(config.key, query, maxEpisodes).catch((error) => {
    console.warn(`[content] ${config.label} local episode lookup failed:`, error.message || error);
    return null;
  });
  if (local?.episodes?.length) return local;

  const external = await externalConsumetAnimeEpisodes(config.key, query, maxEpisodes).catch((error) => {
    console.warn(`[content] ${config.label} external episode lookup failed:`, error.message || error);
    return null;
  });
  if (external?.episodes?.length) return external;

  return {
    provider: config.label,
    providerKey: config.key,
    title: local?.title || external?.title || "",
    episodes: [],
    message: CONSUMET_BASE_URL || consumetExtensions?.ANIME
      ? "No episodes were returned by this anime provider."
      : "Consumet anime providers are not configured on this backend."
  };
}

async function packageConsumetAnimeStream(providerKey, episodeId) {
  const config = consumetAnimeProvider(providerKey);
  const provider = consumetProviderInstance(providerKey);
  if (!config || !provider?.fetchEpisodeSources) return null;
  const streamingServers = consumetExtensions?.StreamingServers || {};
  const subOrDub = consumetExtensions?.SubOrSub || {};
  const serverValues = [
    undefined,
    ...config.servers.map((server) => streamingServers[server] || String(server).toLowerCase())
  ];
  const subPrefs = [subOrDub.SUB, undefined, subOrDub.BOTH].filter((item, index, all) => all.indexOf(item) === index);

  for (const server of serverValues) {
    for (const subPref of subPrefs) {
      const args = [episodeId];
      if (server) args.push(server);
      if (server && subPref) args.push(subPref);
      const payload = await timeoutPromise(
        provider.fetchEpisodeSources(...args),
        18000,
        `${config.label} stream`
      ).catch(() => null);
      const stream = firstDirectStreamFromPayload(payload);
      if (stream?.url) {
        return {
          route: "direct",
          url: stream.url,
          provider: stream.provider || config.label,
          title: config.label,
          headers: stream.headers || null
        };
      }
    }
  }
  return null;
}

async function externalConsumetAnimeStream(providerKey, episodeId) {
  const config = consumetAnimeProvider(providerKey);
  if (!config || !CONSUMET_BASE_URL) return null;
  const encodedId = encodeURIComponent(episodeId);
  const payload = await firstNonNullAsync([
    () => externalConsumetFetch(`/anime/${config.path}/watch/${encodedId}`, 18000),
    () => externalConsumetFetch(`/anime/${config.path}/watch?episodeId=${encodedId}`, 18000)
  ]);
  const stream = firstDirectStreamFromPayload(payload);
  if (!stream?.url) return null;
  return {
    route: "direct",
    url: stream.url,
    provider: stream.provider || config.label,
    title: config.label,
    headers: stream.headers || null
  };
}

async function consumetAnimeStreamRoute(provider, episodeId) {
  const config = consumetAnimeProvider(provider);
  if (!config) throw new Error("Unknown Consumet anime provider.");
  const local = await packageConsumetAnimeStream(config.key, episodeId).catch((error) => {
    console.warn(`[content] ${config.label} local stream lookup failed:`, error.message || error);
    return null;
  });
  if (local?.url && isDirectStreamUrl(local.url)) return local;
  const external = await externalConsumetAnimeStream(config.key, episodeId).catch((error) => {
    console.warn(`[content] ${config.label} external stream lookup failed:`, error.message || error);
    return null;
  });
  if (external?.url && isDirectStreamUrl(external.url)) return external;
  return {
    route: "unavailable",
    url: "",
    provider: config.label,
    title: "Unavailable",
    message: "This anime server did not return a direct playable stream."
  };
}

async function vidlinkDirectRoute(mediaType, id, season = "1", episode = "1") {
  if (!VIDLINK_RESOLVER_BASE_URL || typeof fetch !== "function") return null;
  const params = new URLSearchParams({ id: String(id) });
  if (mediaType !== "movie") {
    params.set("s", String(season || "1"));
    params.set("e", String(episode || "1"));
  }
  const payload = await fetchWithTimeout(`${VIDLINK_RESOLVER_BASE_URL}/api?${params.toString()}`, {
    headers: { accept: "application/json" }
  }, 15000).catch(() => null);
  const stream = firstDirectStreamFromPayload(payload);
  if (!stream?.url) return null;
  return {
    route: "direct",
    url: stream.url,
    provider: "VidLink Direct",
    title: "VidLink Direct",
    headers: stream.headers || null
  };
}

async function cineProviderRoute(mediaType, id, season = "1", episode = "1") {
  if (!CINEPRO_BASE_URL || typeof fetch !== "function") return null;
  const endpoint = mediaType === "movie"
    ? `${CINEPRO_BASE_URL}/v1/movies/${encodeURIComponent(id)}?platform=web`
    : `${CINEPRO_BASE_URL}/v1/tv/${encodeURIComponent(id)}/seasons/${encodeURIComponent(season || "1")}/episodes/${encodeURIComponent(episode || "1")}?platform=web`;
  console.warn("[cineProviderRoute] Fetching:", endpoint);
  const payload = await fetchWithTimeout(endpoint, {
    headers: { accept: "application/json" }
  }, 90000).catch((err) => {  // 90s for CinePro cold start
    console.warn("[cineProviderRoute] Failed:", err.message || err);
    return null;
  });
  if (payload) console.warn("[cineProviderRoute] Got payload keys:", Object.keys(payload));
  const stream = firstDirectStreamFromPayload(payload);
  if (!stream?.url) return null;
  return {
    route: "direct",
    url: stream.url,
    provider: stream.provider || "CinePro",
    title: "CinePro",
    headers: stream.headers || null
  };
}

/**
 * Fetch ALL streaming sources from CinePro Core.
 * CinePro Core is an OMSS-compliant aggregator that discovers 10+ providers
 * (vidsrc, vidlink, vidapi, vidrock, vidnest, vidzee, vixsrc, fshare, cinesu, popr, etc.)
 * and returns all available streams for a given TMDB movie or TV episode.
 *
 * Response shape from CinePro:
 *   { sources: [{ url, provider, quality, headers, ... }], subtitles: [...], diagnostics: [...] }
 *
 * Returns every source as a flat array for the client to try one by one.
 */
async function cineproAllSources(mediaType, id, season = "1", episode = "1") {
  if (!CINEPRO_BASE_URL || typeof fetch !== "function") return { sources: [], subtitles: [] };
  // CinePro Core uses OMSS standard API format
  const endpoint = mediaType === "movie"
    ? `${CINEPRO_BASE_URL}/v1/movies/${encodeURIComponent(id)}?platform=web`
    : `${CINEPRO_BASE_URL}/v1/tv/${encodeURIComponent(id)}/seasons/${encodeURIComponent(season || "1")}/episodes/${encodeURIComponent(episode || "1")}?platform=web`;
  console.warn("[cineproAllSources] Fetching:", endpoint);
  try {
    const payload = await fetchWithTimeout(endpoint, {
      headers: { accept: "application/json" }
    }, 90000); // 90s for CinePro cold start
    console.warn("[cineproAllSources] Response keys:", Object.keys(payload || {}), "sources:", Array.isArray(payload?.sources) ? payload.sources.length : 0);
    const sources = Array.isArray(payload?.sources) ? payload.sources : [];
    const subtitles = Array.isArray(payload?.subtitles) ? payload.subtitles : [];
    // Flatten: collect ALL source URLs (not just the first direct one)
    const results = [];
    const collectSources = (obj, depth = 0) => {
      if (!obj || depth > 3) return;
      if (typeof obj === "string") {
        if (isDirectStreamUrl(obj)) {
          results.push({ url: obj, provider: "", quality: "" });
        } else if (obj.includes("/v1/proxy?data=")) {
          const rewritten = obj.replace("http://localhost:10000", CINEPRO_BASE_URL);
          results.push({ url: rewritten, provider: "", quality: "" });
        }
        return;
      }
      if (Array.isArray(obj)) {
        obj.forEach(item => collectSources(item, depth + 1));
        return;
      }
      if (typeof obj !== "object") return;
      // Direct stream URL fields
      const url = obj.url || obj.file || obj.src || obj.playlist || obj.streamUrl || "";
      if (url && isDirectStreamUrl(url)) {
        results.push({
          url,
          provider: obj.provider?.name || obj.provider?.id || obj.provider || obj.label || "",
          quality: obj.quality || obj.resolution || obj.label || "",
          headers: obj.headers || obj.proxyHeaders || null
        });
      }
      // Recurse into nested arrays/objects
      ["files", "data", "stream", "streams", "qualities"].forEach(key => {
        if (obj[key]) collectSources(obj[key], depth + 1);
      });
    };
    // Helper: decode a CinePro proxy data parameter to extract the inner stream URL.
    // Proxy URLs look like: /v1/proxy?data={"url":"https://...master.m3u8","headers":{...}}
    // Returns the decoded inner URL (e.g. the .m3u8) or null.
    function extractInnerUrlFromProxy(proxyUrl) {
      try {
        const q = new URL(proxyUrl, "http://localhost").searchParams;
        const dataRaw = q.get("data");
        if (!dataRaw) return null;
        const data = JSON.parse(decodeURIComponent(dataRaw));
        return data?.url || null;
      } catch { return null; }
    }

    // Process each source object from the sources array
    for (const source of sources) {
      const url = source?.url || "";
      const provider = source?.provider?.name || source?.provider?.id || source?.provider || "";
      
      // Check if URL is a CinePro proxy URL (wraps a real stream)
      // CinePro Core returns URLs like http://localhost:10000/v1/proxy?data={...}
      // We rewrite localhost:10000 to CINEPRO_BASE_URL so the proxy works remotely
      const isCineproProxy = url.includes("/v1/proxy?data=");
      if (url && isCineproProxy) {
        const rewrittenUrl = url.replace("http://localhost:10000", CINEPRO_BASE_URL);
        
        // Extract the inner .m3u8 URL from the proxy data
        const innerUrl = extractInnerUrlFromProxy(url);
        
        // Push inner URL if it's a direct stream
        if (innerUrl && innerUrl !== url && isDirectStreamUrl(innerUrl)) {
          results.push({
            url: innerUrl,
            provider: String(provider) + " (direct)",
            quality: source?.quality || source?.resolution || "",
            headers: source?.headers || null
          });
        }
        
        // Push proxy url as fallback
        results.push({
          url: rewrittenUrl,
          provider: String(provider),
          quality: source?.quality || source?.resolution || "",
          headers: source?.headers || null
        });
      } else if (url && isDirectStreamUrl(url)) {
        results.push({
          url,
          provider: String(provider),
          quality: source?.quality || source?.resolution || "",
          headers: source?.headers || null
        });
      }
      // Also check nested fields
      collectSources(source, 1);
    }
    // Deduplicate by URL — use full URL (including query params) for proxy URLs,
    // since each /v1/proxy?data={...} encodes a different actual stream.
    const seen = new Set();
    const deduped = results.filter(s => {
      const url = s.url || "";
      const key = url.includes("/v1/proxy?data=") ? url : url.split("?")[0];
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { sources: deduped, subtitles: [] };
  } catch (error) {
    console.warn("[cinepro] Source fetch failed:", error.message || error);
    return { sources: [], subtitles: [] };
  }
}

/**
 * Handle CinePro sources endpoint — returns ALL available stream URLs
 * from the CinePro Core instance so the client can auto-try each one.
 */
async function handleCineproSources(request, response) {
  if (request.method !== "POST") return sendApiError(response, 405, "CinePro sources route requires POST.");
  try {
    const body = await readBody(request);
    const mediaType = body.type === "movie" || body.mediaType === "movie" ? "movie" : "tv";
    const id = String(body.id || body.tmdbId || "").trim();
    if (!id) return sendApiError(response, 400, "TMDB id is required.");
    const season = String(body.season || "1");
    const episode = String(body.episode || "1");
    if (!CINEPRO_BASE_URL) {
      return sendApiData(response, 200, { sources: [], message: "CinePro is not configured on this server." });
    }
    const { sources, subtitles } = await cineproAllSources(mediaType, id, season, episode);
    const subtitleTracks = Array.isArray(subtitles) ? subtitles.filter(s => s?.url && (s.url.startsWith("http") || s.url.startsWith("/"))) : [];
    return sendApiData(response, 200, {
      sources,
      subtitles: subtitleTracks,
      cineproEnabled: true,
      message: sources.length > 0 ? `Found ${sources.length} stream(s)` : "No streams returned by CinePro"
    });
  } catch (error) {
    return sendApiError(response, 500, error.message || "CinePro sources lookup failed.");
  }
}

async function providerStreamRoute(mediaType, id, season, episode, provider) {
  const normalizedProvider = String(provider || "vidlink").toLowerCase();
  const normalizedType = mediaType === "movie" ? "movie" : "tv";
  const routes = [];
  if (normalizedProvider === "vidlink" || normalizedProvider === "all") {
    const route = await vidlinkDirectRoute(normalizedType, id, season, episode);
    if (route) routes.push(route);
  }
  if (normalizedProvider === "cinepro" || normalizedProvider === "cinehub" || normalizedProvider === "all") {
    const route = await cineProviderRoute(normalizedType, id, season, episode);
    if (route) routes.push(route);
  }
  if (normalizedProvider === "omss" || normalizedProvider === "all") {
    const route = await omssRoute(normalizedType, id, season, episode, "");
    if (route && route.route === "direct" && isDirectStreamUrl(route.url)) routes.push(route);
  }
  return routes[0] || {
    route: "unavailable",
    url: "",
    provider: provider || "",
    title: "Unavailable",
    message: "This server did not return a direct playable stream."
  };
}

async function omssRoute(mediaType, id, season, episode, title) {
  if (!OMSS_BASE_URL || typeof fetch !== "function") return null;

  const endpoint = mediaType === "movie"
    ? `${OMSS_BASE_URL}/v1/movies/${encodeURIComponent(id)}?platform=web`
    : `${OMSS_BASE_URL}/v1/tv/${encodeURIComponent(id)}/seasons/${encodeURIComponent(season)}/episodes/${encodeURIComponent(episode)}?platform=web`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const result = await fetch(endpoint, {
      headers: { accept: "application/json" },
      signal: controller.signal
    });
    if (!result.ok) return null;
    const body = await result.json();
    const source = Array.isArray(body.sources)
      ? body.sources.find((item) => item && item.url && item.streamable !== false) || body.sources.find((item) => item && item.url)
      : null;
    if (!source) return null;
    const sourceUrl = String(source.url);
    const direct = /\.(m3u8|mp4|mpd)(\?|$)/i.test(sourceUrl) || ["hls", "dash", "mp4"].includes(String(source.type || "").toLowerCase());
    return {
      route: direct ? "direct" : "embed",
      url: sourceUrl,
      provider: source.provider?.name || source.provider?.id || "OMSS",
      title: title || "Watch",
      diagnostics: Array.isArray(body.diagnostics) ? body.diagnostics : []
    };
  } catch (error) {
    console.warn("[content] OMSS provider failed:", error.message || error);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function watchRoute(kind, title, detailUrl) {
  const routes = await watchRoutes(kind, title, detailUrl);
  return routes[0] || {
    route: "unavailable",
    url: "",
    provider: "",
    title: title || "Unavailable",
    message: "No playable provider was available for this title."
  };
}

// Best-effort title → AniList id bridge, used so Nontongo's anime route
// (/anime/{anilistId}/{ep}/play) works even when the title came from a TMDB
// feed and no anilist:{id} marker was attached. Cached per normalized title.
const nontongoAnimeTitleCache = new Map();
async function nontongoAnimeId(title) {
  try {
    const q = String(title || "").trim();
    if (!q) return null;
    const normalized = q.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (normalized && nontongoAnimeTitleCache.has(normalized)) return nontongoAnimeTitleCache.get(normalized);
    const res = await Promise.race([
      fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        },
        body: JSON.stringify({
          query: "query($s: String){Page(page:1,perPage:5){media(search:$s,type:ANIME,sort:SEARCH_MATCH){id title{english romaji} synonyms}}}",
          variables: { s: q }
        })
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("anilist timeout")), 6000))
    ]);
    if (!res || !res.ok) {
      if (normalized) nontongoAnimeTitleCache.set(normalized, null);
      return null;
    }
    const data = await res.json();
    const list = (data && data.data && data.data.Page && data.data.Page.media) || [];
    const m = list[0];
    const id = (m ? String(m.id) : null);
    if (normalized) nontongoAnimeTitleCache.set(normalized, id);
    return id;
  } catch (e) {
    return null;
  }
}

async function watchRoutes(kind, title, detailUrl, season = "1", episode = "1", episodeMarker = "") {
  const normalizedKind = normalizeContentType(kind);
  const isAnimeKind = normalizedKind === "anime";
  const isDonghuaKind = normalizedKind === "donghua";
  let resolvedDetailUrl = String(detailUrl || "");
  const marker = String(episodeMarker || "").trim();
  // Keep the AniList id when present (anilist:{id} detail URLs). Nontongo
  // serves anime from /anime/{anilistId}/{ep}/play — its TMDB embed route is
  // dead for anime titles.
  const anilistMatch = /^anilist:(\d+)/i.exec(resolvedDetailUrl);
  // Chapter URLs carry the exact season/episode: tmdb-episode://{id}/{s}/{e}
  // and tmdb-movie://{id}. Let them override the generic 1/1 default so the
  // returned routes point at the EXACT episode the user selected.
  const chapterMatch = /^tmdb-(?:episode|movie):\/\/(\d+)(?:\/(\d+)\/(\d+))?/.exec(resolvedDetailUrl);
  if (chapterMatch) {
    resolvedDetailUrl = `tmdb://${normalizedKind === "movies" ? "movie" : "tv"}/${chapterMatch[1]}`;
    if (chapterMatch[2] && chapterMatch[3]) {
      season = chapterMatch[2];
      episode = chapterMatch[3];
    }
  }
  // The episode marker may arrive in the dedicated field (TMDB markers when it
  // was picked from a TMDB chapter grid, or a consumet://{provider}/{id}
  // marker when the app already resolved an anime episode id).
  const markerMatch = /^tmdb-(?:episode|movie):\/\/(\d+)(?:\/(\d+)\/(\d+))?/.exec(marker)
    || /^consumet:\/\/([^/]+)\/([^?]+)(?:\?ep=(\d+))?/.exec(marker);
  if (markerMatch && markerMatch[1]) {
    const markerType = /^tmdb-/.test(marker) ? "tmdb" : "consumet";
    if (["1", "2"].includes(markerMatch[1])) {
      // consumet://{provider}/{id} — the provider is the first group.
    }
    const tmdbId = markerType === "tmdb" ? markerMatch[1] : markerMatch[1];
    if (markerType === "tmdb") {
      resolvedDetailUrl = `tmdb://${normalizedKind === "movies" ? "movie" : "tv"}/${tmdbId}`;
      if (markerMatch[2] && markerMatch[3]) {
        season = markerMatch[2];
        episode = markerMatch[3];
      }
    }
  }

  const consumetMarkerMatch = /^consumet:\/\/([^/]+)\/([^?]+)(?:\?ep=(\d+))?/.exec(marker);
  const consumetProvider = consumetMarkerMatch ? consumetMarkerMatch[1] : "";
  const consumetEpisodeId = consumetMarkerMatch ? decodeURIComponent(consumetMarkerMatch[2]) : "";
  const markerEpisodeNumber = consumetMarkerMatch && consumetMarkerMatch[3]
    ? Number.parseInt(consumetMarkerMatch[3], 10)
    : (chapterMatch && chapterMatch[3] ? Number.parseInt(chapterMatch[3], 10) : 0);

  if (/^anilist:/i.test(resolvedDetailUrl) || !resolvedDetailUrl) {
    const tmdbType = normalizedKind === "movies" ? "movies" : (isAnimeKind ? "anime" : normalizedKind);
    const match = await tmdbBestMatch(tmdbType, title)
      || await wikidataTmdbMatch(tmdbType, title);
    if (match?.detailUrl) resolvedDetailUrl = match.detailUrl;
  }

  const tmdbMatch = /^tmdb:\/\/([^/]+)\/(\d+)/.exec(resolvedDetailUrl);
  if (tmdbMatch) {
    const mediaType = tmdbMatch[1] === "movie" || normalizedKind === "movies" ? "movie" : "tv";
    const id = tmdbMatch[2];
    const routes = [];

    if (isDonghuaKind) {
      // Donghua gets the Android DonghuaServer list (Server 1-4) — no movie
      // servers, no OMSS, no Consumet merge.
      const donghuaEmbeds = donghuaEmbedProviders(mediaType, id, season, episode);
      routes.push(...donghuaEmbeds.map((provider) => ({
        route: "embed",
        url: provider.url,
        provider: provider.provider,
        title: title || "Watch"
      })));
      return routes;
    }

    const omss = await omssRoute(mediaType, id, season, episode, title);
    if (omss) routes.push(omss);

    // Nontongo Server 3: movies/TV and anime alike use the TMDB embed on the
    // www host — it is frameable (frame-ancestors *) and works for most anime
    // titles (e.g. Doraemon, TMDB 65733). The /anime/{id}/{ep}/play router
    // page sends X-Frame-Options: sameorigin, so it can NEVER be framed from
    // our app. Only when no TMDB id resolved do we fall back to Nontongo's
    // own anime embed (embed-new.php) — the exact iframe nontongo.win itself
    // loads inside that router page.
    let nontongoOverride = "";
    if (isAnimeKind && !tmdbMatch) {
      let anilistId = anilistMatch ? anilistMatch[1] : null;
      if (!anilistId && title) anilistId = await nontongoAnimeId(title);
      if (anilistId) {
        nontongoOverride = `https://nontongo.win/anime/embed-new.php?id=${anilistId}&e=${encodeURIComponent(episode)}`;
      }
    }

    routes.push(...embedProviders(mediaType, id, season, episode, nontongoOverride).map((provider) => ({
      // Server 5 (VidLink ExoPlayer) must be exposed as a NATIVE route: the
      // TV app scrapes the VidLink page in a hidden WebView and plays the
      // resulting .m3u8/.mp4 in LibVLC. All other servers open in the
      // visible embedded web/browser player.
      route: provider.provider.includes("ExoPlayer") ? "native" : "embed",
      url: provider.url,
      provider: provider.provider,
      title: title || "Watch"
    })));
    return routes;
  }
  if (/^https?:\/\//i.test(resolvedDetailUrl)) {
    const direct = /\.(m3u8|mp4|mpd)(\?|$)/i.test(resolvedDetailUrl);
    return [{
      route: direct ? "direct" : "embed",
      url: resolvedDetailUrl,
      provider: direct ? "Direct" : "Web",
      title: title || "Watch"
    }];
  }
  return [{
    route: "unavailable",
    url: "",
    provider: "",
    title: title || "Unavailable",
    message: "No playable provider was available. Add TMDB credentials or OMSS on the backend for this title."
  }];
}

async function handleContentApi(request, response, pathname, url) {
  try {
    if (request.method === "GET" && pathname === "/api/content/home") {
      const type = normalizeContentType(url.searchParams.get("type"));
      const page = Math.max(1, Number(url.searchParams.get("page") || 1));
      return sendApiData(response, 200, { items: await contentHome(type, page) });
    }
    if (request.method === "GET" && pathname === "/api/content/search") {
      const type = normalizeContentType(url.searchParams.get("type"));
      const query = String(url.searchParams.get("q") || "").trim();
      const page = Math.max(1, Number(url.searchParams.get("page") || 1));
      return sendApiData(response, 200, { items: await contentSearch(type, query, page) });
    }

    if (request.method === "GET" && pathname === "/api/content/similar") {
      const detailUrl = String(url.searchParams.get("detailUrl") || "").trim();
      const limit = Math.max(1, Math.min(24, Number(url.searchParams.get("limit") || 12) || 12));
      return sendApiData(response, 200, { items: await tmdbSimilar(detailUrl, limit) });
    }
    if (request.method === "GET" && pathname === "/api/content/providers") {
      return sendApiData(response, 200, {
        omss: {
          enabled: Boolean(OMSS_BASE_URL)
        },
        vidlink: {
          enabled: Boolean(VIDLINK_RESOLVER_BASE_URL)
        },
        cinepro: {
          enabled: Boolean(CINEPRO_BASE_URL)
        },
        consumetAnime: {
          enabled: Boolean(consumetExtensions?.ANIME || CONSUMET_BASE_URL),
          localPackage: Boolean(consumetExtensions?.ANIME),
          externalBaseUrl: Boolean(CONSUMET_BASE_URL),
          providers: Object.entries(CONSUMET_ANIME_PROVIDERS).map(([key, value]) => ({
            key,
            label: value.label
          }))
        },
        directServers: ["VidLink Direct", "CinePro", "OMSS"],
        embeds: embedProviders("movie", "{tmdb_id}").map((provider) => provider.provider)
      });
    }
    if (request.method === "GET" && pathname === "/api/content/anime/episodes") {
      const provider = String(url.searchParams.get("provider") || "hianime").trim();
      const query = String(url.searchParams.get("q") || "").trim();
      if (!query) return sendApiError(response, 400, "Anime title query is required.");
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") || 300) || 300));
      const gateUser = await resolveOptionalUser(request);
      const payload = await consumetAnimeEpisodes(provider, query, limit);
      const config = consumetAnimeProvider(provider);
      return sendApiData(response, 200, gateConsumetEpisodeList(gateUser, config ? config.key : provider, payload));
    }
    if (request.method === "GET" && pathname === "/api/content/anime/stream") {
      const provider = String(url.searchParams.get("provider") || "hianime").trim();
      const episodeId = String(url.searchParams.get("episodeId") || "").trim();
      if (!episodeId) return sendApiError(response, 400, "Consumet episode id is required.");
      const streamUser = await resolveOptionalUser(request);
      assertConsumetEpisodeAllowed(streamUser, provider, episodeId);
      return sendApiData(response, 200, await consumetAnimeStreamRoute(provider, episodeId));
    }
    if (request.method === "GET" && pathname === "/api/content/stream") {
      const mediaType = String(url.searchParams.get("type") || "movie").toLowerCase() === "movie" ? "movie" : "tv";
      const id = String(url.searchParams.get("id") || "").trim();
      if (!id) return sendApiError(response, 400, "TMDB id is required.");
      const season = String(url.searchParams.get("season") || "1");
      const episode = String(url.searchParams.get("episode") || "1");
      const provider = String(url.searchParams.get("provider") || "vidlink");
      const streamGateUser = await resolveOptionalUser(request);
      const streamGate = episodeGateState(
        streamGateUser,
        mediaType === "movie" ? "movie" : "tv",
        `tmdb://${mediaType === "movie" ? "movies" : "tv"}/${id}`,
        season,
        episode
      );
      if (streamGate) throw premiumRequiredError(streamGate);
      return sendApiData(response, 200, await providerStreamRoute(mediaType, id, season, episode, provider));
    }
    if (request.method === "POST" && pathname === "/api/content/cinepro/sources") {
      return await handleCineproSources(request, response);
    }
    if (request.method === "POST" && pathname === "/api/content/chapters") {
      const body = await readBody(request);
      const chaptersUser = await resolveOptionalUser(request);
      const lockPayload = applyEpisodeLocks(
        chaptersUser,
        body.kind,
        body.detailUrl,
        await contentChapters(body.kind, body.detailUrl, body.title, body.sourceName)
      );
      return sendApiData(response, 200, lockPayload);
    }
    if (request.method === "POST" && pathname === "/api/content/chapter-text") {
      const body = await readBody(request);
      return sendApiData(response, 200, {
        text: await contentChapterText(body.chapterUrl, body.title, body.sourceName)
      });
    }
    if (request.method === "POST" && pathname === "/api/content/manga-pages") {
      const body = await readBody(request);
      const pages = await mangaUnified.mangaPages(body.chapterUrl).catch(() => []);
      const live = pages.length ? pages : await mangadexPages(body.chapterUrl).catch(() => []);
      return sendApiData(response, 200, { pages: live });
    }
    if (request.method === "POST" && pathname === "/api/content/watch-route") {
      const body = await readBody(request);
      const routeGateUser = await resolveOptionalUser(request);
      const routeGate = episodeGateState(routeGateUser, body.kind, body.detailUrl, "1", body.episode || "1");
      if (routeGate) throw premiumRequiredError(routeGate);
      return sendApiData(response, 200, await watchRoute(body.kind, body.title, body.detailUrl));
    }
    if (request.method === "POST" && pathname === "/api/content/watch-routes") {
      const body = await readBody(request);
      const routesGateUser = await resolveOptionalUser(request);
      const routesGate = episodeGateState(
        routesGateUser,
        body.kind,
        body.detailUrl,
        body.season || "1",
        body.episode || "1"
      );
      if (routesGate) throw premiumRequiredError(routesGate);
      return sendApiData(response, 200, {
        routes: await watchRoutes(
          body.kind,
          body.title,
          body.detailUrl,
          body.season || "1",
          body.episode || "1",
          body.episodeMarker || body.episodeUrl || ""
        )
      });
    }
    return sendApiError(response, 404, "Content API route not found.");
  } catch (error) {
    const status = error && error.statusCode ? error.statusCode : 400;
    if (error && error.code) {
      // Structured errors (e.g. 402 PREMIUM_REQUIRED) carry machine-readable
      // code + upgrade payload so clients can open the payment sheet.
      return sendJson(response, status, {
        ok: false,
        data: null,
        error: error.message || "Content request failed.",
        code: error.code,
        upgrade: error.upgrade || null
      });
    }
    return sendApiError(response, status, error.message || "Content request failed.");
  }
}

async function handleRegister(request, response) {
  const body = await readBody(request);
  const username = String(body.username || "").trim();
  const email = normalizeEmail(body.email);
  const password = String(body.password || "");
  const recoverySecret = String(body.recoverySecret || body.secretKey || "").trim();

  if (username.length < 2) return sendError(response, 400, "Username must be at least 2 characters.");
  if (!email.includes("@") || !email.includes(".")) return sendError(response, 400, "Enter a valid email.");
  if (password.length < 6) return sendError(response, 400, "Password must be at least 6 characters.");
  if (recoverySecret.length < 10) return sendError(response, 400, "Recovery secret must be at least 10 characters.");
  const recoverySecretHash = hashRecoverySecret(recoverySecret);

  await ensurePremiumSeedUser();

  if (supabaseEnabled()) {
    if (await findSupabaseUserByEmail(email)) {
      return sendError(response, 409, "An account with this email already exists.");
    }
    if (await findSupabaseUserByRecoveryHash(recoverySecretHash)) {
      return sendError(response, 409, "That recovery secret is already used. Choose another one.");
    }
    const passwordRecord = hashPassword(password);
    const user = await insertSupabaseUser({
      id: crypto.randomUUID(),
      username,
      email,
      passwordSalt: passwordRecord.salt,
      passwordHash: passwordRecord.hash,
      recoverySecretHash,
      plan: email === PREMIUM_SEED_EMAIL || COMPLIMENTARY_PREMIUM_EMAILS.has(email) ? "premium" : "free",
      billingStatus: email === PREMIUM_SEED_EMAIL || COMPLIMENTARY_PREMIUM_EMAILS.has(email) ? "active" : "none",
      paidUntil: null,
      state: normalizeUserState({}),
      createdAt: new Date().toISOString()
    });
    const token = await createSupabaseSession(user.id);
    return sendJson(response, 201, { token, user: publicUser(user) });
  }

  const data = readData();
  seedPremiumUserInFile(data);
  if (data.users.some((user) => user.email === email)) {
    return sendError(response, 409, "An account with this email already exists.");
  }
  if (data.users.some((user) => user.recoverySecretHash === recoverySecretHash)) {
    return sendError(response, 409, "That recovery secret is already used. Choose another one.");
  }

  const passwordRecord = hashPassword(password);
  const user = {
    id: crypto.randomUUID(),
    username,
    email,
    passwordSalt: passwordRecord.salt,
    passwordHash: passwordRecord.hash,
    recoverySecretHash,
    plan: email === PREMIUM_SEED_EMAIL || COMPLIMENTARY_PREMIUM_EMAILS.has(email) ? "premium" : "free",
    billingStatus: email === PREMIUM_SEED_EMAIL || COMPLIMENTARY_PREMIUM_EMAILS.has(email) ? "active" : "none",
    paidUntil: null,
    state: normalizeUserState({}),
    createdAt: new Date().toISOString()
  };
  data.users.push(user);
  const token = createSession(data, user.id);
  writeData(data);

  return sendJson(response, 201, { token, user: publicUser(user) });
}


async function handleLogin(request, response) {
  const body = await readBody(request);
  const email = normalizeEmail(body.email);
  const password = String(body.password || "");
  await ensurePremiumSeedUser();

  const ip = getClientIp(request);
  const emailKey = `email:${email}`;

  if (isAuthRateLimited(ip) || isAuthRateLimited(emailKey)) {
    return sendError(response, 429, "Too many login attempts. Please try again in 15 minutes.");
  }

  if (supabaseEnabled()) {
    const user = await findSupabaseUserByEmail(email);
    if (!user || !passwordMatches(password, user.passwordSalt, user.passwordHash)) {
      recordAuthAttempt(ip);
      recordAuthAttempt(emailKey);
      return sendError(response, 401, "Email or password is incorrect.");
    }
    try {
      await assertCanCreateSession(user);
    } catch (error) {
      return sendError(response, error.statusCode || 403, error.message);
    }
    resetAuthAttempts(ip);
    resetAuthAttempts(emailKey);
    const token = await createSupabaseSession(user.id);
    return sendJson(response, 200, { token, user: publicUser(user) });
  }

  const data = readData();
  seedPremiumUserInFile(data);
  const user = data.users.find((item) => item.email === email);

  if (!user || !passwordMatches(password, user.passwordSalt, user.passwordHash)) {
    recordAuthAttempt(ip);
    recordAuthAttempt(emailKey);
    return sendError(response, 401, "Email or password is incorrect.");
  }
  try {
    await assertCanCreateSession(user);
  } catch (error) {
    return sendError(response, error.statusCode || 403, error.message);
  }

  resetAuthAttempts(ip);
  resetAuthAttempts(emailKey);
  const token = createSession(data, user.id);
  writeData(data);

  return sendJson(response, 200, { token, user: publicUser(user) });
}

async function handleMe(request, response) {
  await ensurePremiumSeedUser();
  if (supabaseEnabled()) {
    const user = await findSupabaseSessionUser(getBearerToken(request));
    if (!user) return sendError(response, 401, "Session expired. Please sign in again.");
    return sendJson(response, 200, { user: publicUser(user) });
  }
  const data = readData();
  seedPremiumUserInFile(data);
  const user = findSessionUser(data, getBearerToken(request));

  if (!user) return sendError(response, 401, "Session expired. Please sign in again.");
  return sendJson(response, 200, { user: publicUser(user) });
}

async function handleLogout(request, response) {
  if (supabaseEnabled()) {
    await removeSupabaseSession(getBearerToken(request));
    return sendJson(response, 200, { ok: true });
  }
  const data = readData();
  removeSession(data, getBearerToken(request));
  writeData(data);
  return sendJson(response, 200, { ok: true });
}

async function handleRecoverAccount(request, response) {
  const body = await readBody(request);
  const recoverySecret = String(body.recoverySecret || body.secretKey || "").trim();
  if (recoverySecret.length < 10) return sendError(response, 400, "Recovery secret must be at least 10 characters.");
  await ensurePremiumSeedUser();

  const ip = getClientIp(request);
  const secretKey = `recoverySecret:${recoverySecret}`;

  if (isAuthRateLimited(ip) || isAuthRateLimited(secretKey)) {
    return sendError(response, 429, "Too many recovery attempts. Please try again in 15 minutes.");
  }

  const secretHash = hashRecoverySecret(recoverySecret);
  const user = supabaseEnabled()
    ? await findSupabaseUserByRecoveryHash(secretHash)
    : (() => {
        const data = readData();
        seedPremiumUserInFile(data);
        writeData(data);
        return data.users.find((item) => item.recoverySecretHash === secretHash);
      })();

  if (!user) {
    recordAuthAttempt(ip);
    recordAuthAttempt(secretKey);
    return sendError(response, 404, "No account matched that recovery secret.");
  }
  try {
    await assertCanCreateSession(user);
  } catch (error) {
    return sendError(response, error.statusCode || 403, error.message);
  }
  resetAuthAttempts(ip);
  resetAuthAttempts(secretKey);
  const token = supabaseEnabled()
    ? await createSupabaseSession(user.id)
    : (() => {
        const data = readData();
        seedPremiumUserInFile(data);
        const active = data.users.find((item) => item.id === user.id);
        const nextToken = createSession(data, active.id);
        writeData(data);
        return nextToken;
      })();
  return sendJson(response, 200, {
    token,
    user: publicUser(user),
    message: "Account recovered. You are signed in; set a new password if you forgot the old one."
  });
}

async function handleResetPassword(request, response) {
  const token = getBearerToken(request);
  const body = await readBody(request);
  const password = String(body.password || "");
  if (password.length < 6) return sendError(response, 400, "Password must be at least 6 characters.");
  const passwordRecord = hashPassword(password);
  if (supabaseEnabled()) {
    const user = await findSupabaseSessionUser(token);
    if (!user) return sendError(response, 401, "Session expired. Please sign in again.");
    const updated = await updateSupabaseUser(user.id, {
      password_salt: passwordRecord.salt,
      password_hash: passwordRecord.hash
    });
    return sendJson(response, 200, { user: publicUser(updated) });
  }
  const data = readData();
  const user = findSessionUser(data, token);
  if (!user) return sendError(response, 401, "Session expired. Please sign in again.");
  user.passwordSalt = passwordRecord.salt;
  user.passwordHash = passwordRecord.hash;
  writeData(data);
  return sendJson(response, 200, { user: publicUser(user) });
}

async function requireApiUser(request, response) {
  const token = getBearerToken(request);
  const user = supabaseEnabled()
    ? await findSupabaseSessionUser(token)
    : findSessionUser(readData(), token);
  if (!user) {
    sendError(response, 401, "Session expired. Please sign in again.");
    return null;
  }
  return user;
}

function subscriptionPayload(user, currency) {
  const plan = billingPlanFor(user?.plan);
  const selectedCurrency = detectRequestCurrency(null, currency);
  const featured = planForClient(BILLING_PLANS[DEFAULT_PREMIUM_PLAN_ID], selectedCurrency);
  return {
    user: publicUser(user),
    premium: isPremiumUser(user),
    currentPlan: plan.id,
    // ── legacy fields (always NGN integers) for older clients ──
    monthlyFee: planTierAmount(BILLING_PLANS[DEFAULT_PREMIUM_PLAN_ID]),
    currency: BILLING_DEFAULT_CURRENCY,
    // ── currency-aware fields ──
    selectedCurrency,
    monthlyFeeMajor: featured.amountMajor,
    monthlyFeeLabel: featured.priceLabel,
    supportedCurrencies: billingCurrencyOptions(),
    maxDevices: userMaxDevices(user),
    plans: availableBillingPlans(selectedCurrency),
    freePreview: {
      episodicFraction: EPISODIC_FREE_FRACTION,
      movieMs: MOVIE_FREE_PREVIEW_MS
    }
  };
}

async function handleBillingStatus(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  const requested = url.searchParams.get("currency");
  const header = String(request.headers["accept-language"] || "");
  const currency = requested
    ? detectRequestCurrency(request, requested)
    : detectRequestCurrency({ headers: { "accept-language": header } });
  return sendJson(response, 200, subscriptionPayload(user, currency));
}

async function flutterwaveRequest(pathname, { method = "GET", body } = {}) {
  if (!FLUTTERWAVE_SECRET_KEY) {
    throw new Error("Flutterwave is not configured on the server.");
  }
  const response = await fetch(`https://api.flutterwave.com/v3/${pathname.replace(/^\/+/, "")}`, {
    method,
    headers: {
      authorization: `Bearer ${FLUTTERWAVE_SECRET_KEY}`,
      accept: "application/json",
      "content-type": "application/json"
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  const payload = text ? JSON.parse(text) : null;
  if (!response.ok) {
    throw new Error(payload?.message || `Flutterwave request failed (${response.status}).`);
  }
  return payload;
}

function addOneMonth(date = new Date()) {
  const next = new Date(date.getTime());
  next.setMonth(next.getMonth() + 1);
  return next.toISOString();
}

async function recordBillingEvent({ userId, txRef, transactionId, status, amount, currency, raw }) {
  const event = {
    user_id: userId || null,
    provider: "flutterwave",
    tx_ref: txRef || null,
    transaction_id: transactionId ? String(transactionId) : null,
    status: status || "unknown",
    amount: Number(amount || 0),
    currency: currency || "NGN",
    raw: raw || {}
  };
  if (supabaseEnabled()) {
    await supabaseRequest("novel_billing_events?on_conflict=tx_ref", {
      method: "POST",
      prefer: "resolution=merge-duplicates",
      body: event
    });
    return;
  }
  const data = readData();
  data.billingEvents = Array.isArray(data.billingEvents) ? data.billingEvents : [];
  const existingIndex = data.billingEvents.findIndex((item) => item.txRef && item.txRef === txRef);
  const savedEvent = {
    id: existingIndex >= 0 ? data.billingEvents[existingIndex].id : crypto.randomUUID(),
    userId: userId || null,
    txRef: txRef || null,
    transactionId: transactionId ? String(transactionId) : null,
    status: status || "unknown",
    amount: Number(amount || 0),
    currency: currency || "NGN",
    raw: raw || {},
    createdAt: existingIndex >= 0 ? data.billingEvents[existingIndex].createdAt : new Date().toISOString()
  };
  if (existingIndex >= 0) data.billingEvents[existingIndex] = savedEvent;
  else data.billingEvents.push(savedEvent);
  writeData(data);
}

async function markUserPremium(userId, payment, planId = DEFAULT_PREMIUM_PLAN_ID) {
  const plan = billingPlanFor(planId);
  if (!plan.premium) throw new Error("Invalid paid plan.");
  const paidUntil = addOneMonth();
  if (supabaseEnabled()) {
    const user = await updateSupabaseUser(userId, {
      plan: plan.id,
      billing_status: "active",
      paid_until: paidUntil
    });
    await recordBillingEvent({
      userId,
      txRef: payment.txRef,
      transactionId: payment.transactionId,
      status: payment.status,
      amount: payment.amount,
      currency: payment.currency,
      raw: payment.raw
    });
    return user;
  }
  const data = readData();
  const user = data.users.find((item) => item.id === userId);
  if (!user) throw new Error("Account not found for this payment.");
  user.plan = plan.id;
  user.billingStatus = "active";
  user.paidUntil = paidUntil;
  data.billingEvents = Array.isArray(data.billingEvents) ? data.billingEvents : [];
  data.billingEvents.push({
    id: crypto.randomUUID(),
    userId,
    txRef: payment.txRef || null,
    transactionId: payment.transactionId ? String(payment.transactionId) : null,
    status: payment.status,
    amount: Number(payment.amount || 0),
    currency: payment.currency || "NGN",
    raw: payment.raw || {},
    createdAt: new Date().toISOString()
  });
  writeData(data);
  return user;
}

function extractCheckoutUserId(txRef) {
  const value = String(txRef || "");
  return /^novelapp-sub-[a-z0-9_]+-([0-9a-f-]{36})-/i.exec(value)?.[1]
    || /^novelapp-sub-([0-9a-f-]{36})-/i.exec(value)?.[1]
    || null;
}

function extractCheckoutPlanId(txRef) {
  const value = String(txRef || "");
  return /^novelapp-sub-([a-z0-9_]+)-[0-9a-f-]{36}-/i.exec(value)?.[1]
    || DEFAULT_PREMIUM_PLAN_ID;
}

async function handleBillingCheckout(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;
  const body = request.method === "POST" ? await readBody(request).catch(() => ({})) : {};
  const requestedPlan = billingPlanFor(body.planId || body.plan || DEFAULT_PREMIUM_PLAN_ID);
  // `sellable: false` marks a retired plan: existing holders keep it, but it can
  // no longer be bought. Without this, a direct API call could still buy the
  // retired second AI tier and bypass the single-AI-tier rule.
  if (!requestedPlan.premium || requestedPlan.sellable === false) {
    return sendError(response, 400, "Choose a paid plan.");
  }
  // Tier comparison uses the NGN price so it never depends on live FX rates.
  const currentPlan = billingPlanFor(user.plan);
  if (isPremiumUser(user) && planTierAmount(currentPlan) >= planTierAmount(requestedPlan)) {
    return sendJson(response, 200, { ...subscriptionPayload(user, body.currency), alreadyPremium: true });
  }
  // Explicit currency wins; otherwise fall back to Accept-Language / NGN.
  const price = resolvePlanPrice(requestedPlan, detectRequestCurrency(request, body.currency));
  const txRef = `novelapp-sub-${requestedPlan.id}-${user.id}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const payload = await flutterwaveRequest("payments", {
    method: "POST",
    body: {
      tx_ref: txRef,
      amount: price.amount,
      currency: price.currency,
      // Flutterwave requires `country` to match `currency` on multicurrency
      // charges. Omitting it silently defaults to NGN/NG, which rejects any
      // non-NGN currency.
      country: price.country,
      redirect_url: `${PUBLIC_APP_URL}/billing-return.html`,
      customer: {
        email: user.email,
        name: user.username
      },
      customizations: {
        title: requestedPlan.label,
        description: requestedPlan.description
      },
      meta: {
        user_id: user.id,
        plan: requestedPlan.id,
        currency: price.currency
      }
    }
  });
  const link = payload?.data?.link;
  if (!link) throw new Error("Flutterwave did not return a checkout link.");
  return sendJson(response, 200, {
    link,
    txRef,
    // ── legacy fields (always NGN integers) ──
    amount: planTierAmount(requestedPlan),
    currency: BILLING_DEFAULT_CURRENCY,
    // ── currency-aware fields ──
    selectedCurrency: price.currency,
    amountMajor: price.amount,
    priceLabel: formatMoney(price.amount, price.currency),
    country: price.country,
    plan: planForClient(requestedPlan, price.currency)
  });
}

// Accept a paid amount if it meets or exceeds the expected price for the
// SETTLED currency. A half-minor-unit slack absorbs float representation error
// (1.99 * 100 === 198.99999...); overpayment is allowed, underpayment is not.
// There is deliberately no FX tolerance: Flutterwave charges exactly the amount
// we requested, so a mismatch means tampering or a stale price, not a moving
// exchange rate.
function paidAmountCovers(paid, expected, currency) {
  const tolerance = 1 / Math.pow(10, currencyMeta(currency).decimals);
  return Number(paid || 0) + tolerance / 2 >= Number(expected || 0);
}

async function verifyFlutterwavePayment({ transactionId, txRef }) {
  const payload = transactionId
    ? await flutterwaveRequest(`transactions/${encodeURIComponent(transactionId)}/verify`)
    : await flutterwaveRequest(`transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`);
  const data = payload?.data || {};
  const amount = Number(data.amount || 0);
  const currency = normalizeCurrency(data.currency);
  const settlementCurrency = String(data.currency || "").toUpperCase();
  const status = String(data.status || "").toLowerCase();
  const resolvedTxRef = data.tx_ref || txRef;
  const planId = data.meta?.plan || extractCheckoutPlanId(resolvedTxRef);
  const plan = billingPlanFor(planId);
  // Price the plan in whatever currency the customer actually settled in. Using
  // the plan's single NGN price here is what used to reject every international
  // (USD/GBP/EUR) payment even though the card had already been charged.
  const expectedPrice = currency ? planPriceFor(plan, currency) : null;
  const amountOk = expectedPrice ? paidAmountCovers(amount, expectedPrice.amount, currency) : false;
  if (!plan.premium || status !== "successful" || !currency || !amountOk) {
    console.warn(
      "[billing] Rejecting Flutterwave payment",
      JSON.stringify({ txRef: resolvedTxRef, planId, status: data.status, settlementCurrency, amount, expected: expectedPrice })
    );
    await recordBillingEvent({
      userId: extractCheckoutUserId(resolvedTxRef),
      txRef: resolvedTxRef,
      transactionId: data.id || transactionId,
      status: data.status || status,
      amount,
      currency: settlementCurrency || BILLING_DEFAULT_CURRENCY,
      // `raw` is jsonb so the full settlement detail is preserved for manual
      // reconciliation without a schema change.
      raw: {
        payload,
        reason: !plan.premium ? "unknown_plan"
          : status !== "successful" ? "not_successful"
            : !currency ? "unsupported_currency"
              : "amount_below_price",
        expectedAmount: expectedPrice ? expectedPrice.amount : null,
        expectedCurrency: expectedPrice ? expectedPrice.currency : null
      }
    });
    throw new Error("Payment was not successful for the selected subscription.");
  }
  const userId = data.meta?.user_id || extractCheckoutUserId(resolvedTxRef);
  if (!userId) throw new Error("Payment did not include an account id.");
  return markUserPremium(userId, {
    txRef: resolvedTxRef,
    transactionId: data.id || transactionId,
    status: data.status || status,
    amount,
    currency,
    // Keep the settlement breakdown for accounting (fee/FX visibility).
    raw: {
      payload,
      settlement: {
        currency,
        chargedAmount: amount,
        settledAmount: data.amount_settled != null ? Number(data.amount_settled) : null,
        appliedFee: data.applied_fee != null ? Number(data.applied_fee) : null,
        paymentType: data.payment_type || null,
        processorResponse: data.processor_response || null
      }
    }
  }, plan.id);
}

async function handleBillingVerify(request, response) {
  const body = await readBody(request);
  const transactionId = body.transactionId || body.transaction_id || body.id;
  const txRef = body.txRef || body.tx_ref;
  if (!transactionId && !txRef) return sendError(response, 400, "Payment reference is required.");
  const user = await verifyFlutterwavePayment({ transactionId, txRef });
  return sendJson(response, 200, subscriptionPayload(user, body.currency));
}

async function handleFlutterwaveWebhook(request, response) {
  if (FLUTTERWAVE_SECRET_HASH) {
    const signature = String(request.headers["verif-hash"] || "");
    if (signature !== FLUTTERWAVE_SECRET_HASH) {
      return sendError(response, 401, "Invalid webhook signature.");
    }
  }
  const payload = await readBody(request);
  const data = payload?.data || payload;
  const transactionId = data?.id || data?.transaction_id;
  const txRef = data?.tx_ref;
  if (transactionId || txRef) {
    await verifyFlutterwavePayment({ transactionId, txRef }).catch(async (error) => {
      await recordBillingEvent({
        userId: data?.meta?.user_id || extractCheckoutUserId(txRef),
        txRef,
        transactionId,
        status: data?.status || "failed",
        amount: data?.amount,
        currency: data?.currency,
        raw: { payload, error: error.message }
      });
    });
  }
  return sendJson(response, 200, { received: true });
}

function normalizeUserState(rawState) {
  const state = rawState && typeof rawState === "object" ? rawState : {};
  const now = Date.now();
  const updatedAt = typeof state.updatedAt === "number"
    ? state.updatedAt
    : typeof state.updatedAt === "string"
      ? (Date.parse(state.updatedAt) || now)
      : now;
  return {
    favorites: Array.isArray(state.favorites) ? state.favorites.slice(0, 250) : [],
    readHistory: Array.isArray(state.readHistory) ? state.readHistory.slice(0, 100) : [],
    watchHistory: Array.isArray(state.watchHistory) ? state.watchHistory.slice(0, 100) : [],
    searchHistory: Array.isArray(state.searchHistory) ? state.searchHistory.slice(0, 60) : [],
    updatedAt
  };
}

function itemTime(item, fallback = 0) {
  if (!item || typeof item !== "object") return fallback;
  const raw = item.updatedAt ?? item.addedAt ?? item.timestamp ?? fallback;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") return Date.parse(raw) || fallback;
  return fallback;
}

function mergeByKey(existing, incoming, keyFn, limit, fallbackTime = Date.now()) {
  const map = new Map();
  for (const item of [...existing, ...incoming]) {
    if (!item || typeof item !== "object") continue;
    const key = keyFn(item);
    if (!key) continue;
    const previous = map.get(key);
    if (!previous || itemTime(item, fallbackTime) >= itemTime(previous, 0)) {
      map.set(key, item);
    }
  }
  return [...map.values()]
    .sort((a, b) => itemTime(b, 0) - itemTime(a, 0))
    .slice(0, limit);
}

function mergeUserState(existingState, incomingState) {
  const existing = normalizeUserState(existingState);
  const incoming = normalizeUserState(incomingState);
  const now = Date.now();
  return {
    favorites: mergeByKey(
      existing.favorites,
      incoming.favorites,
      (item) => String(item.id || item.detailPageUrl || item.detailUrl || "").trim(),
      250,
      now
    ),
    readHistory: mergeByKey(
      existing.readHistory,
      incoming.readHistory,
      (item) => String(item.chapterUrl || `${item.parentId || ""}:${item.chapterTitle || ""}`).trim(),
      100,
      now
    ),
    watchHistory: mergeByKey(
      existing.watchHistory,
      incoming.watchHistory,
      (item) => String(item.streamUrl || `${item.parentId || ""}:${item.episodeNumber || ""}`).trim(),
      100,
      now
    ),
    searchHistory: mergeByKey(
      existing.searchHistory,
      incoming.searchHistory,
      (item) => `${String(item.tab || item.kind || "").trim().toLowerCase()}:${String(item.query || "").trim().toLowerCase()}`,
      60,
      now
    ),
    updatedAt: now
  };
}

async function handleGetUserState(request, response) {
  if (supabaseEnabled()) {
    const user = await findSupabaseSessionUser(getBearerToken(request));
    if (!user) return sendError(response, 401, "Session expired. Please sign in again.");
    const state = await getSupabaseUserState(user.id);
    return sendJson(response, 200, { user: publicUser(user), state });
  }
  const data = readData();
  const user = findSessionUser(data, getBearerToken(request));

  if (!user) return sendError(response, 401, "Session expired. Please sign in again.");
  user.state = normalizeUserState(user.state);
  return sendJson(response, 200, {
    user: publicUser(user),
    state: user.state
  });
}

async function handlePutUserState(request, response) {
  if (supabaseEnabled()) {
    const user = await findSupabaseSessionUser(getBearerToken(request));
    if (!user) return sendError(response, 401, "Session expired. Please sign in again.");
    const body = await readBody(request);
    const existing = await getSupabaseUserState(user.id);
    const merged = mergeUserState(existing, body.state || body);
    const state = await putSupabaseUserState(user.id, merged);
    return sendJson(response, 200, { user: publicUser(user), state });
  }
  const data = readData();
  const user = findSessionUser(data, getBearerToken(request));

  if (!user) return sendError(response, 401, "Session expired. Please sign in again.");
  const body = await readBody(request);
  user.state = mergeUserState(user.state, body.state || body);
  writeData(data);
  return sendJson(response, 200, {
    user: publicUser(user),
    state: user.state
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  AI Novel Generation Endpoints and Helpers
// ─────────────────────────────────────────────────────────────────────────────

async function callGeminiApi(prompt, systemInstruction = "") {
  if (!GOOGLE_API_KEY) {
    throw new Error("GOOGLE_API_KEY is not configured on the server.");
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GOOGLE_API_KEY}`;
  const payload = {
    contents: [
      {
        parts: [
          { text: prompt }
        ]
      }
    ]
  };
  if (systemInstruction) {
    payload.systemInstruction = {
      parts: [
        { text: systemInstruction }
      ]
    };
  }

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Gemini API call failed (${res.status}): ${text}`);
  }
  const data = JSON.parse(text);
  const resultText = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!resultText) {
    throw new Error("No response content generated by Gemini.");
  }
  return resultText;
}

async function getUserAiCredits(userId, month) {
  if (supabaseEnabled()) {
    const rows = await supabaseRequest(`novel_ai_credits?user_id=eq.${encodeURIComponent(userId)}&month=eq.${encodeURIComponent(month)}&select=*`);
    if (rows && rows.length > 0) {
      return rows[0];
    }
  } else {
    const data = readData();
    if (!data.aiCredits) data.aiCredits = [];
    let entry = data.aiCredits.find(c => c.user_id === userId && c.month === month);
    if (!entry) {
      entry = { user_id: userId, month, used_short: 0, used_long: 0 };
      data.aiCredits.push(entry);
      writeData(data);
    }
    return entry;
  }
  return { used_short: 0, used_long: 0 };
}

async function incrementUserAiCredits(userId, month, type) {
  if (supabaseEnabled()) {
    const existing = await getUserAiCredits(userId, month);
    const body = {
      user_id: userId,
      month,
      used_short: (existing.used_short || 0) + (type === "short" ? 1 : 0),
      used_long: (existing.used_long || 0) + (type === "long" ? 1 : 0),
      updated_at: new Date().toISOString()
    };
    if (existing.id) {
      body.id = existing.id;
    }
    await supabaseRequest("novel_ai_credits?on_conflict=user_id,month", {
      method: "POST",
      prefer: "resolution=merge-duplicates",
      body
    });
  } else {
    const data = readData();
    if (!data.aiCredits) data.aiCredits = [];
    let entry = data.aiCredits.find(c => c.user_id === userId && c.month === month);
    if (!entry) {
      entry = { user_id: userId, month, used_short: 0, used_long: 0 };
      data.aiCredits.push(entry);
    }
    if (type === "short") entry.used_short++;
    else entry.used_long++;
    writeData(data);
  }
}

async function getAiNovels(page = 1) {
  const limit = 20;
  const offset = (page - 1) * limit;
  if (supabaseEnabled()) {
    return await supabaseRequest(`novel_ai_generated?select=*&order=created_at.desc&limit=${limit}&offset=${offset}`);
  } else {
    const data = readData();
    if (!data.aiNovels) data.aiNovels = [];
    return data.aiNovels.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(offset, offset + limit);
  }
}

async function getAiNovelById(id) {
  if (supabaseEnabled()) {
    const rows = await supabaseRequest(`novel_ai_generated?id=eq.${encodeURIComponent(id)}&select=*`);
    return rows?.[0] || null;
  } else {
    const data = readData();
    if (!data.aiNovels) data.aiNovels = [];
    return data.aiNovels.find(n => n.id === id) || null;
  }
}

async function insertAiNovel(novel) {
  if (supabaseEnabled()) {
    const rows = await supabaseRequest("novel_ai_generated", {
      method: "POST",
      prefer: "return=representation",
      body: novel
    });
    return rows?.[0];
  } else {
    const data = readData();
    if (!data.aiNovels) data.aiNovels = [];
    data.aiNovels.push(novel);
    writeData(data);
    return novel;
  }
}

function calculateQuota(plan, credits) {
  const usedShort = credits.used_short || 0;
  const usedLong = credits.used_long || 0;
  let limitShort = 6;
  let limitLong = 4;

  if (plan === "ai_creator_unlimited" || plan === "premium_unlimited") {
    limitShort = -1;
    limitLong = -1;
  } else if (plan === "ai_creator_20") {
    const totalUsed = usedShort + usedLong;
    const remaining = Math.max(0, 20 - totalUsed);
    limitShort = remaining;
    limitLong = remaining;
  } else {
    limitShort = Math.max(0, 6 - usedShort);
    limitLong = Math.max(0, 4 - usedLong);
  }

  return {
    usedShort,
    usedLong,
    limitShort,
    limitLong,
    plan
  };
}

function getCurrentPeriodString() {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${weekNo.toString().padStart(2, '0')}`;
}

async function handleGetAiQuota(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;
  const period = getCurrentPeriodString();
  const credits = await getUserAiCredits(user.id, period);
  const quota = calculateQuota(user.plan, credits);
  return sendJson(response, 200, quota);
}

async function handleGenerateAiStart(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;
  const body = await readBody(request);
  const type = body.type === "long" ? "long" : "short";

  const period = getCurrentPeriodString();
  const credits = await getUserAiCredits(user.id, period);
  const quota = calculateQuota(user.plan, credits);

  if (type === "short" && quota.limitShort !== -1 && quota.limitShort <= 0) {
    return sendError(response, 402, "You have exceeded your short novel creations for this week. Upgrade to get more quota.");
  }
  if (type === "long" && quota.limitLong !== -1 && quota.limitLong <= 0) {
    return sendError(response, 402, "You have exceeded your long novel creations for this week. Upgrade to get more quota.");
  }

  await incrementUserAiCredits(user.id, period, type);
  return sendJson(response, 200, { ok: true, message: "Quota verified and deducted successfully." });
}

async function handleGenerateAiChunk(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;
  const body = await readBody(request);
  const chunkText = body.chunkText || "";
  const sourceName = body.sourceName || "Unknown Source";

  const systemPrompt = "You are an expert character and lore profiling agent for a crossover fanfiction generator.";
  const prompt = `Analyze this raw segment of text from the source "${sourceName}".
Extract the key character profiles, magic systems, abilities, speech patterns, setting details, and plot progression.
Summarize it in a clear, concise format (maximum 300 words). Focus only on details that are important for writing a crossover novel.
Text segment:
"""
${chunkText}
"""`;

  try {
    const summary = await callGeminiApi(prompt, systemPrompt);
    return sendJson(response, 200, { summary });
  } catch (error) {
    return sendError(response, 500, `Gemini error: ${error.message}`);
  }
}

async function handleGenerateAiComplete(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;
  const body = await readBody(request);
  const { type, sourceNovels, userDescription, profiles, outline } = body;

  const systemPrompt = "You are a highly creative and descriptive novelist who specializes in writing engaging crossover fanfiction.";
  
  let prompt = "";
  if (type === "short") {
    const sourcesSummary = sourceNovels.map((n, i) => `Novel ${i+1}: "${n.title}" (${n.sourceName}). Synopsis: ${n.synopsis || "No description available"}`).join("\n\n");
    prompt = `Write a complete, highly detailed short crossover novel chapter blending the following sources:
${sourcesSummary}

Creative Guidelines:
1. Mash up these worlds, magic systems, and characters in a cohesive, logical way.
2. Include main characters and key side characters. Show dynamic interactions, expressive dialogue, and witty banter. Show, don't tell.
3. Make it a fun, complete self-contained narrative.
4. User instructions/plot twists: ${userDescription || "None provided"}

You must return your response as a valid JSON object matching this schema:
{
  "title": "A creative title for the novel",
  "coverPrompt": "A highly descriptive, detailed prompt for generating a book cover image matching this novel's story and characters",
  "content": "The full text of the generated novel (approximately 1000 to 1500 words)"
}
Return ONLY the raw JSON object. Do not include markdown code block formatting (e.g. \`\`\`json) or any extra text before or after the JSON.`;
  } else {
    const accumulatedProfiles = Array.isArray(profiles) ? profiles.join("\n\n") : String(profiles || "");
    prompt = `You are ready to write the final crossover novel. We have pre-analyzed the source materials and extracted these profiles and settings:
${accumulatedProfiles}

User instructions/plot twists: ${userDescription || "None provided"}

Write the final, complete crossover novel (approximately 2500 to 3500 words).
Ensure all characters retain their personality, speech patterns, and abilities. Make sure the side characters are active participants, not passive observers.

You must return your response as a valid JSON object matching this schema:
{
  "title": "A creative title for the novel",
  "coverPrompt": "A highly descriptive, detailed prompt for generating a book cover image matching this novel's story and characters",
  "content": "The full text of the generated novel"
}
Return ONLY the raw JSON object. Do not include markdown code block formatting (e.g. \`\`\`json) or any extra text before or after the JSON.`;
  }

  try {
    const geminiResponseText = await callGeminiApi(prompt, systemPrompt);
    let cleanJson = geminiResponseText.trim();
    if (cleanJson.startsWith("```")) {
      cleanJson = cleanJson.replace(/^```json\s*/i, "").replace(/```$/, "").trim();
    }
    const result = JSON.parse(cleanJson);
    return sendJson(response, 200, {
      title: result.title || "Untitled Mashup",
      coverPrompt: result.coverPrompt || "crossover fantasy book cover",
      content: result.content || "",
      coverUrl: `https://image.pollinations.ai/prompt/${encodeURIComponent(result.coverPrompt || "crossover fantasy book cover")}`
    });
  } catch (error) {
    console.error("Gemini complete error:", error);
    return sendError(response, 500, `Gemini finalization failed: ${error.message}`);
  }
}

async function handleGetAiNovels(request, response, requestUrl) {
  const page = parseInt(requestUrl.searchParams.get("page") || "1", 10);
  try {
    const novels = await getAiNovels(page);
    return sendJson(response, 200, { novels });
  } catch (error) {
    return sendError(response, 500, error.message);
  }
}

async function handleGetAiNovelById(request, response, pathname) {
  const id = pathname.substring("/api/ai-novels/".length);
  try {
    const novel = await getAiNovelById(id);
    if (!novel) return sendError(response, 404, "AI novel not found.");
    return sendJson(response, 200, novel);
  } catch (error) {
    return sendError(response, 500, error.message);
  }
}

async function handlePublishAiNovel(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;
  const body = await readBody(request);
  const { title, coverPrompt, coverUrl, content, type, sourceNovels, genres } = body;

  if (!title || !content) {
    return sendError(response, 400, "Title and content are required.");
  }

  const wordCount = content.split(/\s+/).filter(Boolean).length;

  const novel = {
    author_id: user.id,
    author_name: user.username || "Anonymous",
    title,
    cover_prompt: coverPrompt || "",
    cover_url: coverUrl || "",
    content,
    type: type || "short",
    source_novels: sourceNovels || [],
    genres: genres || "Crossover",
    word_count: wordCount,
    published: true,
    created_at: new Date().toISOString()
  };

  try {
    const saved = await insertAiNovel(novel);
    return sendJson(response, 200, { ok: true, novel: saved });
  } catch (error) {
    return sendError(response, 500, error.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  User-Created Novels Endpoints
// ─────────────────────────────────────────────────────────────────────────────

async function handleCreateNovel(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;
  const body = await readBody(request);
  const { title, cover_url, description } = body;
  if (!title || title.trim().length < 2) {
    return sendError(response, 400, "Title must be at least 2 characters.");
  }
  const novel = {
    id: crypto.randomUUID(),
    author_id: user.id,
    author_name: user.username || "Anonymous",
    title: title.trim(),
    cover_url: cover_url || "",
    description: description || "",
    status: "draft",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  if (supabaseEnabled()) {
    try {
      const rows = await supabaseRequest("user_created_novels", {
        method: "POST",
        prefer: "return=representation",
        body: {
          id: novel.id,
          author_id: novel.author_id,
          author_name: novel.author_name,
          title: novel.title,
          cover_url: novel.cover_url,
          description: novel.description,
          status: novel.status,
          created_at: novel.created_at,
          updated_at: novel.updated_at
        }
      });
      return sendJson(response, 200, { ok: true, novel: rows?.[0] || novel });
    } catch (error) {
      return sendError(response, 500, `Supabase error: ${error.message}`);
    }
  } else {
    const data = readData();
    if (!data.userNovels) data.userNovels = [];
    data.userNovels.push(novel);
    writeData(data);
    return sendJson(response, 200, { ok: true, novel });
  }
}

async function handleGetNovels(request, response, requestUrl) {
  const page = Math.max(1, parseInt(requestUrl.searchParams.get("page") || "1", 10));
  const limit = 20;
  const offset = (page - 1) * limit;

  if (supabaseEnabled()) {
    try {
      const rows = await supabaseRequest(`user_created_novels?select=*,user_novel_chapters(*)&status=eq.published&order=updated_at.desc&limit=${limit}&offset=${offset}`);
      return sendJson(response, 200, { novels: Array.isArray(rows) ? rows : [] });
    } catch (error) {
      return sendError(response, 500, `Supabase error: ${error.message}`);
    }
  } else {
    const data = readData();
    if (!data.userNovels) data.userNovels = [];
    const novels = data.userNovels
      .filter(n => n.status === "published")
      .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))
      .slice(offset, offset + limit);
    // Attach chapters
    const enriched = novels.map(n => ({
      ...n,
      chapters: (data.userNovelChapters || []).filter(c => c.novel_id === n.id)
    }));
    return sendJson(response, 200, { novels: enriched });
  }
}

async function handleGetMyNovels(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;

  if (supabaseEnabled()) {
    try {
      const rows = await supabaseRequest(`user_created_novels?author_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc&select=*`);
      return sendJson(response, 200, { novels: Array.isArray(rows) ? rows : [] });
    } catch (error) {
      return sendError(response, 500, `Supabase error: ${error.message}`);
    }
  } else {
    const data = readData();
    if (!data.userNovels) data.userNovels = [];
    const novels = data.userNovels
      .filter(n => n.author_id === user.id)
      .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
    return sendJson(response, 200, { novels });
  }
}

async function handleGetNovelById(request, response, pathname) {
  const id = pathname.replace("/api/novels/", "").split("/")[0];
  if (!id) return sendError(response, 400, "Novel ID required.");

  if (supabaseEnabled()) {
    try {
      const rows = await supabaseRequest(`user_created_novels?id=eq.${encodeURIComponent(id)}&select=*`);
      const novel = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      if (!novel) return sendError(response, 404, "Novel not found.");
      const chapterRows = await supabaseRequest(`user_novel_chapters?novel_id=eq.${encodeURIComponent(id)}&order=chapter_number.asc&select=*`);
      novel.chapters = Array.isArray(chapterRows) ? chapterRows : [];
      return sendJson(response, 200, novel);
    } catch (error) {
      return sendError(response, 500, `Supabase error: ${error.message}`);
    }
  } else {
    const data = readData();
    if (!data.userNovels) data.userNovels = [];
    const novel = data.userNovels.find(n => n.id === id);
    if (!novel) return sendError(response, 404, "Novel not found.");
    novel.chapters = (data.userNovelChapters || []).filter(c => c.novel_id === id);
    return sendJson(response, 200, novel);
  }
}

async function handlePublishNovel(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;
  const body = await readBody(request);
  const novelId = body.novel_id || body.id;
  if (!novelId) return sendError(response, 400, "Novel ID required.");

  if (supabaseEnabled()) {
    try {
      await supabaseRequest(`user_created_novels?id=eq.${encodeURIComponent(novelId)}&author_id=eq.${encodeURIComponent(user.id)}`, {
        method: "PATCH",
        body: { status: "published", updated_at: new Date().toISOString() }
      });
      return sendJson(response, 200, { ok: true });
    } catch (error) {
      return sendError(response, 500, `Supabase error: ${error.message}`);
    }
  } else {
    const data = readData();
    if (!data.userNovels) data.userNovels = [];
    const idx = data.userNovels.findIndex(n => n.id === novelId && n.author_id === user.id);
    if (idx === -1) return sendError(response, 404, "Novel not found.");
    data.userNovels[idx].status = "published";
    data.userNovels[idx].updated_at = new Date().toISOString();
    writeData(data);
    return sendJson(response, 200, { ok: true });
  }
}

async function handleAddChapter(request, response) {
  const user = await requireApiUser(request, response);
  if (!user) return;
  const body = await readBody(request);
  const { novel_id, chapter_number, title, content } = body;
  if (!novel_id || !chapter_number || !content) {
    return sendError(response, 400, "novel_id, chapter_number, and content are required.");
  }

  const chapter = {
    id: crypto.randomUUID(),
    novel_id,
    chapter_number: parseInt(chapter_number, 10),
    title: title || `Chapter ${chapter_number}`,
    content: content || "",
    created_at: new Date().toISOString()
  };

  if (supabaseEnabled()) {
    try {
      const rows = await supabaseRequest("user_novel_chapters", {
        method: "POST",
        prefer: "return=representation",
        body: chapter
      });
      return sendJson(response, 200, { ok: true, chapter: rows?.[0] || chapter });
    } catch (error) {
      return sendError(response, 500, `Supabase error: ${error.message}`);
    }
  } else {
    const data = readData();
    if (!data.userNovelChapters) data.userNovelChapters = [];
    data.userNovelChapters.push(chapter);
    writeData(data);
    return sendJson(response, 200, { ok: true, chapter });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Football — StreamEast Asia Scraper (no API key required)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * StreamEast Asia domain list — tried in order until one responds.
 * streamseast.asia is the canonical domain; others are subdomains/mirrors.
 */
const STREAMSEAST_DOMAINS = [
  "https://streamseast.dad",
  "https://www.streamseast.dad",
  "https://streamseast.ws",
  "https://www.streamseast.ws",
  "https://streamseast.me",
  "https://streamseast.tv",
  "https://streamseast.io",
  "https://streamseast.net",
  "https://streamseast.app"
];

const STREAMSEAST_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Referer": "https://streamseast.dad/"
};

/** In-memory cache for scraped fixtures — 60 second TTL */
let streameastCache = { fixtures: null, fetchedAt: 0, ttl: 60000 };

/**
 * Try to fetch a URL from the StreamEast domain list.
 * Returns { html, domain } for the first domain that responds, or null.
 */
async function fetchStreamEast(path, timeoutMs = 12000) {
  for (const domain of STREAMSEAST_DOMAINS) {
    try {
      const headers = { ...STREAMSEAST_HEADERS, "Referer": `${domain}/` };
      const res = await fetchWithAbort(`${domain}${path}`, { headers }, timeoutMs);
      if (!res || !res.ok) continue;
      const html = await res.text();
      if (html && html.length > 500) {
        let finalDomain = domain;
        try { if (res.url) finalDomain = new URL(res.url).origin; } catch (_) {}
        return { html, domain: finalDomain };
      }
    } catch (_) { continue; }
  }
  return null;
}

/**
 * Scrape live & scheduled football fixtures from StreamEast.
 * Parses the HTML of streamseast.ws to extract match info with exact match IDs.
 * Falls back to ESPN's free scoreboard if scraping fails.
 */
async function scrapeStreamEastFixtures() {
  const now = Date.now();
  if (streameastCache.fixtures && (now - streameastCache.fetchedAt) < streameastCache.ttl) {
    return streameastCache.fixtures;
  }

  let fixtures = [];

  // ── Primary: StreamEast scrape (tries /soccer first, then /) ───────────────
  try {
    const result = await fetchStreamEast("/soccer") || await fetchStreamEast("/");
    if (result) {
      const { html, domain } = result;
      fixtures = parseStreamEastHtml(html, domain);
    }
  } catch (err) {
    console.error("[Football] StreamEast scrape failed:", err.message);
  }

  // ── Fallback: ESPN free scoreboard (which also gives real ESPN event IDs) ──
  if (fixtures.length === 0) {
    try {
      const espnRes = await fetchWithAbort(
        "https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard",
        { headers: { "Accept": "application/json" } },
        10000
      );
      if (espnRes && espnRes.ok) {
        const json = await espnRes.json();
        fixtures = parseEspnJson(json);
      }
    } catch (err) {
      console.error("[Football] ESPN fallback failed:", err.message);
    }
  }

  streameastCache = { fixtures, fetchedAt: Date.now(), ttl: 60000 };
  return fixtures;
}

/**
 * Parse StreamEast HTML to extract football match listings.
 * Parses <a href="/soccer/{id}/{slug}" class="matches"> cards.
 */
function parseStreamEastHtml(html, domain) {
  const fixtures = [];

  // ── Format A (current streamseast.dad): <a ... class="gm..." href="/match/2646266-girona-vs-deportivo-alaves" ...>...</a>
  const gmRegex = /<a\b[^>]*class="[^"]*\bgm\b[^"]*"[^>]*href="\/match\/(\d+)-([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = gmRegex.exec(html)) !== null && fixtures.length < 80) {
    const fullTag = match[0];
    const fixtureId = parseInt(match[1], 10);
    const slug = match[2];
    const cardContent = match[3];

    const isLive = /\bis-live\b/i.test(fullTag) || /class="st live"/i.test(cardContent);
    const tsMatch = fullTag.match(/data-ts="(\d+)"/i);
    const tsMs = tsMatch ? parseInt(tsMatch[1], 10) * 1000 : Date.now();
    const matchDate = new Date(tsMs).toISOString();
    const matchTime = matchDate.substring(11, 16) + " UTC";

    const leagueMatch = cardContent.match(/<span class="lb">([^<]+)<\/span>/i);
    const leagueName = leagueMatch ? leagueMatch[1].trim() : "Football";

    const homeMatch = cardContent.match(/<span class="tm h">[\s\S]*?<b>([^<]+)<\/b>/i);
    const awayMatch = cardContent.match(/<span class="tm a">[\s\S]*?<b>([^<]+)<\/b>/i);
    const logos = [...cardContent.matchAll(/<img[^>]*src="([^"]+)"/gi)].map(m => m[1].trim());

    const homeTeam = (homeMatch ? homeMatch[1].trim() : "") || (slug.split("-vs-")[0] ? slug.split("-vs-")[0].replace(/-/g, " ") : "Home");
    const awayTeam = (awayMatch ? awayMatch[1].trim() : "") || (slug.split("-vs-")[1] ? slug.split("-vs-")[1].replace(/-/g, " ") : "Away");

    fixtures.push({
      fixtureId: fixtureId || (fixtures.length + 1),
      homeTeam,
      awayTeam,
      homeLogo: logos[0] || "",
      awayLogo: logos[1] || "",
      homeGoals: null,
      awayGoals: null,
      status: isLive ? "LIVE" : "NS",
      elapsed: null,
      leagueName,
      leagueLogo: "",
      leagueSeason: new Date().getFullYear(),
      matchDate,
      matchTime,
      streamHint: `${domain}/match/${fixtureId}-${slug}`
    });
  }

  if (fixtures.length > 0) return fixtures;

  // ── Format B (legacy): <a href="/soccer/(\d+)/([^"]+)" class="matches" ...>...</a>
  const cardRegex = /<a\s+href="\/soccer\/(\d+)\/([^"]+)"\s+class="matches"[^>]*aria-label="([^"]*)"?>(.*?)<\/a>/gis;
  while ((match = cardRegex.exec(html)) !== null && fixtures.length < 60) {
    const fixtureId = parseInt(match[1], 10);
    const slug = match[2];
    const ariaLabel = match[3] || "";
    const cardContent = match[4];

    const teamNames = [...cardContent.matchAll(/class="team-name">([^<]+)<\/span>/gi)]
      .map(m => m[1].trim()).filter(Boolean);
    const teamLogos = [...cardContent.matchAll(/class="team-logo[^"]*"\s+src="([^"]+)"/gi)]
      .map(m => m[1].trim());

    const dateMatch = cardContent.match(/moment\(['"]([^'"]+)['"]\)/i);
    const matchDate = dateMatch ? dateMatch[1] : new Date().toISOString();
    const matchTime = matchDate.includes("T") ? matchDate.substring(11, 16) + " UTC" : "";

    let leagueName = "Football";
    if (ariaLabel.includes(" - ")) {
      leagueName = ariaLabel.split(" - ").pop().trim();
    }

    const homeTeam = teamNames[0] || (slug.split("-vs-")[0] ? slug.split("-vs-")[0].replace(/-/g, " ") : "Home");
    const awayTeam = teamNames[1] || (slug.split("-vs-")[1] ? slug.split("-vs-")[1].replace(/-/g, " ") : "Away");

    fixtures.push({
      fixtureId: fixtureId || (fixtures.length + 1),
      homeTeam,
      awayTeam,
      homeLogo: teamLogos[0] || "",
      awayLogo: teamLogos[1] || "",
      homeGoals: null,
      awayGoals: null,
      status: "NS",
      elapsed: null,
      leagueName,
      leagueLogo: "",
      leagueSeason: new Date().getFullYear(),
      matchDate,
      matchTime,
      streamHint: `${domain}/soccer/${fixtureId}/${slug}`
    });
  }

  return fixtures;
}

/** Parse ESPN free JSON scoreboard into our fixture format with StreamEast URLs */
function parseEspnJson(json) {
  const events = json?.events || [];
  return events.slice(0, 50).map((evt, idx) => {
    const comps = evt?.competitions?.[0];
    const competitors = comps?.competitors || [];
    let homeTeam = "", awayTeam = "", homeGoals = null, awayGoals = null;
    let homeLogo = "", awayLogo = "";

    for (const c of competitors) {
      const name = c?.team?.displayName || "";
      const logo = c?.team?.logo || "";
      const score = c?.score != null ? parseInt(c.score, 10) : null;
      if (c.homeAway === "home") {
        homeTeam = name; homeGoals = score; homeLogo = logo;
      } else {
        awayTeam = name; awayGoals = score; awayLogo = logo;
      }
    }
    const state = comps?.status?.type?.state || "pre";
    const shortDetail = comps?.status?.type?.shortDetail || "";
    let status = "NS";
    if (state === "in") status = /HT|Half/i.test(shortDetail) ? "HT" : "LIVE";
    else if (state === "post") status = "FT";
    const league = evt?.league?.name || evt?.season?.slug || "Football";
    const dateIso = evt?.date || new Date().toISOString();
    const kickoff = dateIso.substring(11, 16) + " UTC";

    const espnId = evt?.id || String(idx + 1);
    const homeSlug = footballTeamSlug(homeTeam);
    const awaySlug = footballTeamSlug(awayTeam);
    const seStreamUrl = (homeSlug && awaySlug)
      ? `https://streamseast.dad/match/${espnId}-${homeSlug}-vs-${awaySlug}`
      : `https://streamseast.dad/soccer`;

    return {
      fixtureId: parseInt(espnId, 10) || (idx + 1),
      homeTeam: homeTeam || "Home",
      awayTeam: awayTeam || "Away",
      homeLogo,
      awayLogo,
      homeGoals: isNaN(homeGoals) ? null : homeGoals,
      awayGoals: isNaN(awayGoals) ? null : awayGoals,
      status,
      elapsed: null,
      leagueName: league,
      leagueLogo: "",
      leagueSeason: new Date().getFullYear(),
      matchDate: dateIso,
      matchTime: kickoff,
      streamHint: seStreamUrl
    };
  });
}

async function handleFootballFixtures(request, response, requestUrl) {
  try {
    const upcoming = requestUrl.searchParams.get("upcoming") === "true";
    const live = requestUrl.searchParams.get("live") === "all";
    let fixtures = await scrapeStreamEastFixtures();

    // Filter according to requested tab
    if (live) {
      fixtures = fixtures.filter(f => f.status === "LIVE" || f.status === "HT");
    } else if (upcoming) {
      fixtures = fixtures.filter(f => f.status === "NS" || f.status === "TBD");
    }

    // Sort: live first, then NS, then FT
    const liveOrder = s => s === "LIVE" ? 0 : s === "HT" ? 1 : s === "NS" ? 2 : 3;
    fixtures.sort((a, b) => liveOrder(a.status) - liveOrder(b.status));

    return sendApiData(response, 200, fixtures.slice(0, 50));
  } catch (error) {
    console.error("[Football] Fixtures error:", error.message || error);
    return sendApiData(response, 200, []);
  }
}

async function handleFootballLeagues(request, response) {
  // Static league list — no key required
  return sendApiData(response, 200, [
    { id: 1, name: "English Premier League", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/23.png", season: new Date().getFullYear(), country: "England" },
    { id: 2, name: "Spanish LALIGA", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/15.png", season: new Date().getFullYear(), country: "Spain" },
    { id: 3, name: "Italian Serie A", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/12.png", season: new Date().getFullYear(), country: "Italy" },
    { id: 4, name: "German Bundesliga", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/10.png", season: new Date().getFullYear(), country: "Germany" },
    { id: 5, name: "French Ligue 1", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/9.png", season: new Date().getFullYear(), country: "France" },
    { id: 6, name: "UEFA Champions League", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/2.png", season: new Date().getFullYear(), country: "Europe" },
    { id: 7, name: "UEFA Europa League", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/18.png", season: new Date().getFullYear(), country: "Europe" },
    { id: 8, name: "MLS", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/19.png", season: new Date().getFullYear(), country: "USA" },
    { id: 9, name: "Saudi Pro League", logo: "", season: new Date().getFullYear(), country: "Saudi Arabia" },
    { id: 10, name: "African Cup of Nations", logo: "", season: new Date().getFullYear(), country: "Africa" }
  ]);
}

function footballTeamSlug(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/['']/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function footballLeagueSlug(leagueName) {
  const map = {
    "Premier League": "premier-league",
    "La Liga": "la-liga",
    "Serie A": "serie-a",
    "Bundesliga": "bundesliga",
    "Ligue 1": "ligue-1",
    "UEFA Champions League": "champions-league",
    "UEFA Europa League": "europa-league",
    "UEFA Conference League": "conference-league",
    "World Cup": "world-cup",
    "African Cup of Nations": "africa-cup-of-nations",
    "CAF Champions League": "caf-champions-league",
    "FA Cup": "fa-cup",
    "EFL Cup": "efl-cup",
    "MLS": "mls",
    "Saudi Pro League": "saudi-pro-league",
    "Eredivisie": "eredivisie",
    "Primeira Liga": "primeira-liga",
    "Scottish Premiership": "scottish-premiership",
    "Süper Lig": "super-lig",
    "Liga MX": "liga-mx",
    "J1 League": "j1-league",
    "K League 1": "k-league-1"
  };
  return map[leagueName] || footballTeamSlug(leagueName);
}

async function handleFootballStream(request, response, requestUrl) {
  try {
    // Accept team names directly (from cached fixture) or look up by fixtureId in cache
    let homeTeam = String(requestUrl.searchParams.get("home") || "").trim();
    let awayTeam = String(requestUrl.searchParams.get("away") || "").trim();
    let leagueName = String(requestUrl.searchParams.get("league") || "").trim();

    // Optional hint: a StreamEast match-page URL previously scraped during fixture listing
    const hintParam = String(requestUrl.searchParams.get("hint") || "").trim();
    let streamHint = (hintParam.startsWith("http") && hintParam.includes("streamseast")) ? hintParam : "";

    // If team names not passed, look them up in our cached fixtures by id
    if (!homeTeam || !awayTeam) {
      const fixtureId = parseInt(requestUrl.searchParams.get("fixture"), 10);
      const cached = await scrapeStreamEastFixtures();
      const match = cached.find(f => f.fixtureId === fixtureId);
      if (match) {
        homeTeam = match.homeTeam;
        awayTeam = match.awayTeam;
        leagueName = match.leagueName;
        if (!streamHint) streamHint = match.streamHint || "";
      }
    }
    if (!homeTeam || !awayTeam) {
      return sendApiData(response, 200, "");
    }

    const embedUrls = [];
    const homeSlug = footballTeamSlug(homeTeam);
    const awaySlug = footballTeamSlug(awayTeam);
    const lSlug = footballLeagueSlug(leagueName);
    const encodedSearch = encodeURIComponent(`${homeTeam} vs ${awayTeam}`);
    const matchId = requestUrl.searchParams.get("fixture") || "";

    // 1. Scraped StreamEast hint (most accurate — scraped during fixture listing)
    if (streamHint) embedUrls.push(streamHint);

    // 2. StreamEast exact ID-based or slug-based match pages
    for (const domain of STREAMSEAST_DOMAINS.slice(0, 3)) {
      if (matchId && homeSlug && awaySlug) {
        embedUrls.push(`${domain}/match/${matchId}-${homeSlug}-vs-${awaySlug}`);
        embedUrls.push(`${domain}/soccer/${matchId}/${homeSlug}-vs-${awaySlug}`);
      }
      if (homeSlug && awaySlug) {
        embedUrls.push(`${domain}/match/${homeSlug}-vs-${awaySlug}`);
        embedUrls.push(`${domain}/soccer/${homeSlug}-vs-${awaySlug}`);
        embedUrls.push(`${domain}/stream/football-${homeSlug}-vs-${awaySlug}`);
        embedUrls.push(`${domain}/football/${homeSlug}-vs-${awaySlug}-live`);
      }
      embedUrls.push(`${domain}/soccer`);
      embedUrls.push(`${domain}/football`);
    }

    // 3. Streamed.su — team name based slug
    if (homeSlug && awaySlug) {
      embedUrls.push(`https://streamed.su/embed/football/${homeSlug}-vs-${awaySlug}-live`);
      embedUrls.push(`https://streamed.su/embed/football/${homeSlug}-vs-${awaySlug}`);
    }
    if (lSlug) embedUrls.push(`https://streamed.su/embed/football/${lSlug}-live`);

    // 4. Sportsurge — search-based
    embedUrls.push(`https://v2.sportsurge.net/search?q=${encodedSearch}`);

    // 5. ScoreBat — highlights / live score embed
    embedUrls.push(`https://www.scorebat.com/embed/livescore/?search=${encodedSearch}`);

    // 6. Crackstreams + Sportshub fallback
    if (homeSlug && awaySlug) {
      embedUrls.push(`https://crackstreams.biz/stream/embed-football/${homeSlug}-vs-${awaySlug}-live`);
      embedUrls.push(`https://sportshub.stream/embed/football/${homeSlug}-vs-${awaySlug}`);
    }

    return sendApiData(response, 200, [...new Set(embedUrls)].join("|"));
  } catch (error) {
    console.error("[Football] Stream error:", error.message || error);
    return sendApiData(response, 200, "");
  }
}

async function handleFootballSearch(request, response, requestUrl) {
  try {
    const query = String(requestUrl.searchParams.get("q") || "").trim().toLowerCase();
    if (!query) return sendApiData(response, 200, []);
    const all = await scrapeStreamEastFixtures();
    const results = all.filter(f =>
      f.homeTeam.toLowerCase().includes(query) ||
      f.awayTeam.toLowerCase().includes(query) ||
      f.leagueName.toLowerCase().includes(query)
    ).slice(0, 30);
    return sendApiData(response, 200, results);
  } catch (error) {
    console.error("[Football] Search error:", error.message || error);
    return sendApiData(response, 200, []);
  }
}

/**
 * Server 2: Cricfy-style direct .m3u8 stream resolver for football.
 * Accepts a match query via POST and tries to scrape streaming aggregators
 * for an actual HLS stream URL (not an embed page).
 *
 * POST /api/football/direct-stream
 * Body: { homeTeam, awayTeam, leagueName }
 * Returns: { ok, data: { url: "..." } } or { ok: false, error: "..." }
 */
async function handleFootballDirectStream(request, response) {
  if (request.method !== "POST") {
    return sendApiError(response, 405, "Direct stream requires POST.");
  }
  try {
    const body = await readBody(request);
    const homeTeam = String(body.homeTeam || "").trim();
    const awayTeam = String(body.awayTeam || "").trim();
    const leagueName = String(body.leagueName || "").trim();
    const fixtureId = body.fixtureId || "";

    if (!homeTeam || !awayTeam) {
      return sendApiError(response, 400, "homeTeam and awayTeam are required.");
    }

    // ── Try multiple streaming aggregators for a direct .m3u8 URL ──

    const foundUrl = await findDirectStreamUrl(homeTeam, awayTeam, leagueName, fixtureId);

    if (foundUrl) {
      return sendApiData(response, 200, {
        url: foundUrl,
        direct: true,
        message: "Direct stream resolved via server-side scraping."
      });
    }

    // Fallback: return the team names so the client can try its own WebView scraping
    return sendApiData(response, 200, {
      url: null,
      direct: false,
      message: "No direct stream found via server scrape. Client-side WebView scraping may still work."
    });
  } catch (error) {
    console.error("[FootballDirect] Error:", error.message || error);
    return sendApiData(response, 200, {
      url: null,
      direct: false,
      message: "Server scrape failed. Falling back to client-side embed."
    });
  }
}

/**
 * Try multiple streaming aggregators to find a direct .m3u8 stream URL
 * for the given match.
 *
 * Strategy:
 * 1. Construct plausible URLs for each aggregator based on team names
 * 2. Fetch each page as plain HTML (no JavaScript — just the initial DOM)
 * 3. Search the HTML for .m3u8 URLs using regex patterns
 * 4. Return the first valid .m3u8 found
 *
 * This works because some streaming sites embed the HLS URL directly
 * in a <source> or <video> tag, or in a script variable.
 */
async function findDirectStreamUrl(homeTeam, awayTeam, leagueName) {
  const homeSlug = footballTeamSlug(homeTeam);
  const awaySlug = footballTeamSlug(awayTeam);
  const searchQuery = `${homeTeam} vs ${awayTeam}`;
  const encodedSearch = encodeURIComponent(searchQuery);

  // Order of attempts: most likely to yield direct .m3u8 first
  const attempts = [
    // 0. StreamEast Asia mirrors — primary live stream source
    ...STREAMSEAST_DOMAINS.slice(0, 4).flatMap(d => [
      ...(homeSlug && awaySlug ? [
        { url: `${d}/stream/football-${homeSlug}-vs-${awaySlug}`, label: `streamseast: ${homeSlug}-vs-${awaySlug}` },
        { url: `${d}/football/${homeSlug}-vs-${awaySlug}-live`, label: `streamseast: ${homeSlug}-vs-${awaySlug}-live` }
      ] : []),
      { url: `${d}/football`, label: `streamseast: football index` }
    ]),
    // 1. streamed.su — often has .m3u8 in initial HTML
    { url: `https://streamed.su/embed/football/${homeSlug}-vs-${awaySlug}-live`, label: "streamed.su" },
    { url: `https://streamed.su/embed/football/${homeSlug}-vs-${awaySlug}`, label: "streamed.su (alt)" },
    // 2. sportshub.stream
    { url: `https://sportshub.stream/embed/football/${homeSlug}-vs-${awaySlug}`, label: "sportshub.stream" },
    // 3. crackstreams
    { url: `https://crackstreams.biz/stream/embed-football/${homeSlug}-vs-${awaySlug}-live`, label: "crackstreams" },
    // 4. scorebat-style direct
    { url: `https://www.scorebat.com/embed/livescore/?search=${encodedSearch}`, label: "scorebat search" },
    // 5. Generic football streaming aggregator
    { url: `https://v2.sportsurge.net/search?q=${encodedSearch}`, label: "sportsurge" },
    // 6. embed.su generic
    { url: `https://embed.su/embed/sports?q=${encodedSearch}`, label: "embed.su" }
  ];

  for (const attempt of attempts) {
    try {
      const response = await fetchWithAbort(attempt.url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.5"
        }
      }, 10000);
      const html = await response.text();
      if (!html || html.length < 200) continue;

      // Search for .m3u8 URLs in the HTML
      const m3u8Urls = extractM3u8Urls(html);
      if (m3u8Urls.length > 0) {
        // Pick the first valid m3u8
        const valid = m3u8Urls.find(url =>
          url.startsWith("http") &&
          (url.includes(".m3u8") || url.includes("m3u8"))
        );
        if (valid) {
          console.log(`[FootballDirect] Found .m3u8 at ${attempt.label}: ${valid.slice(0, 80)}...`);
          return valid;
        }
      }

      // Also look for playlist/manifest URLs (some providers use these)
      const manifestUrl = extractManifestUrl(html);
      if (manifestUrl && manifestUrl.startsWith("http")) {
        console.log(`[FootballDirect] Found manifest at ${attempt.label}: ${manifestUrl.slice(0, 80)}...`);
        return manifestUrl;
      }
    } catch (err) {
      // Individual attempt failure is non-fatal — try the next one
      continue;
    }
  }

  return null;
}

/**
 * Extract all .m3u8 URLs from an HTML page using regex.
 * Catches URLs in <source> tags, data-setup attributes, script variables, etc.
 */
function extractM3u8Urls(html) {
  const urls = [];
  // Pattern 1: src="..." or data-src="..." containing .m3u8
  const srcPattern = /(?:src|data-src|href)=["']([^"']*\.m3u8[^"']*)["']/gi;
  let match;
  while ((match = srcPattern.exec(html)) !== null) {
    urls.push(match[1]);
  }

  // Pattern 2: Inline JavaScript variables containing .m3u8
  const varPattern = /["']([^"']*\.m3u8[^"']*?)["']/gi;
  while ((match = varPattern.exec(html)) !== null) {
    const url = match[1];
    if (url.startsWith("http") || url.startsWith("//")) {
      if (url.startsWith("//")) urls.push(`https:${url}`);
      else urls.push(url);
    }
  }

  // Pattern 3: Plain .m3u8 URLs in the text (not in quotes)
  const textPattern = /(https?:\/\/[^\s<>"']+\.m3u8[^\s<>"']*)/gi;
  while ((match = textPattern.exec(html)) !== null) {
    urls.push(match[1]);
  }

  // Deduplicate
  return [...new Set(urls)];
}

/**
 * Extract video manifest URLs (like playlist, manifest.mpd etc) that might
 * serve as streaming endpoints. Some sites use manifest files that redirect
 * to .m3u8 or contain the stream URL.
 */
function extractManifestUrl(html) {
  const patterns = [
    /(?:src|data-src|href)=["']([^"']*\/(?:playlist|manifest|master)[^"']*)["']/gi,
    /["']([^"']*\/(?:playlist|manifest|master)\.[^"']*?)["']/gi
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match && match[1] && match[1].startsWith("http")) return match[1];
  }
  return null;
}

async function handleApi(request, response, pathname) {
  try {
    const requestUrl = new URL(request.url, `http://${request.headers.host || "localhost"}`);

    // ── Football API routes ─────────────────────────────────────────────
    if (pathname === "/api/football/fixtures") {
      return await handleFootballFixtures(request, response, requestUrl);
    }
    if (pathname === "/api/football/leagues") {
      return await handleFootballLeagues(request, response);
    }
    if (pathname === "/api/football/stream") {
      return await handleFootballStream(request, response, requestUrl);
    }
    if (pathname === "/api/football/search") {
      return await handleFootballSearch(request, response, requestUrl);
    }
    if (pathname === "/api/football/direct-stream") {
      return await handleFootballDirectStream(request, response);
    }

    // ── WWE API routes ──────────────────────────────────────────────────
    if (pathname === "/api/wwe/events") {
      return await wweHandlers.handleWweEvents(request, response, requestUrl);
    }
    if (pathname === "/api/wwe/matches") {
      return await wweHandlers.handleWweMatches(request, response, requestUrl);
    }
    if (pathname === "/api/wwe/brands") {
      return await wweHandlers.handleWweBrands(request, response);
    }
    if (pathname === "/api/wwe/search") {
      return await wweHandlers.handleWweSearch(request, response, requestUrl);
    }
    if (pathname === "/api/wwe/stream") {
      return await wweHandlers.handleWweStream(request, response, requestUrl);
    }
    if (pathname === "/api/wwe/direct-stream") {
      return await wweHandlers.handleWweDirectStream(request, response, requestUrl);
    }

    // ── YouTube API routes (Nollywood + general) ──────────────────────────
    if (pathname === "/api/youtube/search") {
      return await youtubeHandlers.handleYouTubeSearch(request, response);
    }
    if (pathname === "/api/youtube/stream") {
      return await youtubeHandlers.handleYouTubeStream(request, response);
    }
    if (pathname === "/api/youtube/nollywood-feed") {
      return await youtubeHandlers.handleYouTubeNollywoodFeed(request, response);
    }

    if (pathname === "/api/subtitles/resolve") {
      return await handleSubtitleResolve(request, response);
    }

    if (pathname.startsWith("/api/content/")) {
      return await handleContentApi(request, response, pathname, requestUrl);
    }
    // ── Anivexa Anime API (13 dedicated anime servers) ───────────────
    // Mobile/TV anime detail screens hit these routes; the worker lives
    // in-process at server/anivexa (githubanime/Anivexa-API).
    if (pathname.startsWith("/api/anivexa/")) {
      return await anivexaHandlers.handleAnivexa(request, response, pathname, requestUrl);
    }
    // AnimeHeaven / AnimePahe / AniDao bridge (Anivault trick) — dependency-free
    // scrapers + stream proxy with Referer/Origin + HLS key rewrite so popular
    // anime that the 13 Anivexa providers can't resolve still play (e.g. DBS).
    if (pathname.startsWith("/api/anivault/")) {
      return await anivaultHandlers.handleAnivault(request, response, pathname, requestUrl);
    }
    // ── Dedicated Donghua server (donghuaworld.com) ─────────────────────
    // Returns a plain PUBLIC HLS URL (Rumble CDN) that plays with zero
    // request headers, so ExoPlayer / LibVLC / AVPlayer / hls.js all work
    // without a WebView, an embed page or a redirect to the host site.
    // Dailymotion is kept as a second server and served through the
    // /api/donghua/proxy route, which supplies the CDN's required header
    // fingerprint server-side.
    if (pathname.startsWith("/api/donghua/")) {
      return await donghuaHandlers.handleDonghua(request, response, pathname, requestUrl);
    }
    // ── Asian dedicated servers (Chinese movies/series, Indian, Filipino) ───
    // Each region has its own working source: ikanbot.com serves Chinese AND
    // Indian as a DIRECT public HLS (AES-128, zero headers, verified playable in
    // ExoPlayer / LibVLC / AVPlayer / hls.js), and Filipino mainstream falls
    // back to the official YouTube channels the app already plays.
    if (pathname.startsWith("/api/asian/")) {
      return await asianHandlers.handleAsian(request, response, pathname, requestUrl);
    }
    if (request.method === "POST" && pathname === "/api/auth/register") {
      return await handleRegister(request, response);
    }
    if (request.method === "POST" && pathname === "/api/auth/login") {
      return await handleLogin(request, response);
    }
    if (request.method === "GET" && pathname === "/api/auth/me") {
      return await handleMe(request, response);
    }
    if (request.method === "POST" && pathname === "/api/auth/logout") {
      return await handleLogout(request, response);
    }
    if (request.method === "POST" && pathname === "/api/auth/recover") {
      return await handleRecoverAccount(request, response);
    }
    if (request.method === "POST" && pathname === "/api/auth/reset-password") {
      return await handleResetPassword(request, response);
    }

    // ── TV ↔ Phone pairing routes (QR login) ────────────────────────────
    if (request.method === "POST" && pathname === "/api/tv-pair/start") {
      return await getTvPairHandlers().handleTvPairStart(request, response);
    }
    if (request.method === "GET" && pathname === "/api/tv-pair/status") {
      return await getTvPairHandlers().handleTvPairStatus(request, response, requestUrl);
    }
    if (request.method === "POST" && pathname === "/api/tv-pair/approve") {
      return await getTvPairHandlers().handleTvPairApprove(request, response);
    }

    // ── OTP Auth routes (Supabase Auth proxy) ─────────────────────────────
    // Step 1: Create account + send OTP
    if (request.method === "POST" && pathname === "/api/auth/otp/signup") {
      return await getSupabaseOtpHandlers().handleOtpSignup(request, response);
    }
    // Step 2: Verify OTP and sign in
    if (request.method === "POST" && pathname === "/api/auth/otp/verify") {
      return await getSupabaseOtpHandlers().handleOtpVerify(request, response);
    }
    // Login with OTP (existing users)
    if (request.method === "POST" && pathname === "/api/auth/otp/login") {
      return await getSupabaseOtpHandlers().handleOtpLogin(request, response);
    }
    // Forgot password
    if (request.method === "POST" && pathname === "/api/auth/otp/forgot-password") {
      return await getSupabaseOtpHandlers().handleOtpForgotPassword(request, response);
    }
    // Reset password with access token
    if (request.method === "POST" && pathname === "/api/auth/otp/reset-password") {
      return await getSupabaseOtpHandlers().handleOtpResetPassword(request, response);
    }
    if (request.method === "GET" && pathname === "/api/billing/status") {
      return await handleBillingStatus(request, response);
    }
    if (request.method === "POST" && pathname === "/api/billing/checkout") {
      return await handleBillingCheckout(request, response);
    }
    if (request.method === "POST" && pathname === "/api/billing/verify") {
      return await handleBillingVerify(request, response);
    }
    if (request.method === "POST" && pathname === "/api/billing/flutterwave-webhook") {
      return await handleFlutterwaveWebhook(request, response);
    }
    if (request.method === "GET" && pathname === "/api/user/state") {
      return await handleGetUserState(request, response);
    }
    if (request.method === "PUT" && pathname === "/api/user/state") {
      return await handlePutUserState(request, response);
    }
    if (request.method === "GET" && pathname === "/api/ai/quota") {
      return await handleGetAiQuota(request, response);
    }
    if (request.method === "POST" && pathname === "/api/ai/generate/start") {
      return await handleGenerateAiStart(request, response);
    }
    if (request.method === "POST" && pathname === "/api/ai/generate/chunk") {
      return await handleGenerateAiChunk(request, response);
    }
    if (request.method === "POST" && pathname === "/api/ai/generate/complete") {
      return await handleGenerateAiComplete(request, response);
    }
    if (request.method === "GET" && pathname === "/api/ai-novels") {
      return await handleGetAiNovels(request, response, requestUrl);
    }
    if (request.method === "POST" && pathname === "/api/ai-novels/publish") {
      return await handlePublishAiNovel(request, response);
    }
    if (request.method === "GET" && pathname.startsWith("/api/ai-novels/")) {
      return await handleGetAiNovelById(request, response, pathname);
    }

    // ── User-Created Novel Routes ────────────────────────────────────────
    if (request.method === "POST" && pathname === "/api/novels/create") {
      return await handleCreateNovel(request, response);
    }
    if (request.method === "GET" && pathname === "/api/novels") {
      return await handleGetNovels(request, response, requestUrl);
    }
    if (request.method === "GET" && pathname === "/api/novels/mine") {
      return await handleGetMyNovels(request, response);
    }
    if (request.method === "GET" && pathname.startsWith("/api/novels/")) {
      return await handleGetNovelById(request, response, pathname);
    }
    if (request.method === "POST" && pathname === "/api/novels/publish") {
      return await handlePublishNovel(request, response);
    }
    if (request.method === "POST" && pathname === "/api/novels/chapter") {
      return await handleAddChapter(request, response);
    }

    // ── TV server-driven frontend config (hot-update layer) ─────────────
    // The TV app polls this endpoint on launch and every `refreshSeconds`
    // from tv-config.json. Edit site/tv-config.json, push, and every
    // running TV gets the new sidebar/rows/feature-flags without an APK.
    if (request.method === "GET" && pathname === "/api/tv/config") {
      try {
        const configPath = path.join(SITE_DIR, "tv-config.json");
        if (fs.existsSync(configPath)) {
          response.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "access-control-allow-origin": "*"
          });
          response.end(fs.readFileSync(configPath, "utf8"));
          return;
        }
        return sendError(response, 404, "tv-config.json not found.");
      } catch (error) {
        return sendError(response, 500, error.message || "Could not read TV config.");
      }
    }

    return sendError(response, 404, "API route not found.");
  } catch (error) {
    console.error("[API] Error:", error.stack || error.message || error);
    return sendError(response, 400, error.message || "Request failed.");
  }
}

function serveIjStatic(request, response, pathname) {
  // Serve the React PWA (iPhone) from the separate pwa-ij/dist folder.
  // SPA fallback: any unknown /ij/* path returns index.html for client routing.
  const IJ_DIR = path.join(process.cwd(), "pwa-ij", "dist");
  let rel = pathname === "/ij" || pathname === "/ij/" ? "/index.html" : pathname.slice("/ij".length);
  const safePath = path
    .normalize(decodeURIComponent(rel))
    .replace(/^(\.\.(\/|\\|$))+/, "");
  let filePath = path.join(IJ_DIR, safePath === "/" ? "/index.html" : safePath);
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      const subIndex = path.join(filePath, "index.html");
      if (fs.existsSync(subIndex)) filePath = subIndex;
    }
  } catch (e) {}
  const resolvedPath = (() => {
    try {
      return fs.existsSync(filePath) && fs.statSync(filePath).isFile() ? filePath : path.join(IJ_DIR, "index.html");
    } catch (e) { return path.join(IJ_DIR, "index.html"); }
  })();
  const ext = path.extname(resolvedPath).toLowerCase();
  const stat = fs.statSync(resolvedPath);
  const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css",
    ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon",
    ".woff2": "font/woff2", ".woff": "font/woff" };
  response.writeHead(200, {
    "content-type": MIME[ext] || "application/octet-stream",
    "content-length": stat.size,
    "cache-control": ext === ".html" ? "no-cache" : "public, max-age=86400, immutable",
    "service-worker-allowed": "/ij/",
  });
  if (request.method === "HEAD") { response.end(); return; }
  fs.createReadStream(resolvedPath).pipe(response);
}

function serveWatchStatic(request, response, pathname) {
  const WATCH_DIR = path.join(process.cwd(), "pwa-everyone", "dist");
  let rel = pathname === "/watch" || pathname === "/watch/" ? "/index.html" : pathname.slice("/watch".length);
  const safePath = path.normalize(decodeURIComponent(rel)).replace(/^(\.\.(\/|\\|$))+/, "");
  let filePath = path.join(WATCH_DIR, safePath === "/" ? "/index.html" : safePath);
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      const subIndex = path.join(filePath, "index.html");
      if (fs.existsSync(subIndex)) filePath = subIndex;
    }
  } catch (_) {}
  let resolvedPath;
  try { resolvedPath = fs.existsSync(filePath) && fs.statSync(filePath).isFile() ? filePath : path.join(WATCH_DIR, "index.html"); }
  catch (_) { resolvedPath = path.join(WATCH_DIR, "index.html"); }
  if (!fs.existsSync(resolvedPath)) return sendError(response, 503, "Watch app is not built yet.");
  const ext = path.extname(resolvedPath).toLowerCase();
  const stat = fs.statSync(resolvedPath);
  const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff" };
  response.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "content-length": stat.size, "cache-control": ext === ".html" ? "no-cache" : "public, max-age=86400, immutable", "service-worker-allowed": "/watch/" });
  if (request.method === "HEAD") { response.end(); return; }
  fs.createReadStream(resolvedPath).pipe(response);
}

function serveFaithStatic(request, response, pathname) {
  // Serve the Faith PWA (iPhone) from the separate public/faith folder.
  // SPA fallback: any unknown /faith/* path returns index.html for client routing.
  const FAITH_DIR = path.join(process.cwd(), "public", "faith");
  let rel = pathname === "/faith" || pathname === "/faith/" ? "/index.html" : pathname.slice("/faith".length);
  const safePath = path
    .normalize(decodeURIComponent(rel))
    .replace(/^(\.\.(\/|\\|$))+/, "");
  let filePath = path.join(FAITH_DIR, safePath === "/" ? "/index.html" : safePath);
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      const subIndex = path.join(filePath, "index.html");
      if (fs.existsSync(subIndex)) filePath = subIndex;
    }
  } catch (e) {}
  const resolvedPath = (() => {
    try {
      return fs.existsSync(filePath) && fs.statSync(filePath).isFile() ? filePath : path.join(FAITH_DIR, "index.html");
    } catch (e) { return path.join(FAITH_DIR, "index.html"); }
  })();
  const ext = path.extname(resolvedPath).toLowerCase();
  const stat = fs.statSync(resolvedPath);
  const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css",
    ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon",
    ".woff2": "font/woff2", ".woff": "font/woff" };
  response.writeHead(200, {
    "content-type": MIME[ext] || "application/octet-stream",
    "content-length": stat.size,
    "cache-control": ext === ".html" ? "no-cache" : "public, max-age=86400, immutable",
    "service-worker-allowed": "/faith/",
  });
  if (request.method === "HEAD") { response.end(); return; }
  fs.createReadStream(resolvedPath).pipe(response);
}

function serveStatic(request, response, pathname) {
  // If the APK is not present on disk (Render deploy without LFS), redirect to GitHub Release
  const downloadRedirects = {
    "/downloads/novelapp-android.apk": {
      localFile: "novelapp-android.apk",
      url: ANDROID_APK_URL
    },
    "/downloads/novelapp-tv.apk": {
      localFile: "novelapp-tv.apk",
      url: ANDROID_TV_APK_URL
    },
    "/downloads/novelapp-androidtv.apk": {
      localFile: "novelapp-androidtv.apk",
      url: ANDROID_TV_APK_URL
    },
    "/downloads/novelapp-windows.msi": {
      localFile: "novelapp-windows.msi",
      url: DESKTOP_INSTALLER_URL
    },
    "/downloads/novelapp-android.exe": {
      localFile: "novelapp-android.exe",
      url: DESKTOP_INSTALLER_URL
    }
  };
  const downloadRedirect = downloadRedirects[pathname];
  if (downloadRedirect) {
    const localPath = path.join(SITE_DIR, "downloads", downloadRedirect.localFile);
    if (!fs.existsSync(localPath)) {
      response.writeHead(302, { location: downloadRedirect.url });
      response.end();
      return;
    }
  }
  if (pathname === "/assets/kokoro/model_quantized.onnx") {
    const modelPath = path.join(process.cwd(), "kokoro-assets", "kokoro", "model_quantized.onnx");
    if (fs.existsSync(modelPath) && fs.statSync(modelPath).isFile()) {
      const stat = fs.statSync(modelPath);
      const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
      const commonHeaders = {
        "content-type": "application/octet-stream",
        "cache-control": "public, max-age=31536000, immutable",
        "accept-ranges": "bytes",
        "etag": etag
      };

      if (request.method === "HEAD") {
        response.writeHead(200, {
          ...commonHeaders,
          "content-length": stat.size
        });
        response.end();
        return;
      }

      const range = request.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match) {
          response.writeHead(416, {
            ...commonHeaders,
            "content-range": `bytes */${stat.size}`
          });
          response.end();
          return;
        }

        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Number(match[2]) : stat.size - 1;
        if (start >= stat.size || end >= stat.size || start > end) {
          response.writeHead(416, {
            ...commonHeaders,
            "content-range": `bytes */${stat.size}`
          });
          response.end();
          return;
        }

        response.writeHead(206, {
          ...commonHeaders,
          "content-length": end - start + 1,
          "content-range": `bytes ${start}-${end}/${stat.size}`
        });
        fs.createReadStream(modelPath, { start, end }).pipe(response);
        return;
      }

      response.writeHead(200, {
        ...commonHeaders,
        "content-length": stat.size
      });
      fs.createReadStream(modelPath).pipe(response);
      return;
    }
  }

  const safePath = path
    .normalize(decodeURIComponent(pathname))
    .replace(/^(\.\.(\/|\\|$))+/, "");
  let requestedPath = safePath === "/" ? "/index.html" : safePath;
  if (requestedPath === "/tv" || requestedPath === "/tv/") {
    requestedPath = "/tv/index.html";
  }
  let filePath = path.join(SITE_DIR, requestedPath);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    const subIndex = path.join(filePath, "index.html");
    if (fs.existsSync(subIndex)) filePath = subIndex;
  }
  const resolvedPath = fs.existsSync(filePath) && fs.statSync(filePath).isFile()
    ? filePath
    : path.join(SITE_DIR, "index.html");
  const ext = path.extname(resolvedPath).toLowerCase();
  const stat = fs.statSync(resolvedPath);

  response.writeHead(200, {
    "content-type": MIME_TYPES[ext] || "application/octet-stream",
    "content-length": stat.size
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  fs.createReadStream(resolvedPath).pipe(response);
}

const server = http.createServer((request, response) => {
  if (request.method === "OPTIONS") {
    const cors = getCorsHeaders(request);
    response.writeHead(204, cors);
    response.end();
    return;
  }

  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);

  if (url.pathname === "/health") {
    return sendJson(response, 200, { ok: true });
  }

  if (url.pathname === "/app-version.json") {
    response.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    });
    response.end(JSON.stringify(buildAppVersionPayload()));
    return;
  }

  // Kokoro manifest — mobile clients download the ONNX model once and cache it on device.
  if (url.pathname === "/assets/kokoro/manifest.json") {
    const modelPath = path.join(process.cwd(), "kokoro-assets", "kokoro", "model_quantized.onnx");
    const modelExists = fs.existsSync(modelPath) && fs.statSync(modelPath).isFile();
    const sizeBytes = modelExists ? fs.statSync(modelPath).size : 0;
    response.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=86400",
      "access-control-allow-origin": "*"
    });
    response.end(JSON.stringify({
      version: "1.0",
      minimumAppVersionCode: 1,
      model: {
        fileName: "model_quantized.onnx",
        url: `https://${request.headers.host || "novelapp1.onrender.com"}/assets/kokoro/model_quantized.onnx`,
        sizeBytes,
        sha256: "skip"
      }
    }));
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    return handleApi(request, response, url.pathname);
  }

  // ── IJ PWA (iPhone) — served from the separate pwa-ij folder ──────────
  if (url.pathname === "/ij" || url.pathname === "/ij/" || url.pathname.startsWith("/ij/")) {
    return serveIjStatic(request, response, url.pathname);
  }

  // Storyhouse PWA — served from /watch with SPA routing.
  if (url.pathname === "/watch" || url.pathname === "/watch/" || url.pathname.startsWith("/watch/")) {
    return serveWatchStatic(request, response, url.pathname);
  }

  // ── Faith PWA (iPhone) — served from the separate pwa-faith folder ──────────
  if (url.pathname === "/faith" || url.pathname === "/faith/" || url.pathname.startsWith("/faith/")) {
    return serveFaithStatic(request, response, url.pathname);
  }

  return serveStatic(request, response, url.pathname);
});

ensureDataFile();
ensurePremiumSeedUser()
  .catch((error) => {
    console.warn(`Premium seed account could not be prepared: ${error.message || error}`);
  })
  .finally(() => {
    server.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use. Another process is listening on that port.`);
        process.exit(1);
      }
      console.error('Server error:', err && err.stack ? err.stack : err);
      // For non-listen errors let the process decide; do not throw here to avoid uncaught exceptions
    });

    server.listen(PORT, () => {
      console.log(`NovelApp server listening on ${PORT}`);

      // ── Keep-alive ping for CinePro Core ──────────────────────────
      // Free-tier Render services spin down after 15 minutes of inactivity.
      // This pings CinePro Core every 5 minutes to keep it warm so users
      // don't hit cold-start delays when streaming.
      const KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000;
      // Lightweight health route only. The framework serves /v1/health (NOT
      // /health, which 404s). Pinging the heavy /v1/movies/550 resolve endpoint
      // ran all 14 stream providers + TMDB on every single keep-alive — and two
      // identical targets fired it twice per cycle, which made the Cloudflare
      // edge in front of Render rate-limit us with HTTP 429. /v1/health answers
      // 200 in <1s with a tiny body, which is all Render's spin-down timer needs.
      const KEEPALIVE_TARGETS = [
        { url: CINEPRO_BASE_URL + "/v1/health", label: "CinePro Core" }
      ].filter(t => t.url.startsWith("http"));

      if (KEEPALIVE_TARGETS.length > 0) {
        console.log("[keepalive] Starting CinePro Core keep-alive (every 5 min)");
        const ping = (target) => {
          const lib = target.url.startsWith("https") ? require("https") : require("http");
          const req = lib.get(target.url, { timeout: 15000 }, (res) => {
            let body = "";
            res.on("data", (c) => { body += c; });
            res.on("end", () => {
              console.log(`[keepalive] ${target.label}: HTTP ${res.statusCode}`);
            });
          });
          req.on("error", (err) => {
            console.warn(`[keepalive] ${target.label}: ${err.message}`);
          });
          req.end();
        };
        // Ping immediately on startup, then every 5 minutes
        KEEPALIVE_TARGETS.forEach(ping);
        setInterval(() => KEEPALIVE_TARGETS.forEach(ping), KEEPALIVE_INTERVAL_MS);
      } else {
        console.log("[keepalive] No CinePro base URL configured — keep-alive skipped");
      }
    });
  });
