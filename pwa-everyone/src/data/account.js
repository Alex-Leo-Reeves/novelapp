export const FAVORITES_KEY = "storyhouse_favorites";
export function getFavorites() { try { return JSON.parse(localStorage.getItem(FAVORITES_KEY) || "[]"); } catch { return []; } }
export function setFavorites(favorites) {
  localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
  const token = localStorage.getItem("novelapp_token");
  if (token) fetch("/api/user/state", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ favorites }) }).catch(() => {});
}
export function toggleFavorite(media) {
  const current = getFavorites();
  const exists = current.some(item => item.id === media.id || item.title === media.title);
  const updated = exists ? current.filter(item => item.id !== media.id && item.title !== media.title) : [...current, media].slice(-250);
  setFavorites(updated);
  return !exists;
}
