package com.alexleoreeves.novelapp.ui

import android.annotation.SuppressLint
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebChromeClient
import android.webkit.CookieManager
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.alexleoreeves.novelapp.data.AppTheme
import com.alexleoreeves.novelapp.ui.theme.accentColor
import com.alexleoreeves.novelapp.ui.theme.backgroundColor
import androidx.activity.compose.BackHandler
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.coroutines.resume
import java.io.ByteArrayInputStream

/**
 * Internal loading phase for the stabilization logic.
 *
 * LOADING      — The WebView page is still loading.
 * STABILIZING  — Page has loaded but we're enforcing a minimum quiet
 *                period (8 seconds) before revealing the player.
 * READY        — Stabilization complete, video playback begins cleanly.
 * STUCK        — No video element appeared after the timeout window;
 *                the WebView will auto-reload.
 */
private enum class PlayerPhase {
    LOADING,
    STABILIZING,
    READY,
    STUCK
}

/**
 * Android actual: Full-screen WebView embed player for MA Server.
 *
 * ===== STABILIZATION SAFETY NET (8-second buffer) ====================
 *
 * Problem:
 *   Embed providers (VidLink, 2embed, etc.) load their video player
 *   asynchronously. During the first ~10 seconds their JavaScript can
 *   rapidly play/pause and mute/unmute the video while the stream
 *   resolves. This causes the flickering/rapid-toggle behavior seen
 *   by users.
 *
 * Fix:
 *   1. After the page's onPageFinished fires, keep the loading overlay
 *      visible for a MINIMUM of 8 seconds (STABILIZING phase).
 *   2. During stabilization, injected JavaScript:
 *      - Mutes ALL video elements immediately.
 *      - Intercepts play()/pause()/muted= toggles and suppresses them
 *        within a 3-second window (anti-rapid-toggle guard).
 *      - Blocks autoplay attempts so the embed doesn't start/stop
 *        repeatedly.
 *   3. After 8 seconds (or when a stable video element is detected
 *      with a valid src), transition to READY:
 *      - Unmute the video cleanly once.
 *      - Call play() once.
 *      - Dismiss the loading overlay.
 *   4. If no video element has appeared after 15 seconds, trigger an
 *      automatic WebView reload (STUCK → reload).
 *   5. If the video starts playing, pause/resume normally after that
 *      point — the guard only operates during STABILIZING.
 *
 * Layout:
 *   - Loading overlay with circular progress + "Stabilizing player..."
 *     message during STABILIZING.
 *   - After READY, normal player controls.
 * =====================================================================
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
actual fun MaServerPlayerScreen(
    embedUrl: String,
    episodeTitle: String,
    currentTheme: AppTheme,
    previewLimitMs: Long?,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val activity = context as? androidx.fragment.app.FragmentActivity
        ?: run {
            var ctx = context
            while (ctx is android.content.ContextWrapper) {
                if (ctx is androidx.fragment.app.FragmentActivity) break
                ctx = ctx.baseContext
            }
            ctx as? androidx.fragment.app.FragmentActivity
        }

    val scope = rememberCoroutineScope()

    // ── Free-preview enforcement state ────────────────────────────────
    // WebView embeds don't expose a reliable position API from the native side,
    // so we use a wall-clock timer. When previewLimitMs is set (free users),
    // playback is hard-capped and a "Free preview ended" gate is shown.
    var previewExpired by remember { mutableStateOf(false) }
    var previewStartedAt by remember { mutableStateOf(0L) }
    var previewRemainingLabel by remember { mutableStateOf("") }

    // ── Phase tracking ────────────────────────────────────────────────
    var playerPhase by remember { mutableStateOf(PlayerPhase.LOADING) }
    var currentTitle by remember { mutableStateOf("") }
    var hasError by remember { mutableStateOf(false) }
    var phaseMessage by remember { mutableStateOf("Loading player...") }

    // Stabilization counter — used to prevent spamming reloads
    var stabilizeAttempts by remember { mutableStateOf(0) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    // READY but no media has actually played yet — vidlink's handshake takes
    // 25-40 s live-measured; show an honest status instead of a dead spinner.
    var waitingForPlayback by remember { mutableStateOf(false) }
    // One automatic reload before the hard error overlay (transient net blips
    // must not slam "The embed may be blocked or unavailable." immediately).
    var errorReloads by remember { mutableStateOf(0) }
    // Set when the current provider chain is dead and we switched to Nebula.
    var failoverUrl by remember { mutableStateOf<String?>(null) }
    val isClickGatedEmbed = remember(embedUrl) {
        embedUrl.contains("vidsrc.sbs") || embedUrl.contains("vidsrc.su")
    }
    // autoembed.co (Pulsar) / 2embed.online (Comet) inner players are dead
    // chains — live-verified: autoembed's nextgencloudfabric 404s/blank and
    // 2embed redirects straight to autoembed.
    val isDeadChainEmbed = remember(embedUrl) {
        embedUrl.contains("autoembed") || embedUrl.contains("2embed.online")
    }

    LaunchedEffect(embedUrl) {
        currentTitle = episodeTitle
        hasError = false
        playerPhase = PlayerPhase.LOADING
        phaseMessage = "Loading player..."
        stabilizeAttempts = 0
        previewExpired = false
        previewStartedAt = 0L
        previewRemainingLabel = ""
    }

    DisposableEffect(embedUrl) {
        onDispose {
            try {
                webViewRef?.apply {
                    stopLoading()
                    loadUrl("about:blank")
                    onPause()
                    removeAllViews()
                    destroy()
                }
            } catch (_: Exception) {}
            webViewRef = null
        }
    }

    // Wall-clock preview cap for the WebView path (free users only).
    // Starts counting once the player reaches READY and pauses the video
    // via JS when the cap is hit, then shows the gate overlay.
    LaunchedEffect(playerPhase, previewLimitMs) {
        if (previewLimitMs == null || previewExpired) return@LaunchedEffect
        if (playerPhase == PlayerPhase.READY) {
            if (previewStartedAt == 0L) previewStartedAt = System.currentTimeMillis()
            val limitMs = previewLimitMs.coerceAtLeast(1)
            var remainingMs = limitMs
            while (remainingMs > 0 && !previewExpired) {
                remainingMs = limitMs - (System.currentTimeMillis() - previewStartedAt)
                if (remainingMs > 0) {
                    val totalSeconds = (remainingMs / 1000).toInt()
                    val minutes = totalSeconds / 60
                    val seconds = totalSeconds % 60
                    previewRemainingLabel = "%d:%02d of free preview left".format(minutes, seconds)
                }
                delay(1000)
            }
            if (!previewExpired) {
                previewExpired = true
                webViewRef?.evaluateJavascript(MASERVER_PAUSE_JS, null)
            }
        }
    }

    // Extract the original embed domain so we can block redirects away from it
    val embedOrigin = remember(embedUrl) {
        runCatching {
            val uri = android.net.Uri.parse(embedUrl.trim())
            "${uri.scheme}://${uri.host}"
        }.getOrNull() ?: "https://vidlink.pro"
    }

    // ── Stabilization timer: enforce minimum 8s in STABILIZING ────────
    LaunchedEffect(playerPhase) {
        if (playerPhase == PlayerPhase.STABILIZING) {
            phaseMessage = "Stabilizing player... (3s)"
            // Wait the full 3 seconds minimum
            delay(3_000L)
            // After 3s, check current state and advance to READY
            // (unless we already got pushed to STUCK)
            if (playerPhase == PlayerPhase.STABILIZING) {
                playerPhase = PlayerPhase.READY
                phaseMessage = ""
                // Inject the "go live" JS to unmute and play
                webViewRef?.evaluateJavascript(STABILIZATION_END_JS, null)
            }
        }
    }

    // ── Stuck detection: if no video after 15s total, reload ──────────
    LaunchedEffect(playerPhase) {
        if (playerPhase == PlayerPhase.STABILIZING) {
            delay(15_000L)
            if (playerPhase == PlayerPhase.STABILIZING && stabilizeAttempts < 2) {
                playerPhase = PlayerPhase.STUCK
                phaseMessage = "Player stuck — reloading..."
                stabilizeAttempts++
                // Reload the WebView
                webViewRef?.reload()
            } else if (playerPhase == PlayerPhase.STABILIZING) {
                // Force ready after 2nd attempt regardless
                playerPhase = PlayerPhase.READY
                phaseMessage = ""
                webViewRef?.evaluateJavascript(STABILIZATION_END_JS, null)
            }
        }
    }

    // ── Detect page reload (stabilization retry) ──────────────────────
    LaunchedEffect(stabilizeAttempts) {
        if (stabilizeAttempts > 0 && stabilizeAttempts <= 2) {
            // Give the reloaded page time to load, then enter stabilize again
            delay(2_000L)
            if (playerPhase == PlayerPhase.STUCK) {
                playerPhase = PlayerPhase.STABILIZING
                phaseMessage = "Stabilizing player... (${stabilizeAttempts + 1})"
            }
        }
    }

    // ── LOADING watchdog ──────────────────────────────────────────────────
    // onPageFinished may never fire for a hung/blocked embed request, which
    // used to spin "Loading player..." forever (STABILIZING had a watchdog
    // but LOADING had none). Reload once at 25s; if STILL loading at 45s,
    // leave LOADING so the error overlay renders instead of an infinite
    // spinner over a page whose video never plays.
    LaunchedEffect(embedUrl) {
        delay(25_000L)
        if (playerPhase == PlayerPhase.LOADING) {
            phaseMessage = "Still loading — retrying..."
            webViewRef?.reload()
        }
        delay(20_000L)
        if (playerPhase == PlayerPhase.LOADING) {
            playerPhase = PlayerPhase.READY
            hasError = true
            phaseMessage = "Failed to load player: no response"
        }
    }

    // ── Auto-start ─────────────────────────────────────────────────────────
    // Click-gated embeds (vidsrc.sbs/Astra) render their start overlay INSIDE
    // a cross-origin iframe, which injected main-frame JS cannot reach — a
    // real center tap can (verified live: one tap flips the nxsha player from
    // "Unable to play media." to playing). ONLY those get taps.
    //
    // Every other provider must NOT be blindly tapped: on vidlink.pro (Nebula)
    // the screen centre is an AD TRAP — a live-measured single tap navigated
    // the whole page to stake.com, and the old router-embed exemption let the
    // navigation through, hijacking the handshake. That, plus greedy JS click
    // selectors hitting ad overlays, is what turned Nebula into "resolves then
    // spins forever with no duration".
    LaunchedEffect(playerPhase) {
        if (playerPhase == PlayerPhase.READY) {
            webViewRef ?: return@LaunchedEffect
            // Auto taps (restored on request): real center touches start
            // click-gated overlays on any provider (vidsrc.sbs, vidlink, …).
            // The ad hijacks taps used to trigger (vidlink → stake.com,
            // vidsrc.sbs → Play Store) are now stopped by the POST-LOAD
            // NAVIGATION POLICY below — a tap can no longer drag the WebView
            // to an ad site, so tapping everything is safe again.
            for (step in 0 until 8) {
                delay(if (step == 0) 300L else 1_500L)
                val currentView = webViewRef ?: break
                simulateCenterClick(currentView)
                currentView.evaluateJavascript(STABILIZATION_END_JS, null)
            }
            if (isClickGatedEmbed) return@LaunchedEffect
            // Then the watchdog: nudge play via main-frame JS, watch until
            // media REALLY plays (honest "Starting stream..." status) and fail
            // dead chains over to Nebula instead of loading forever.
            waitingForPlayback = true
            var mediaStartedPlaying = false
            for (step in 0 until 45) {
                delay(if (step == 0) 500L else 1_500L)
                val currentView = webViewRef ?: break
                if (failoverUrl == null && isDeadChainEmbed && step == 14) {
                    // ~22 s with zero video on a dead chain → switch to Nebula.
                    val fallback = vidlinkFailoverFor(embedUrl)
                    if (fallback != null) {
                        failoverUrl = fallback
                        waitingForPlayback = false
                        phaseMessage = "Provider unavailable — switching to Nebula..."
                        currentView.loadUrl(fallback)
                        return@LaunchedEffect
                    }
                }
                currentView.evaluateJavascript(STABILIZATION_END_JS, null)
                if (step >= 2) {
                    val state = evalJs(currentView, PROBE_PLAYING_JS)
                    if (state.contains("\"1\"")) {
                        mediaStartedPlaying = true
                        waitingForPlayback = false
                        break
                    }
                }
            }
            waitingForPlayback = false
            if (!mediaStartedPlaying && failoverUrl == null) {
                if (!embedUrl.contains("vidlink.pro")) {
                    // Nothing played after ~70 s — try Nebula (the chain verified
                    // to actually deliver media) for the same id/episode.
                    val fallback = vidlinkFailoverFor(embedUrl)
                    if (fallback != null) {
                        failoverUrl = fallback
                        phaseMessage = "Switching to Nebula..."
                        webViewRef?.loadUrl(fallback)
                    } else {
                        // Cross-origin iframe embeds (fastvid/Dailymotion, StreamEast,
                        // ScoreBat, etc.) hide their <video> inside the iframe so
                        // main-frame PROBE_PLAYING_JS cannot see it. Never slam an
                        // error overlay over a live iframe player.
                        val hasIframe = webViewRef?.let { evalJs(it, PROBE_IFRAME_JS).contains("\"1\"") } == true
                        if (!hasIframe) {
                            hasError = true
                            phaseMessage = "Stream not responding. Retry or pick another server."
                        }
                    }
                } else {
                    // Already on Nebula and still nothing → actionable overlay,
                    // not an eternal silent spinner.
                    hasError = true
                    phaseMessage = "Stream not responding. Retry or pick another server."
                }
            }
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(currentTheme.backgroundColor())
    ) {
        // ── Main WebView ────────────────────────────────────────────────
        AndroidView(
            factory = { ctx ->
                WebView(ctx).apply {
                    layoutParams = ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )

                    @SuppressLint("VisibleForTests")
                    settings.apply {
                        javaScriptEnabled = true
                        domStorageEnabled = true
                        mediaPlaybackRequiresUserGesture = false
                        setSupportMultipleWindows(false)
                        mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                        userAgentString = MA_SERVER_USER_AGENT
                        allowContentAccess = true
                        allowFileAccess = false
                        cacheMode = WebSettings.LOAD_NO_CACHE
                        loadWithOverviewMode = true
                        useWideViewPort = true
                        builtInZoomControls = false
                        displayZoomControls = false
                        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.JELLY_BEAN_MR1) {
                            mediaPlaybackRequiresUserGesture = false
                        }
                    }
                    setBackgroundColor(android.graphics.Color.BLACK)
                    
                    CookieManager.getInstance().setAcceptCookie(true)
                    CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)

                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(
                            view: WebView?,
                            request: WebResourceRequest?
                        ): Boolean {
                            val url = request?.url?.toString() ?: return false
                            val lowerUrl = url.lowercase()

                            // Block third-party main-frame navigations (e.g., popunders that try to hijack the WebView)
                            if (request.isForMainFrame) {
                                val isWrapperSite = embedUrl.contains("luciferdonghua") || embedUrl.contains("donghuastream") || 
                                                    embedUrl.contains("animexin") || embedUrl.contains("dailymotion") || embedUrl.contains("geo.dailymotion") ||
                                                    embedUrl.contains("odysee") || embedUrl.contains("ok.ru") ||
                                                    embedUrl.contains("footybite") || embedUrl.contains("sportsurge") || 
                                                    embedUrl.contains("scorebat") || embedUrl.contains("watchwrestling")
                                val isRouterEmbed = embedUrl.contains("multiembed") || embedUrl.contains("autoembed") || embedUrl.contains("embed.su") || embedUrl.contains("vidlink") || embedUrl.contains("vidsrc") || embedUrl.contains("smashystream") || embedUrl.contains("2embed") || embedUrl.contains("nontongo")
                                
                                // ALWAYS allow Cloudflare challenge pages to proceed
                                val isCloudflare = lowerUrl.contains("challenges.cloudflare.com") || lowerUrl.contains("cloudflare.com/cdn-cgi")
                                if (isCloudflare) return false
                                
                                // ── POST-LOAD NAVIGATION POLICY ─────────────────────────
                                // After the first load, a top-level navigation may only stay
                                // inside the embed's own provider flow. Everything else is an
                                // ad hijack: vidlink's centre ad navigated the WebView to
                                // stake.com (live-measured) and vidsrc.sbs ads to the Play
                                // Store ("opened a webpage / took me to play store"). While
                                // LOADING, the initial redirect chain may hop between
                                // provider hosts (2embed → autoembed) but never elsewhere.
                                val reqHost = (request.url?.host ?: "").lowercase()
                                val embedHost = runCatching { android.net.Uri.parse(embedUrl).host.orEmpty().lowercase() }.getOrNull().orEmpty()
                                val sameSiteNav = reqHost.isNotEmpty() && embedHost.isNotEmpty() &&
                                    (reqHost == embedHost || reqHost.endsWith(".$embedHost") || embedHost.endsWith(".$reqHost"))
                                val inProviderFlow = reqHost.isNotEmpty() && EMBED_FLOW_HOST_TOKENS.any { reqHost.contains(it) }
                                if (playerPhase == PlayerPhase.LOADING) {
                                    if (!sameSiteNav && !inProviderFlow && !isWrapperSite) return true
                                } else {
                                    if (!sameSiteNav && !inProviderFlow) return true
                                }
                            }

                            // Allow all HTTPS URLs — only block known ad/tracker domains
                            val blockedDomains = listOf(
                                "doubleclick.net", "googlesyndication.com", "googleadservices.com",
                                "googletagmanager.com", "googletagservices.com", "google-analytics.com",
                                "moatads.com", "rubiconproject.com", "criteo.com", "criteo.net",
                                "pubmatic.com", "openx.net", "appnexus.com", "casalemedia.com",
                                "adsrvr.org", "adnxs.com", "adtech.de",
                                "scorecardresearch.com", "quantserve.com", "exelator.com",
                                "spotxchange.com", "springserve.com", "adsafeprotected.com",
                                "popads.net", "popcash.net", "propellerads.com",
                                "adserver.com", "advertising.com",
                                "pagead2.googlesyndication.com", "tpc.googlesyndication.com",
                                "securepubads.g.doubleclick.net", "adservice.google.com",
                                "ad.doubleclick.net", "cm.g.doubleclick.net",
                                "popup", "/pop.js", "/popunder", "/ad.js",
                                "/analytics.", "/track.",
                                "bit.ly", "tinyurl", "adf.ly", "ouo.io", "shorte.st",
                                "adfoc.us", "bc.vc", "linkbucks.com", "adreactor.com",
                                // vidSrc.sbs popup/ad network (from HAR capture)
                                "luugy.com", "swiwetduchan.shop", "llvpn.com", "imagesharerhost.com"
                            )
                            val isAd = blockedDomains.any { domain -> lowerUrl.contains(domain) }
                            if (isAd) {
                                return true
                            }

                            // Allow all HTTPS content — embeds load video from many CDNs
                            if (lowerUrl.startsWith("https://") || lowerUrl.startsWith("http://")) {
                                return false
                            }

                            return true
                        }

                        override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                            super.onPageStarted(view, url, favicon)
                            playerPhase = PlayerPhase.LOADING
                            phaseMessage = "Loading player..."
                            hasError = false
                            webViewRef = view
                        }

                        override fun onPageFinished(view: WebView?, url: String?) {
                            super.onPageFinished(view, url)
                            webViewRef = view
                            // Transition from LOADING → STABILIZING or READY
                            if (playerPhase == PlayerPhase.LOADING || playerPhase == PlayerPhase.READY) {
                                val currentUrl = url?.lowercase() ?: ""
                                
                                // If this is a Cloudflare challenge page, skip ALL overlays so user can interact with captcha
                                if (currentUrl.contains("challenges.cloudflare.com") || currentUrl.contains("/cdn-cgi/")) {
                                    playerPhase = PlayerPhase.READY
                                    phaseMessage = ""
                                    return
                                }
                                
                                if (currentUrl.contains("multiembed") || currentUrl.contains("nontongo") || currentUrl.contains("autoembed") || currentUrl.contains("embed.su")) {
                                    // Skip heavy stabilization for MultiEmbed, AutoEmbed, EmbedSu, and Nontongo
                                    playerPhase = PlayerPhase.READY
                                    phaseMessage = ""
                                    view?.evaluateJavascript(INLINE_VIDEO_JS, null)
                                } else {
                                    playerPhase = PlayerPhase.STABILIZING
                                    phaseMessage = "Stabilizing player... (3s)"

                                    // ── Inject stabilization JavaScript ────────
                                    view?.evaluateJavascript(STABILIZATION_START_JS, null)
                                    view?.evaluateJavascript(INLINE_VIDEO_JS, null)
                                    view?.evaluateJavascript(IFRAME_EXTRACTION_JS, null)
                                    view?.evaluateJavascript(FULLSCREEN_CSS_JS, null)
                                }
                            }
                        }

                        override fun shouldInterceptRequest(
                            view: WebView?,
                            request: WebResourceRequest?
                        ): WebResourceResponse? {
                            val url = request?.url?.toString() ?: return null
                            val lowerUrl = url.lowercase()

                            // ── AD BLOCKING ────────────────────────────────
                            // Whitelist Cloudflare challenge domains, router embeds, and the
                            // vidSrc.sbs player backbone (web.nxsha.app + its HLS/CDN hosts)
                            // so real video segments are never intercepted.
                            if (lowerUrl.contains("autoembed") || lowerUrl.contains("embed.su") || lowerUrl.contains("challenges.cloudflare.com") || lowerUrl.contains("cloudflare.com/cdn-cgi") || lowerUrl.contains("turnstile") ||
                                lowerUrl.contains("nxsha.app") || lowerUrl.contains("itsnitrox.tech") || lowerUrl.contains("vidsrc.sbs")) {
                                return null
                            }
                            
                            val adDomains = listOf(
                                "doubleclick.net", "googlesyndication.com", "googleadservices.com",
                                "googletagmanager.com", "googletagservices.com", "google-analytics.com",
                                "moatads.com", "rubiconproject.com", "criteo.com", "criteo.net",
                                "pubmatic.com", "openx.net", "appnexus.com", "casalemedia.com",
                                "adsrvr.org", "adnxs.com", "adtech.de", "adzerk.net",
                                "scorecardresearch.com", "quantserve.com", "exelator.com",
                                "spotxchange.com", "springserve.com", "adsafeprotected.com",
                                "servedbyadbutler.com", "popads.net", "popcash.net",
                                "propellerads.com", "clickaine.com", "adsterra.com",
                                "trafficfactory.biz", "trafficjunky.com",
                                "adserver.com", "advertising.com", "adultad.net",
                                "taboola.com", "outbrain.com", "revcontent.com",
                                "sharethrough.com", "nativeroll.tv",
                                "pagead2.googlesyndication.com", "tpc.googlesyndication.com",
                                "securepubads.g.doubleclick.net", "adservice.google.com",
                                "partner.googleadservices.com", "ad.doubleclick.net",
                                "cm.g.doubleclick.net", "stats.g.doubleclick.net",
                                "static.doubleclick.net", "googleads.g.doubleclick.net",
                                "pubads.g.doubleclick.net", "adclick.g.doubleclick.net",
                                "popup", "/pop.js", "/popunder", "/ad.js",
                                "/banner", "/ads/", "/advert",
                                "/analytics.", "/track.",
                                "bit.ly", "tinyurl", "adf.ly", "ouo.io", "shorte.st",
                                "adfoc.us", "bc.vc", "linkbucks.com", "adreactor.com",
                                // vidSrc.sbs popup/ad network (from HAR capture)
                                "luugy.com", "swiwetduchan.shop", "llvpn.com", "imagesharerhost.com"
                            )

                            val isAd = adDomains.any { domain -> lowerUrl.contains(domain) }
                            if (isAd) {
                                return WebResourceResponse(
                                    "text/plain", "utf-8",
                                    ByteArrayInputStream(ByteArray(0))
                                )
                            }

                            if (lowerUrl.contains("popup") && !lowerUrl.startsWith(embedOrigin.lowercase())) {
                                return WebResourceResponse(
                                    "text/plain", "utf-8",
                                    ByteArrayInputStream(ByteArray(0))
                                )
                            }

                            return null
                        }

                        override fun onReceivedError(
                            view: WebView?,
                            request: WebResourceRequest?,
                            error: android.webkit.WebResourceError?
                        ) {
                            super.onReceivedError(view, request, error)
                            val desc = error?.description?.toString()?.lowercase() ?: ""
                            val reqUrl = request?.url?.toString() ?: ""
                            
                            // Ignore aborted errors or adblocker blocks
                            if (desc.contains("err_aborted") || desc.contains("err_blocked") || desc.contains("err_name_not_resolved") || desc.contains("err_connection_refused")) {
                                return
                            }
                            
                            if (request?.isForMainFrame == true) {
                                // Only trigger error if the URL that failed is the actual embed URL or Cloudflare
                                // If an ad popup fails on main frame, we don't care
                                val isRequestedHost = reqUrl == embedUrl || reqUrl.contains("cloudflare", ignoreCase = true)
                                if (isRequestedHost) {
                                    if (errorReloads < 1) {
                                        // One automatic retry: a transient blip (ERR_TIMED_OUT /
                                        // ERR_FAILED) must not slam the "embed may be blocked or
                                        // unavailable" overlay in the user's face.
                                        errorReloads++
                                        playerPhase = PlayerPhase.LOADING
                                        phaseMessage = "Retrying player..."
                                        view?.reload()
                                    } else {
                                        hasError = true
                                        phaseMessage = "Failed to load player: $desc"
                                    }
                                }
                            }
                        }
                    }

                    webChromeClient = object : WebChromeClient() {
                        override fun onCreateWindow(
                            view: WebView?,
                            isDialog: Boolean,
                            isUserGesture: Boolean,
                            resultMsg: android.os.Message?
                        ): Boolean {
                            // Block popups and window.open redirects completely
                            return false
                        }

                        override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                            callback?.onCustomViewHidden()
                        }

                        override fun onHideCustomView() {
                            // No-op
                        }
                    }

                    val extraHeaders = mutableMapOf<String, String>()
                    if (embedUrl.contains("embed.su")) {
                        extraHeaders["Referer"] = "https://embed.su/"
                        extraHeaders["Origin"] = "https://embed.su"
                    } else if (embedUrl.contains("autoembed")) {
                        extraHeaders["Referer"] = "https://player.autoembed.cc/"
                        extraHeaders["Origin"] = "https://player.autoembed.cc"
                    } else if (embedUrl.contains("dailymotion.com") || embedUrl.contains("geo.dailymotion")) {
                        extraHeaders["Referer"] = "https://animexin.dev/"
                        extraHeaders["Origin"] = "https://animexin.dev"
                    } else if (embedUrl.contains("animexin")) {
                        extraHeaders["Referer"] = "https://animexin.dev/"
                    } else if (embedUrl.contains("odysee.com")) {
                        extraHeaders["Referer"] = "https://animexin.dev/"
                        extraHeaders["Origin"] = "https://animexin.dev"
                    } else if (embedUrl.contains("ok.ru")) {
                        extraHeaders["Referer"] = "https://animexin.dev/"
                    } else if (embedUrl.contains("fastvid") || embedUrl.contains("m2list") || embedUrl.contains("afiyukent")) {
                        extraHeaders["Referer"] = "https://watchwrestling.ae/"
                    } else if (embedUrl.contains("streamseast")) {
                        extraHeaders["Referer"] = "https://streamseast.dad/"
                    }

                    if (extraHeaders.isNotEmpty()) {
                        loadUrl(embedUrl, extraHeaders)
                    } else {
                        loadUrl(embedUrl)
                    }
                }
            },
            modifier = Modifier.fillMaxSize()
        )

        // ── Loading + Stabilization overlay ────────────────────────────
        if (playerPhase == PlayerPhase.LOADING || playerPhase == PlayerPhase.STABILIZING || playerPhase == PlayerPhase.STUCK) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.85f)),
                contentAlignment = Alignment.Center
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                    modifier = Modifier.padding(32.dp)
                ) {
                    if (playerPhase == PlayerPhase.STUCK) {
                        Icon(
                            Icons.Default.Refresh,
                            contentDescription = null,
                            tint = Color(0xFF00BFFF),
                            modifier = Modifier.size(48.dp)
                        )
                    } else {
                        CircularProgressIndicator(
                            color = Color(0xFF00BFFF),
                            modifier = Modifier.size(48.dp),
                            strokeWidth = 4.dp
                        )
                    }

                    Text(
                        currentTitle,
                        color = Color.White,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 2
                    )

                    Text(
                        phaseMessage,
                        color = Color.White.copy(alpha = 0.72f),
                        style = MaterialTheme.typography.bodyMedium
                    )

                    if (playerPhase == PlayerPhase.STABILIZING) {
                        LinearProgressIndicator(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 32.dp),
                            color = Color(0xFF00BFFF),
                            trackColor = Color.White.copy(alpha = 0.15f)
                        )
                    }

                    if (playerPhase == PlayerPhase.STUCK) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            OutlinedButton(
                                onClick = onBack,
                                border = androidx.compose.foundation.BorderStroke(1.dp, Color.White.copy(alpha = 0.35f)),
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = Color.White)
                            ) {
                                Text("Back")
                            }
                            Button(
                                onClick = {
                                    playerPhase = PlayerPhase.LOADING
                                    phaseMessage = "Reloading player..."
                                    webViewRef?.reload()
                                },
                                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF00BFFF))
                            ) {
                                Text("Retry Reload")
                            }
                        }
                    }
                }
            }
        }

        // ── Error overlay ────────────────────────────────────────────────
        if (hasError && playerPhase != PlayerPhase.LOADING && playerPhase != PlayerPhase.STABILIZING && playerPhase != PlayerPhase.STUCK) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.6f)),
                contentAlignment = Alignment.Center
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Icon(Icons.Default.Warning, null, tint = Color(0xFFFF6D00), modifier = Modifier.size(48.dp))
                    Text("Failed to load the player", color = Color.White, style = MaterialTheme.typography.bodyLarge)
                    Text("The embed may be blocked or unavailable.", color = Color.White.copy(alpha = 0.7f), style = MaterialTheme.typography.bodySmall)
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedButton(onClick = onBack, border = androidx.compose.foundation.BorderStroke(1.dp, Color.White.copy(alpha = 0.35f)), colors = ButtonDefaults.outlinedButtonColors(contentColor = Color.White)) {
                            Text("Back")
                        }
                    }
                }
            }
        }

        // ── Honest "Starting stream..." status ────────────────────────────
        // Providers like Nebula (vidlink) need 25-40 s of handshake before the
        // duration even appears (live-measured). Rather than a dead spinner,
        // say what is happening while the watchdog keeps forcing play.
        if (waitingForPlayback && playerPhase == PlayerPhase.READY && !previewExpired && !hasError) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = Color.Black.copy(alpha = 0.65f),
                border = androidx.compose.foundation.BorderStroke(1.dp, Color.White.copy(alpha = 0.3f)),
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = 56.dp)
                    .statusBarsPadding()
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                ) {
                    CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = Color.White)
                    Spacer(Modifier.width(8.dp))
                    Text("Starting stream...", color = Color.White.copy(alpha = 0.9f), style = MaterialTheme.typography.labelSmall)
                }
            }
        }

        // ── Free preview countdown chip (free users, before the cap) ──────
        if (previewLimitMs != null && !previewExpired && previewRemainingLabel.isNotBlank() && playerPhase == PlayerPhase.READY) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = Color(0xFF00BFFF).copy(alpha = 0.25f),
                border = androidx.compose.foundation.BorderStroke(1.dp, Color(0xFF00BFFF).copy(alpha = 0.5f)),
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 8.dp, end = 8.dp)
                    .statusBarsPadding()
            ) {
                Text(
                    previewRemainingLabel,
                    color = Color(0xFF00BFFF),
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                )
            }
        }

        // ── Free preview ended → hard gate (free users) ───────────────────
        if (previewExpired) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color(0xFA05050A)),
                contentAlignment = Alignment.Center
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                    modifier = Modifier.padding(32.dp)
                ) {
                    Icon(Icons.Default.Lock, null, tint = Color(0xFF00BFFF), modifier = Modifier.size(72.dp))
                    Text(
                        "Free Preview Ended",
                        color = Color.White,
                        style = MaterialTheme.typography.headlineMedium,
                        fontWeight = FontWeight.Black
                    )
                    Text(
                        "You watched your free preview. Go premium to watch the full title.",
                        color = Color.White.copy(alpha = 0.7f),
                        style = MaterialTheme.typography.bodyLarge
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        OutlinedButton(
                            onClick = onBack,
                            border = androidx.compose.foundation.BorderStroke(1.dp, Color.White.copy(alpha = 0.35f)),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = Color.White)
                        ) {
                            Text("Back")
                        }
                        Button(
                            onClick = onBack,
                            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF00BFFF))
                        ) {
                            Text("Go Premium")
                        }
                    }
                }
            }
        }

        // ── Back button overlay (always visible) ──────────────────────────
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 8.dp, top = 8.dp)
                .statusBarsPadding()
                .align(Alignment.TopStart)
        ) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = Color.Black.copy(alpha = 0.55f),
                modifier = Modifier
                    .clickable { onBack() }
                    .padding(8.dp)
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                ) {
                    Icon(
                        Icons.Filled.ArrowBack,
                        contentDescription = "Back",
                        tint = Color.White,
                        modifier = Modifier.size(20.dp)
                    )
                    Text(
                        "Back",
                        color = Color.White,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }
        }

        // ── Title overlay (when player is READY) ──────────────────────────
        if (playerPhase == PlayerPhase.READY && currentTitle.isNotBlank()) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = Color.Black.copy(alpha = 0.55f),
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 8.dp, end = 8.dp)
                    .statusBarsPadding()
                    .padding(8.dp)
            ) {
                Text(
                    currentTitle,
                    color = Color.White,
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Normal,
                    maxLines = 1,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                )
            }
        }
    }

    // Consume system back presses locally
    BackHandler { onBack() }

    // Immersive mode
    DisposableEffect(Unit) {
        activity?.window?.let { window ->
            // Allow drawing into the notch/cutout
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
                window.attributes = window.attributes.apply {
                    layoutInDisplayCutoutMode = android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                }
            }
            WindowCompat.setDecorFitsSystemWindows(window, false)
            val ctrl = WindowInsetsControllerCompat(window, window.decorView)
            ctrl.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            ctrl.hide(WindowInsetsCompat.Type.systemBars())
        }
        activity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        onDispose {
            activity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            activity?.window?.let { window ->
                WindowCompat.setDecorFitsSystemWindows(window, true)
                WindowInsetsControllerCompat(window, window.decorView)
                    .show(WindowInsetsCompat.Type.systemBars())
            }
        }
    }
}

/**
 * Dispatches a real center tap into the WebView.
 *
 * Needed because every click-gated embed (vidsrc.sbs/Astra and friends)
 * renders its start overlay INSIDE a cross-origin iframe: injected JS in the
 * main frame cannot reach it (elementFromPoint returns the iframe element),
 * and the user shouldn't have to hunt for a hidden play target. A native
 * Motion-Event tap lands wherever the finger would — inside the iframe —
 * which starts the player (verified against the live nxsha player: one
 * center tap switches it from "Unable to play media." to playing).
 */
