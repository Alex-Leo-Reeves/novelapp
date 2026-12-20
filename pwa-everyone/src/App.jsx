import React, { useState, useEffect, useCallback } from "react";
import Header from "./components/Header";
import BottomNav from "./components/BottomNav";
import Player from "./components/Player";
import Reader from "./components/Reader";
import Home from "./pages/Home";
import MediaDetail from "./pages/MediaDetail";
import Favorites from "./pages/Favorites";
import AccountGate, { readToken, saveToken } from "./components/AccountGate";
import "./index.css";

import ErrorBoundary from "./components/ErrorBoundary";
import { getFavorites, setFavorites } from "./data/account";

export default function App() {
  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [deviceType, setDeviceType] = useState(detectDeviceType);
  useEffect(() => {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/watch/service-worker.js", { scope: "/watch/" }).catch(() => {});
    const token = readToken();
    if (!token) { setAuthReady(true); return; }
    fetch("/api/auth/me", { headers: { Authorization: `Bearer ${token}` } })
      .then(async (response) => { if (!response.ok) throw new Error("Session expired"); const data = await response.json(); setUser(data.user); })
      .catch(() => { localStorage.removeItem("novelapp_token"); })
      .finally(() => setAuthReady(true));
  }, []);

  useEffect(() => {
    document.documentElement.dataset.device = deviceType;
    const onResize = () => setDeviceType(detectDeviceType());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [deviceType]);

  useEffect(() => {
    if (deviceType !== "tv") return undefined;
    const onRemoteKey = (event) => {
      if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
      const current = document.activeElement?.getBoundingClientRect();
      const candidates = [...document.querySelectorAll("button:not(:disabled),a[href],[tabindex='0']")]
        .filter((element) => element.getClientRects().length && element !== document.activeElement);
      if (!candidates.length) return;
      const direction = event.key.slice(5).toLowerCase();
      const ranked = candidates.map((element) => {
        const rect = element.getBoundingClientRect();
        const dx = rect.left + rect.width / 2 - (current ? current.left + current.width / 2 : window.innerWidth / 2);
        const dy = rect.top + rect.height / 2 - (current ? current.top + current.height / 2 : window.innerHeight / 2);
        const forward = direction === "right" ? dx : direction === "left" ? -dx : direction === "down" ? dy : -dy;
        const cross = direction === "left" || direction === "right" ? Math.abs(dy) : Math.abs(dx);
        return { element, forward, score: Math.hypot(dx, dy) + cross * 0.35 };
      }).filter((item) => item.forward > 0).sort((a, b) => a.score - b.score);
      if (!ranked.length && !current) candidates[0].focus();
      else if (ranked.length) ranked[0].element.focus();
      if (ranked.length || !current) event.preventDefault();
    };
    document.addEventListener("keydown", onRemoteKey);
    return () => document.removeEventListener("keydown", onRemoteKey);
  }, [deviceType]);

  useEffect(() => {
    if (!user) return;
    fetch("/api/user/state", { headers: { Authorization: `Bearer ${readToken()}` } })
      .then(async (response) => { if (!response.ok) return; const data = await response.json(); if (Array.isArray(data.state?.favorites) && data.state.favorites.length) setFavorites(data.state.favorites); else if (getFavorites().length) setFavorites(getFavorites()); })
      .catch(() => {});
  }, [user]);

  const [route, setRoute] = useState(() => parseRoute(window.location.pathname));
  const [player, setPlayer] = useState({ open: false, media: null, episode: null });
  const [reader, setReader] = useState({ open: false, media: null, chapter: null, chapters: [] });

  // Multi-tier backward button & swipe-back protection:
  // Never suddenly jump to home when user presses back from Player, Reader, or Detail!
  useEffect(() => {
    const handlePopState = () => {
      // 1. If video player is open, back closes player and leaves detail screen intact!
      if (player.open) {
        setPlayer({ open: false, media: null, episode: null });
        return;
      }

      // 2. If novel/manga reader is open, back closes reader and leaves detail screen intact!
      if (reader.open) {
        setReader({ open: false, media: null, chapter: null, chapters: [] });
        return;
      }

      // 3. Otherwise update the route
      const nextRoute = parseRoute(window.location.pathname);
      setRoute(nextRoute);
    };

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [player.open, reader.open]);

  const navigate = useCallback((path, state = {}) => {
    const fullPath = path.startsWith("/watch") ? path : `/watch${path.startsWith("/") ? path : `/${path}`}`;
    window.history.pushState(state, "", fullPath);
    setRoute(parseRoute(fullPath, state));
  }, []);

  const openMediaDetail = useCallback((mediaOrId, encodedId, category) => {
    const media = typeof mediaOrId === "object" ? mediaOrId : null;
    const enc = typeof mediaOrId === "object" ? encodedId : mediaOrId;
    navigate(`/media/${enc}`, { fromPath: route.path || "/", media, category });
  }, [navigate, route.path]);

  const openPlayer = useCallback((media, episode) => {
    setPlayer({ open: true, media, episode });
    const epNum = episode ? episode.number || 1 : 1;
    // Push player state so browser/swipe back closes player instead of leaving app
    window.history.pushState(
      { screen: "player", mediaId: media.id, epNum },
      "",
      `/watch/play/${encodeURIComponent(media.id || "stream")}/${epNum}`
    );
  }, []);

  const closePlayer = useCallback(() => {
    setPlayer({ open: false, media: null, episode: null });
    if (window.location.pathname.includes("/play/")) {
      window.history.back();
    }
  }, []);

  const openReader = useCallback((media, chapter, chapters = []) => {
    setReader({ open: true, media, chapter, chapters });
    const chapNum = chapter ? chapter.number || 1 : 1;
    window.history.pushState(
      { screen: "reader", mediaId: media.id, chapNum },
      "",
      `/watch/read/${encodeURIComponent(media.id || "reading")}/${chapNum}`
    );
  }, []);

  const closeReader = useCallback(() => {
    setReader({ open: false, media: null, chapter: null, chapters: [] });
    if (window.location.pathname.includes("/read/")) {
      window.history.back();
    }
  }, []);

  const isMediaDetail = route.path === "/media";
  const isFavorites = route.path === "/favorites";

  // Compute active type for Home view:
  const activeHomeType = route.type ||
    (route.path === "/novels" ? "novels" :
     route.path === "/manga" ? "manga" :
     "all");

  if (!authReady) return <div className="auth-loading">Loading your library…</div>;
  if (!user) return <AccountGate onSignedIn={setUser} />;

  return (
    <ErrorBoundary>
      <div className={`app-shell device-${deviceType}`}>
        {/* Header bar */}
        <Header route={route} navigate={navigate} user={user} onSignOut={async () => { const token = readToken(); try { await fetch("/api/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${token}` } }); } finally { saveToken(""); localStorage.removeItem("novelapp_token"); setUser(null); } }} />

        {/* Main Screen View */}
        {isMediaDetail ? (
          <MediaDetail
            route={route}
            navigate={navigate}
            onOpenPlayer={openPlayer}
            onOpenReader={openReader}
          />
        ) : isFavorites ? (
          <Favorites onSelectMedia={openMediaDetail} />
        ) : (
          <Home
            route={{
              ...route,
              type: activeHomeType,
            }}
            onSelectMedia={openMediaDetail}
            onNavigateTab={navigate}
          />
        )}

        {/* Fixed Bottom Navigation (hidden when in MediaDetail for clean screen) */}
        {!isMediaDetail && <BottomNav route={route} navigate={navigate} />}

        {/* Video Player Modal Overlay */}
        {player.open && (
          <Player
            media={player.media}
            episode={player.episode}
            onBack={closePlayer}
          />
        )}

        {/* Novel & Manga Reader Modal Overlay */}
        {reader.open && (
          <Reader
            media={reader.media}
            chapter={reader.chapter}
            chapters={reader.chapters}
            onBack={closeReader}
            onSelectChapter={(nextChap) => {
              setReader((prev) => ({ ...prev, chapter: nextChap }));
            }}
          />
        )}
      </div>
    </ErrorBoundary>
  );
}

function detectDeviceType() {
  const ua = navigator.userAgent || "";
  const tvUa = /smart-tv|smarttv|hbbtv|tizen|web0s|webos|googletv|android.*tv|aftb|aftt|roku|bravia|netcast/i.test(ua);
  const largeAndroidTv = /android/i.test(ua) && window.innerWidth >= 1200 && navigator.maxTouchPoints === 0;
  if (tvUa || largeAndroidTv) return "tv";
  const touch = navigator.maxTouchPoints > 0 || window.matchMedia?.("(pointer: coarse)").matches;
  if (/iphone|ipod|ipad|android.*mobile|windows phone/i.test(ua) || (touch && window.innerWidth < 1024)) return "mobile";
  return "desktop";
}

function parseRoute(pathname, extraState = {}) {
  const base = "/watch";
  let p = pathname.startsWith(base) ? pathname.slice(base.length) : pathname;
  if (!p || p === "/" || p === "") return { path: "/", type: "all", ...extraState };
  if (p === "/favorites" || p === "/fav") return { path: "/favorites", ...extraState };
  if (p === "/novels") return { path: "/novels", type: "novels", ...extraState };
  if (p === "/manga") return { path: "/manga", type: "manga", ...extraState };
  if (p === "/search") return { path: "/search", type: "all", ...extraState };
  if (p.startsWith("/media/")) {
    const parts = p.split("/").filter(Boolean);
    return { path: "/media", id: parts[1] || "", ...extraState };
  }
  if (p.startsWith("/play/")) {
    const parts = p.split("/").filter(Boolean);
    return { path: "/play", mediaId: parts[1], epNum: parts[2] || "1", ...extraState };
  }
  if (p.startsWith("/read/")) {
    const parts = p.split("/").filter(Boolean);
    return { path: "/read", mediaId: parts[1], chapNum: parts[2] || "1", ...extraState };
  }
  return { path: "/", type: "all", ...extraState };
}
