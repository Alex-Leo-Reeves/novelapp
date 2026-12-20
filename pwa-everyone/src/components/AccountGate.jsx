import React, { useState } from "react";

async function request(path, token, body) {
  const response = await fetch(path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "Please try again.");
  return payload;
}

export function readToken() { return localStorage.getItem("novelapp_token") || ""; }
export function saveToken(token) { if (token) localStorage.setItem("novelapp_token", token); }

export default function AccountGate({ onSignedIn }) {
  const [mode, setMode] = useState("login");
  const [form, setForm] = useState({ email: "", password: "", username: "", recoverySecret: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault(); setError(""); setBusy(true);
    try {
      const result = await request(`/api/auth/${mode === "signup" ? "register" : "login"}`, "", form);
      saveToken(result.token); onSignedIn(result.user);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  return <main className="account-gate"><div className="auth-card"><a className="auth-brand" href="/watch/">storyhouse<span>·</span></a><p className="eyebrow">YOUR NEXT FAVOURITE STARTS HERE</p><h1>{mode === "signup" ? "Make it yours." : "Welcome back."}</h1><p className="auth-copy">One account for your reading list, watch history and membership.</p><form onSubmit={submit}>
    {mode === "signup" && <label>Display name<input required minLength="2" autoComplete="nickname" value={form.username} onChange={e => setForm({ ...form, username: e.target.value })} /></label>}
    <label>Email address<input required type="email" autoComplete="email" value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} /></label>
    <label>Password<input required minLength="6" type="password" autoComplete={mode === "signup" ? "new-password" : "current-password"} value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} /></label>
    {mode === "signup" && <label>Recovery phrase <span className="field-help">At least 10 characters. Keep it somewhere safe.</span><input required minLength="10" type="password" autoComplete="off" value={form.recoverySecret} onChange={e => setForm({ ...form, recoverySecret: e.target.value })} /></label>}
    {error && <p className="auth-error" role="alert">{error}</p>}<button className="auth-submit" disabled={busy}>{busy ? "Please wait…" : mode === "signup" ? "Create account" : "Sign in"}<span>↗</span></button>
  </form><p className="auth-switch">{mode === "signup" ? "Already have an account?" : "New here?"} <button onClick={() => { setMode(mode === "signup" ? "login" : "signup"); setError(""); }}>{mode === "signup" ? "Sign in" : "Create an account"}</button></p><p className="auth-foot">Your account and membership are secured by the existing Storyhouse service.</p></div></main>;
}