private fun simulateCenterClick(view: WebView) {
    val w = view.width.takeIf { it > 0 } ?: 1920
    val h = view.height.takeIf { it > 0 } ?: 1080
    val cx = w / 2f
    val cy = h / 2f
    val eventTime = SystemClock.uptimeMillis()
    val downEvent = MotionEvent.obtain(eventTime, eventTime, MotionEvent.ACTION_DOWN, cx, cy, 0)
    val upEvent = MotionEvent.obtain(eventTime, eventTime + 100, MotionEvent.ACTION_UP, cx, cy, 0)
    view.dispatchTouchEvent(downEvent)
    view.dispatchTouchEvent(upEvent)
    downEvent.recycle()
    upEvent.recycle()
}

/**
 * Host tokens that belong to an embed provider's own routing/player flow.
 * Top-level navigations between these are legitimate provider hops (e.g.
 * 2embed.online redirects to autoembed.co on first load); anything outside
 * this set after the page loaded is an ad hijack and is blocked.
 */
private val EMBED_FLOW_HOST_TOKENS = listOf(
    "vidsrc", "vidlink", "autoembed", "2embed", "embed.su", "multiembed",
    "nontongo", "smashystream", "dailymotion", "geo.dailymotion", "nxsha", "itsnitrox",
    "vsembed", "cloudorchestranova", "nextgencloudfabric", "animexin",
    "luciferdonghua", "donghuastream", "odysee", "ok.ru", "footybite",
    "sportsurge", "scorebat", "watchwrestling", "fastvid", "m2list", "afiyukent",
    "streamseast", "streamed", "crackstreams", "sportshub", "embedsports", "ppv",
    "dood", "vidmoly", "voe", "streamwish", "filelions",
    "vidcloud", "megacloud", "mp4upload", "streamtape", "mixdrop",
    "challenges.cloudflare.com"
)

