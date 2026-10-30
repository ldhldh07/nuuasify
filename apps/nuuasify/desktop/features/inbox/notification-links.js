/** Keep the feed URL intact; derive the inbox destination at presentation/open time. */
export function notificationLinks(notification) {
  const original = { url: notification.url, originalUrl: null, label: "" };
  if (notification.product !== "confluence") return original;
  const event = `${notification.eventType || ""} ${notification.category || ""} ${notification.title || ""}`;
  if (/comment|mention|creat|댓글|멘션|생성|만들었/i.test(event) ||
    !/page[-_:]updat(?:e|ed)\b|페이지를 업데이트했습니다|updated (?:a |the )?page|page updated/i.test(event)) return original;
  let url;
  try { url = new URL(notification.url); } catch { return original; }
  // Explicit comment/section/version destinations must not turn into the latest edit.
  if (url.protocol !== "https:" || url.username || url.password || url.hash ||
    [...url.searchParams.keys()].some(key => /comment|version/i.test(key))) return original;
  if (!/^\/wiki\/spaces\/[^/]+\/pages\/\d+(?:\/.*)?$/.test(url.pathname)) return original;
  url.pathname = url.pathname.replace(/^(\/wiki\/spaces\/[^/]+)\/pages\//, "$1/history/");
  url.search = "";
  return { url: url.href, originalUrl: notification.url, label: "최근 수정 보기: 버전 기록의 현재 최신 버전을 엽니다" };
}
