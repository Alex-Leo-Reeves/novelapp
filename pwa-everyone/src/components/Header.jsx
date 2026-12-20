import React, { useState } from "react";

export default function Header({ route, navigate, user, onSignOut }) {
  const [menu, setMenu] = useState(false);
  const [billing, setBilling] = useState(null);
  const [message, setMessage] = useState("");
  async function upgrade() {
    setMessage("Opening secure checkout…");
    try {
      const token = localStorage.getItem("novelapp_token");
      const response = await fetch("/api/billing/checkout", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ planId: "premium" }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Checkout unavailable");
      if (data.alreadyPremium) { setMessage("Your membership is active."); return; }
      if (data.link) window.location.assign(data.link);
      else setMessage("Checkout link could not be opened. Please try again.");
    } catch (error) { setMessage(error.message); }
  }
  async function openAccount() {
    setMenu(!menu);
    if (!billing) {
      try { const res = await fetch("/api/billing/status", { headers: { Authorization: `Bearer ${localStorage.getItem("novelapp_token")}` } }); const data = await res.json(); if (res.ok) setBilling(data); } catch (_) {}
    }
  }
  return <header className="app-header">
    <button className="brand-wrapper" onClick={() => navigate("/")} aria-label="Storyhouse home"><span className="brand-mark">s<span>·</span></span><span className="brand-titles"><strong className="header-title">storyhouse</strong><span className="header-subtitle">Stories for every kind of day</span></span></button>
    <div className="header-actions"><button className="saved-link" onClick={() => navigate("/favorites")}>Saved</button><button className="account-button" onClick={openAccount}><span className="avatar">{(user?.username || user?.email || "S").slice(0,1).toUpperCase()}</span><span className="account-name">{user?.username || "My account"}</span><span>⌄</span></button></div>
    {menu && <div className="account-menu"><p className="menu-email">{user?.email}</p><p className="membership">{billing?.plan?.label || user?.plan || "Free account"}</p><button className="upgrade-button" onClick={upgrade}>Explore membership <span>↗</span></button>{message && <p className="menu-message">{message}</p>}<button className="logout-button" onClick={onSignOut}>Sign out</button></div>}
  </header>;
}