/** Evaluate JS in the page and await its JSON-encoded result. */
private suspend fun evalJs(view: WebView, script: String): String =
    kotlinx.coroutines.suspendCancellableCoroutine { cont ->
        try {
            view.evaluateJavascript(script) { result -> cont.resume(result) }
        } catch (t: Throwable) {
            cont.resume("\"0\"")
        }
    }

/** "1" when any main-frame <video> is genuinely playing, else "0". */
private const val PROBE_PLAYING_JS =
    "(function(){var vs=document.querySelectorAll('video');" +
        "for(var i=0;i<vs.length;i++){var v=vs[i];" +
        "if(!v.paused&&v.readyState>=2&&v.currentTime>0)return '1';}return '0';})()"

/** "1" when the page contains an <iframe> player (cross-origin video). */
private const val PROBE_IFRAME_JS =
    "(function(){return document.querySelector('iframe')?'1':'0';})()"

/**
 * Rebuild the Nebula (vidlink.pro) embed for the same TMDB id/type/episode an
 * autoembed/2embed/vidsrc URL points at. Returns null when the URL shape is
 * not recognized (the player then stays put and surfaces the retry overlay).
 */
private fun vidlinkFailoverFor(url: String): String? {
    Regex("""movie/tmdb/(\d+)""").find(url)?.let {
        return "https://vidlink.pro/movie/" + it.groupValues[1]
    }
    Regex("""/tv/tmdb/(\d+)-(\d+)-(\d+)""").find(url)?.let {
        return "https://vidlink.pro/tv/" + it.groupValues[1] + "/" + it.groupValues[2] + "/" + it.groupValues[3]
    }
    Regex("""/embed/movie/(\d+)""").find(url)?.let {
        return "https://vidlink.pro/movie/" + it.groupValues[1]
    }
    Regex("""/embed/tv/(\d+)/(\d+)/(\d+)""").find(url)?.let {
        return "https://vidlink.pro/tv/" + it.groupValues[1] + "/" + it.groupValues[2] + "/" + it.groupValues[3]
    }
    Regex("""/movie/(\d+)""").find(url)?.let {
        return "https://vidlink.pro/movie/" + it.groupValues[1]
    }
    Regex("""/tv/(\d+)/(\d+)/(\d+)""").find(url)?.let {
        return "https://vidlink.pro/tv/" + it.groupValues[1] + "/" + it.groupValues[2] + "/" + it.groupValues[3]
    }
    return null
}

