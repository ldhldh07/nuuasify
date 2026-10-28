import { notificationEventLabel } from "./event-label.js";
import { timeAgo } from "../../shared/format.js";
import { notificationKey } from "../../../domain/notification-bundles.js";
import { notificationLinks } from "./notification-links.js";

/** A client notification card contains display values and action identities, not a server entity. */
export function notificationCard(notification, { isDemo, focusedKey, now }) {
  return {
    kind: "notification", id: notification.id, accountId: notification.accountId, product: notification.product,
    eventLabel: notificationEventLabel(notification), eventType: notification.eventType || "",
    title: notification.title, description: notification.description, ...notificationLinks(notification),
    timestamp: notification.timestamp, timeLabel: timeAgo(notification.timestamp, now), read: notification.read,
    canReopen: isDemo || notification.product !== "gitlab" || !notification.read,
    isFocused: focusedKey === notificationKey(notification),
  };
}

export function notificationBundleCard(bundle, { isDemo, focusedKey, expandedBundles, now }) {
  const isConfluence = bundle.kind === "confluence-bundle";
  const pages = [...new Set(bundle.items.map(item => item.subjectTitle).filter(Boolean))];
  return {
    id: bundle.id, accountId: bundle.accountId, product: bundle.product, kind: "bundle",
    timestamp: bundle.timestamp, timeLabel: timeAgo(bundle.timestamp, now), read: bundle.read, unreadCount: bundle.unreadCount,
    title: isConfluence ? `${bundle.actorName}, 페이지 업데이트 ${bundle.items.length}개` : `${bundle.issueKey}, 댓글 ${bundle.items.length}개`,
    description: isConfluence ? `${bundle.spaceKey}, ${pages.join(", ") || "각 페이지를 펼쳐서 확인하세요"}` : `${bundle.actorName}, ${bundle.subjectTitle || "연속된 댓글 알림"}`,
    tooltip: isConfluence ? "같은 스페이스, 발신자의 연속된 페이지 업데이트를 묶었어요" : "같은 이슈, 발신자의 연속된 댓글을 묶었어요",
    isFocused: focusedKey === notificationKey(bundle), isExpanded: expandedBundles.has(notificationKey(bundle)),
    items: bundle.items.map(item => notificationCard(item, { isDemo, focusedKey, now })),
  };
}
