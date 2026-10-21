const notifications = [
  {
    id: 1,
    product: 'jira',
    icon: 'J',
    source: 'JIRA · DEMO-284',
    title: '결제 내역 화면이 나에게 할당됐어요',
    preview: '수용 기준 3개 · 마감 오늘',
    time: '2m',
    priority: true,
    read: false,
  },
  {
    id: 2,
    product: 'gitlab',
    icon: 'GL',
    source: 'GITLAB · EXAMPLE-WEB',
    title: '샘플 리뷰어님이 MR !842 리뷰를 요청했어요',
    preview: 'refactor: split reservation query hooks',
    time: '8m',
    priority: true,
    read: false,
  },
  {
    id: 4,
    product: 'confluence',
    icon: 'C',
    source: 'CONFLUENCE · OFFICE',
    title: '프로젝트 설치 가이드가 업데이트됐어요',
    preview: 'pnpm 9.15.9 및 Nexus 인증 절차 추가',
    time: '32m',
    priority: false,
    read: false,
  },
  {
    id: 5,
    product: 'jira',
    icon: 'J',
    source: 'JIRA · DEMO-276',
    title: '디자인 QA 댓글 2개가 추가됐어요',
    preview: '모바일 간격 및 빈 상태 카피 확인',
    time: '1h',
    priority: false,
    read: false,
  },
];

const state = {
  filter: 'all',
  query: '',
  priorityOnly: false,
  focusIndex: -1,
};

const list = document.querySelector('#notificationList');
const visibleCount = document.querySelector('#visibleCount');
const trayCount = document.querySelector('#trayCount');
const toast = document.querySelector('#toast');

function getVisibleNotifications() {
  return notifications.filter((notification) => {
    const matchesProduct = state.filter === 'all' || notification.product === state.filter;
    const searchable = `${notification.title} ${notification.preview} ${notification.source}`.toLowerCase();
    const matchesQuery = searchable.includes(state.query.toLowerCase());
    const matchesPriority = !state.priorityOnly || notification.priority;
    return matchesProduct && matchesQuery && matchesPriority;
  });
}

function renderNotifications() {
  const visibleNotifications = getVisibleNotifications();
  const unreadCount = visibleNotifications.filter((item) => !item.read).length;
  const totalUnread = notifications.filter((item) => !item.read).length;

  visibleCount.textContent = unreadCount;
  if (trayCount) trayCount.textContent = totalUnread;
  document.querySelector('[data-filter="all"] span').textContent = totalUnread;

  if (!visibleNotifications.length) {
    list.innerHTML = '<div class="empty-state"><div><span>✓</span>지금 확인할 신호가 없어요.</div></div>';
    return;
  }

  list.innerHTML = visibleNotifications
    .map(
      (notification, index) => `
        <article class="notification ${notification.read ? 'read' : 'unread'} ${state.focusIndex === index ? 'keyboard-focus' : ''}" data-id="${notification.id}" tabindex="0">
          <span class="product-icon ${notification.product}">${notification.icon}</span>
          <span>
            <span class="notification-meta">${notification.source}</span>
            <strong class="notification-title">${notification.title}</strong>
            <span class="notification-preview">${notification.preview}</span>
          </span>
          <time class="notification-time">${notification.time}</time>
        </article>
      `,
    )
    .join('');
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('show');
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => toast.classList.remove('show'), 1800);
}

document.querySelectorAll('.filter').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('.filter').forEach((item) => item.classList.remove('active'));
    button.classList.add('active');
    state.filter = button.dataset.filter;
    state.focusIndex = -1;
    renderNotifications();
  });
});

list.addEventListener('click', (event) => {
  const notificationElement = event.target.closest('.notification');
  if (!notificationElement) return;
  const notification = notifications.find((item) => item.id === Number(notificationElement.dataset.id));
  notification.read = !notification.read;
  renderNotifications();
  showToast(notification.read ? '읽음으로 표시했어요.' : '읽지 않음으로 되돌렸어요.');
});

document.querySelector('#markAllButton').addEventListener('click', () => {
  getVisibleNotifications().forEach((item) => { item.read = true; });
  renderNotifications();
  showToast('보이는 알림을 모두 정리했어요.');
});

const searchRow = document.querySelector('#searchRow');
const searchInput = document.querySelector('#searchInput');
document.querySelector('#searchToggle').addEventListener('click', () => {
  searchRow.hidden = !searchRow.hidden;
  if (!searchRow.hidden) searchInput.focus();
});
searchInput.addEventListener('input', (event) => {
  state.query = event.target.value;
  state.focusIndex = -1;
  renderNotifications();
});

const settingsPanel = document.querySelector('#settingsPanel');
function setSettingsOpen(isOpen) {
  settingsPanel.classList.toggle('open', isOpen);
  settingsPanel.setAttribute('aria-hidden', String(!isOpen));
}
document.querySelector('#settingsToggle').addEventListener('click', () => setSettingsOpen(true));
document.querySelector('#settingsClose').addEventListener('click', () => setSettingsOpen(false));
document.querySelector('#priorityToggle').addEventListener('change', (event) => {
  state.priorityOnly = event.target.checked;
  state.focusIndex = -1;
  renderNotifications();
  showToast(state.priorityOnly ? '중요 신호만 모았어요.' : '모든 신호를 보여드려요.');
});

document.querySelector('#watchButton')?.addEventListener('click', () => {
  document.querySelector('#demo')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  showToast('필터를 누르고 알림을 클릭해 보세요.');
});

if (window.nuuasify) {
  window.nuuasify
    .getRuntime()
    .then(({ appVersion, electronVersion }) => {
      const runtimeVersion = document.querySelector('#runtimeVersion');
      if (runtimeVersion) runtimeVersion.textContent = `v${appVersion} · E${electronVersion}`;
    })
    .catch(() => {
      // Runtime metadata is decorative; the inbox remains usable without it.
    });
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && window.nuuasify) {
    window.nuuasify.hide();
    return;
  }
  if (['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  const visibleNotifications = getVisibleNotifications();
  if (!visibleNotifications.length) return;

  if (event.key.toLowerCase() === 'j') {
    state.focusIndex = Math.min(state.focusIndex + 1, visibleNotifications.length - 1);
  } else if (event.key.toLowerCase() === 'k') {
    state.focusIndex = Math.max(state.focusIndex - 1, 0);
  } else if (event.key.toLowerCase() === 'e' && state.focusIndex >= 0) {
    visibleNotifications[state.focusIndex].read = true;
    showToast('읽음으로 표시했어요.');
  } else {
    return;
  }
  renderNotifications();
  list.querySelector('.keyboard-focus')?.scrollIntoView({ block: 'nearest' });
});

renderNotifications();