private const val MA_SERVER_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"

/**
 * JS injected when a free user's preview cap is reached: pause + mute
 * every <video> element so playback cannot continue behind the gate.
 */
private const val MASERVER_PAUSE_JS =
    "(function(){document.querySelectorAll('video').forEach(function(v){v.pause();v.muted=true;});})()"

// ─────────────────────────────────────────────────────────────────────────────
//  Stabilization JavaScript
// ─────────────────────────────────────────────────────────────────────────────

/**
 * JS injected when the page enters STABILIZING phase.
 *
 * What it does:
 * 1. Mutes all existing and future <video> elements.
 * 2. Wraps HTMLVideoElement.prototype.play() to debounce calls
 *    (no more than once per 3 seconds during stabilization).
 * 3. Wraps the `muted` setter to suppress rapid toggling —
 *    once set to true, it stays true (our override).
 * 4. Prevents autoplay from interfering.
 * 5. Polls every second for a video element with valid src.
 *    When found, logs a detectable message so we could optionally
 *    shorten the stabilization period (but we keep the full 8s
 *    for consistency).
 */
private const val STABILIZATION_START_JS = """
(function() {
    window.__STABILIZING = true;
    
    // Simply ensure videos are inline and muted during stabilization.
    // Avoid redefining properties or aggressive debouncing as that crashes bot-protected embeds like VidLink.
    function muteAllVideos() {
        document.querySelectorAll('video').forEach(v => {
            v.muted = true;
            v.setAttribute('playsinline', '');
            v.setAttribute('webkit-playsinline', '');
            v.setAttribute('x-webkit-airplay', 'allow');
        });
    }
    muteAllVideos();
    
    function pollForVideo() {
        var videos = document.querySelectorAll('video');
        for (var i = 0; i < videos.length; i++) {
            var v = videos[i];
            var src = v.src || v.currentSrc;
            if (src && src.length > 10 && (src.includes('.m3u8') || src.includes('.mp4') || src.includes('blob:') || v.readyState >= 2)) {
                return true;
            }
        }
        return false;
    }
    
    var _checkInterval = setInterval(function() {
        if (pollForVideo()) clearInterval(_checkInterval);
    }, 1000);
    setTimeout(function() { clearInterval(_checkInterval); }, 20000);
    
    function clickPlayButtons() {
        // ONLY explicit play-button controls. The old list also clicked
        // '[id*="play"]', '[class*="play"]', '[data-player]', '#start' and
        // '.video-js' — greedy selectors that routinely matched AD overlays
        // ("player-ads" etc.) and clicking those fired the redirect chains
        // that hijacked the embed.
        var selectors = [
            '.play-button', '.jw-icon-display', '.vjs-big-play-button',
            '.plyr__control--overlaid', 'button[aria-label="Play"]',
            '.play-btn', '.btn-play'
        ];
        selectors.forEach(function(sel) {
            try {
                var el = document.querySelector(sel);
                if (el && el.tagName !== 'VIDEO') el.click();
            } catch(e) {}
        });
    }
    clickPlayButtons();
})();
"""

