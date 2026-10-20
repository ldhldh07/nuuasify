export function demoSnapshot(settings) {
  const now = Date.now();
  const entries = [
    [
      "jira",
      "DEMO-284 · 결제 내역 화면을 확인해 주세요",
      "샘플 작성자님이 나에게 이슈를 할당했어요",
      2,
    ],
    [
      "jira",
      "DEMO-276 · 디자인 QA에 댓글이 달렸어요",
      "샘플 디자이너 · 모바일 간격 및 빈 상태",
      14,
    ],
    [
      "confluence",
      "프로젝트 설치 가이드가 업데이트됐어요",
      "Office / Frontend · pnpm과 Nexus 설정",
      26,
    ],
    [
      "gitlab",
      "예약 조회 API 리팩터링 리뷰 요청",
      "example-admin-front · Merge request !842",
      8,
    ],
    [
      "gitlab",
      "디자인 시스템 버튼 컴포넌트가 수정됐어요",
      "example-design-system · Merge request !116",
      32,
    ],
  ];
  return {
    accounts: [
      {
        id: "demo-atlassian",
        name: "Demo · Atlassian",
        provider: "atlassian",
      },
      { id: "demo-gitlab", name: "Demo · GitLab", provider: "gitlab" },
    ],
    notifications: entries.map(
      ([product, title, description, minutes], index) => ({
        id: `demo-${index}`,
        accountId: `demo-${["jira", "confluence"].includes(product) ? "atlassian" : product}`,
        product,
        title,
        description,
        timestamp: new Date(now - minutes * 60000).toISOString(),
        read: false,
        url: product === "jira" ? `https://team.example.invalid/browse/${title.match(/DEMO-\d+/)?.[0]}` : "",
      }),
    ),
    work: {
      loaded: true, online: true,
      accounts: [{ accountId: "demo-atlassian", provider: "atlassian", lastSyncAt: now, issues: [
        { key: "DEMO-284", title: "결제 내역 화면 확인", url: "https://team.example.invalid/browse/DEMO-284", status: "진행 중", statusCategory: "indeterminate", assignee: "Demo", assignedToMe: true, updatedAt: new Date(now).toISOString(), links: [] },
        { key: "DEMO-276", title: "디자인 QA 반영", url: "https://team.example.invalid/browse/DEMO-276", status: "검토 중", statusCategory: "indeterminate", assignee: "샘플 디자이너", assignedToMe: false, updatedAt: new Date(now).toISOString(), links: [] },
      ] }, { accountId: "demo-gitlab", provider: "gitlab", lastSyncAt: now, mergeRequests: [
        { id: "demo-mr", accountId: "demo-gitlab", iid: 42, project: "example-web", title: "[DEMO-276] 디자인 QA", linkedKeys: ["DEMO-276"], reviewerAssigned: true, reviewState: "unreviewed", pipelineStatus: "success", url: "https://git.example.invalid/team/web/-/merge_requests/42" },
      ] }],
    },
    settings: { ...settings },
    online: true,
  };
}
