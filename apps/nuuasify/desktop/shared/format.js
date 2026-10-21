export function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        character
      ],
  );
}
export function timeAgo(timestamp, now = Date.now()) {
  const delta = Math.max(0, now - new Date(timestamp).getTime());
  if (!Number.isFinite(delta)) return "";
  if (delta < 60000) return "방금";
  if (delta < 3600000) return `${Math.floor(delta / 60000)}분`;
  if (delta < 86400000) return `${Math.floor(delta / 3600000)}시간`;
  return `${Math.floor(delta / 86400000)}일`;
}