/**
 * JS injected when transitioning from STABILIZING → READY.
 */
private const val STABILIZATION_END_JS = """
(function() {
    window.__STABILIZING = false;
    
    function forcePlay() {
        // Explicit play controls ONLY — '[id*="play"]'/'[class*="play"]'/
        // '#start' matched ad overlays and clicking them triggered hijacks
        // (see clickPlayButtons above).
        var selectors = [
            '.play-button', '.jw-icon-display', '.vjs-big-play-button',
            '.plyr__control--overlaid', 'button[aria-label="Play"]',
            '.play-btn', '.btn-play'
        ];
        selectors.forEach(function(sel) {
            try {
                var el = document.querySelector(sel);
                if (el && el.tagName !== 'VIDEO') el.click();
            } catch(e) {}
        });

        document.querySelectorAll('video').forEach(function(v) {
            v.muted = false;
            try { v.volume = 1.0; } catch(e) {}
            var p = v.play();
            if (p) p.catch(function() {});
        });
    }

    forcePlay();
    setTimeout(forcePlay, 500);
})();
"""

/**
 * Clean WebAudio volume booster: applies 1.5x linear gain (+~3.5dB) to HTML5
 * video elements without DynamicsCompressor (which causes muffled sound).
 */
private const val INLINE_VIDEO_JS = """
(function() {
    try {
        window.open = function() { return null; };
        window.alert = function() {};
        window.confirm = function() { return true; };
        window.prompt = function() { return null; };
        window.onbeforeunload = null;
    } catch(e) {}

    function neutralizeOverlays() {
        try {
            // Remove full-screen clickjackers / transparent ad covers
            const elements = document.querySelectorAll('div, a, span');
            elements.forEach(el => {
                const style = window.getComputedStyle(el);
                const zIndex = parseInt(style.zIndex, 10);
                if (zIndex > 100 && (style.opacity === '0' || style.background === 'transparent' || style.backgroundColor === 'rgba(0, 0, 0, 0)')) {
                    if (el.tagName === 'A' || el.onclick || el.getAttribute('onclick')) {
                        el.style.pointerEvents = 'none';
                    }
                }
            });
        } catch(e) {}
    }

    function forceInline() {
        try {
            const videos = document.querySelectorAll('video');
            videos.forEach(v => {
                v.setAttribute('playsinline', '');
                v.setAttribute('webkit-playsinline', '');
                v.setAttribute('x-webkit-airplay', 'allow');
                v.setAttribute('autoplay', '');
                if (!window.__STABILIZING) {
                    v.muted = false;
                    try { v.volume = 1.0; } catch(e) {}
                }
            });
        } catch(e) {}
    }

    forceInline();
    neutralizeOverlays();
    const observer = new MutationObserver(() => {
        forceInline();
        neutralizeOverlays();
    });
    if (document.body) {
        observer.observe(document.body, { childList: true, subtree: true });
    }
})();
"""

