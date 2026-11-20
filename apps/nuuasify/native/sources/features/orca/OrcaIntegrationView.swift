import SwiftUI

struct OrcaIntegrationView: View {
  @ObservedObject var store: OrcaIntegrationStore
  @State private var isHistoryExpanded = false

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Orca 연동").font(.system(size: 11, weight: .semibold))
      Text("새 리뷰 요청과 Jira 할당으로 작업을 준비합니다. GitLab은 저장소의 원격 주소가 일치할 때 연결합니다.")
        .font(.system(size: 10)).foregroundColor(AppTheme.muted)
      VStack(alignment: .leading, spacing: 12) {
        Toggle("Orca 연동 사용", isOn: $store.draft.enabled).toggleStyle(AppToggleStyle())
        Picker("리뷰 요청", selection: $store.draft.reviewAction) {
          ForEach(OrcaAction.allCases, id: \.self) { Text($0.title).tag($0) }
        }
        Picker("Jira 할당", selection: $store.draft.assignmentAction) {
          ForEach(OrcaAction.allCases, id: \.self) { Text($0.title).tag($0) }
        }
        Picker("에이전트", selection: $store.draft.agent) {
          ForEach(OrcaAgent.allCases, id: \.self) { Text($0.title).tag($0) }
        }
        Text("에이전트 시작을 선택하면 해당 알림으로 작업 에이전트도 실행합니다. 설정을 저장한 뒤 새로 도착하는 알림부터 적용합니다.")
          .font(.system(size: 9)).foregroundColor(AppTheme.muted)
        Text("Jira는 제목 규칙을 우선 적용합니다. 규칙이 없으면 연결된 MR에서 저장소 하나를 확인하고, MR이 없으면 프로젝트 기본 연결을 사용합니다.")
          .font(.system(size: 9)).foregroundColor(AppTheme.muted)
          .fixedSize(horizontal: false, vertical: true)
        ForEach($store.draft.jiraRoutes) { $route in
          VStack(alignment: .leading, spacing: 7) {
            HStack {
              TextField("Jira 호스트 (예: example.atlassian.net)", text: $route.host)
                .textFieldStyle(AppFieldStyle())
                .accessibilityLabel("Jira 호스트")
              Button("삭제") { store.removeRoute(route.id) }.buttonStyle(AppButtonStyle(.text))
            }
            TextField("프로젝트 키", text: $route.project).textFieldStyle(AppFieldStyle())
              .accessibilityLabel("Jira 프로젝트 키")
            TextField("티켓 제목 접두어 (선택)", text: $route.titlePrefix).textFieldStyle(AppFieldStyle())
              .accessibilityLabel("티켓 제목 접두어")
            Text("비우면 프로젝트 기본 연결로 사용해요. 여러 접두어가 맞으면 가장 긴 규칙을 먼저 적용합니다.")
              .font(.system(size: 9)).foregroundColor(AppTheme.muted)
            Picker("연결할 저장소", selection: $route.repoId) {
              Text("저장소 선택").tag("")
              if !route.repoId.isEmpty && !store.repositories.contains(where: { $0.id == route.repoId }) {
                Text("확인되지 않은 저장소: " + route.repoId).tag(route.repoId)
              }
              ForEach(store.repositories) { repository in
                Text(repository.name + " (" + repository.path + ")").tag(repository.id)
              }
            }
          }.padding(9).background(AppTheme.surface).cornerRadius(6)
        }
        Button("Jira 프로젝트 연결 추가") { store.addRoute() }.buttonStyle(AppButtonStyle(.text))
      }.disabled(store.isSaving || store.state == nil)
      HStack {
        Button(store.isDiscovering ? "저장소 확인 중…" : "Orca 저장소 확인") {
          Task { await store.discover() }
        }.buttonStyle(AppButtonStyle(.secondary)).disabled(store.isDiscovering)
        Button(store.isSaving ? "저장 중…" : "연동 설정 저장") { Task { await store.save() } }
          .buttonStyle(AppButtonStyle(.secondary)).disabled(!store.canSave)
        Button("변경 취소") { store.resetDraft() }.buttonStyle(AppButtonStyle(.text))
          .disabled(!store.hasChanges || store.isSaving)
      }
      if let validation = store.validationMessage {
        Text(validation).font(.system(size: 9)).foregroundColor(AppTheme.muted)
      }
      if !store.connectionError.isEmpty {
        Text(store.connectionError).font(.system(size: 10)).foregroundColor(AppTheme.text)
          .textSelection(.enabled)
      }
      if store.state != nil {
        Text(store.repositories.isEmpty ? "저장소를 아직 확인하지 않았어요." : "확인된 저장소 \(store.repositories.count)개")
          .font(.system(size: 9)).foregroundColor(AppTheme.muted)
      }
      if !store.jobs.isEmpty {
        DisclosureGroup(isExpanded: $isHistoryExpanded) {
          VStack(alignment: .leading, spacing: 12) {
            ForEach(store.recentJobs) { job in
              OrcaJobRow(job: job, isRetrying: store.isRetrying(job.id)) {
                Task { await store.retry(job.id) }
              }
            }
            if store.additionalJobCount > 0 {
              Text("이전 작업 \(store.additionalJobCount)개가 더 있어요. CLI에서 전체 작업을 확인할 수 있습니다.")
                .font(.system(size: 9)).foregroundColor(AppTheme.muted)
            }
          }.padding(.top, 8)
        } label: {
          Text("최근 자동화 작업 \(store.jobs.count)개")
            .font(.system(size: 11, weight: .semibold)).frame(minHeight: 24)
        }.accentColor(AppTheme.text).padding(.top, 8)
      }
    }.font(.system(size: 11)).frame(maxWidth: .infinity, alignment: .leading)
  }
}

private struct OrcaJobRow: View {
  let job: OrcaJob
  let isRetrying: Bool
  let retry: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .top) {
        Text(job.reference + " " + job.title).lineLimit(2)
        Spacer()
        Text(job.status.title).foregroundColor(AppTheme.muted)
      }
      if !job.message.isEmpty { Text(job.message).textSelection(.enabled) }
      if !job.worktreePath.isEmpty {
        Text(job.worktreePath).foregroundColor(AppTheme.muted).textSelection(.enabled)
      }
      if job.status == .uncertain {
        Text("중복 실행을 막기 위해 재시도하지 않습니다. Orca에서 워크트리와 에이전트의 실제 실행 상태를 확인하세요.")
          .foregroundColor(AppTheme.muted)
      }
      if job.canRetry {
        Button(isRetrying ? "재시도 중…" : "재시도", action: retry)
          .buttonStyle(AppButtonStyle(.text)).disabled(isRetrying)
      }
      Divider()
    }.font(.system(size: 10))
  }
}