/**
 * JS injected to extract the iframe player from wrapper sites (Lucifer, DonghuaStream).
 */
private const val IFRAME_EXTRACTION_JS = """
(function() {
    var host = window.location.hostname;
    if (host.includes('luciferdonghua') || host.includes('donghuastream')) {
        if (window.__iframeExtracted) return;
        
        var attempts = 0;
        var interval = setInterval(function() {
            attempts++;
            if (window.__iframeExtracted || attempts > 20) {
                clearInterval(interval);
                return;
            }
            var iframes = document.querySelectorAll('iframe');
            for (var i = 0; i < iframes.length; i++) {
                var src = iframes[i].src || iframes[i].dataset.src;
                if (src && !src.includes('google') && !src.includes('facebook') && !src.includes('disqus') && !src.includes('agenteimmobiliare')) {
                    var frame = iframes[i];
                    window.__iframeExtracted = true;
                    clearInterval(interval);
                    
                    // Instead of redirecting (which breaks referer validation),
                    // clear the page and make the iframe fullscreen.
                    document.body.innerHTML = '';
                    document.body.appendChild(frame);
                    
                    document.body.style.margin = '0';
                    document.body.style.padding = '0';
                    document.body.style.overflow = 'hidden';
                    document.body.style.backgroundColor = '#000';
                    
                    frame.style.position = 'fixed';
                    frame.style.top = '0';
                    frame.style.left = '0';
                    frame.style.width = '100vw';
                    frame.style.height = '100vh';
                    frame.style.border = 'none';
                    frame.style.zIndex = '999999';
                    
                    if (frame.dataset.src) {
                        frame.src = frame.dataset.src;
                    }
                    
                    return;
                }
            }
        }, 500);
    }
})();
"""

/**
 * CSS injected to turn full webpages (like Lucifer Donghua / DonghuaStream)
 * into fullscreen video players by hiding headers/footers and forcing the player container to fill the screen.
 */
private const val FULLSCREEN_CSS_JS = """
(function() {
    var host = window.location.hostname;
    // Don't apply to known embed providers like multiembed, vidsrc, etc.
    if (!host.includes('luciferdonghua') && !host.includes('donghuastream')) {
        return;
    }
    
    var style = document.createElement('style');
    style.innerHTML = `
        header, footer, .sidebar, #sidebar, .site-header, .site-footer, .widget-area, .comments-area {
            display: none !important;
        }
        .player-area, .video-content, #player, .video-player, #playervideo, .video-info, .epcontent {
            position: fixed !important;
            top: 0 !important;
            left: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
            z-index: 999999 !important;
            background: black !important;
            margin: 0 !important;
            padding: 0 !important;
        }
        body {
            background: black !important;
        }
    `;
    document.head.appendChild(style);
})();
"""
