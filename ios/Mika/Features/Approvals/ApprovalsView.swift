import SwiftUI

struct ApprovalsView: View {
    @State private var items: [ApprovalItem] = []
    @State private var loading = true
    @State private var errorText: String?
    @State private var busyID: String?
    @State private var confirmTarget: ApprovalItem?

    var body: some View {
        NavigationStack {
            Group {
                if loading && items.isEmpty {
                    ProgressView("正在读取待批…")
                } else if items.isEmpty {
                    ContentUnavailableView(
                        "暂无待审批",
                        systemImage: "checkmark.shield",
                        description: Text(errorText ?? "有新审批时会出现在这里")
                    )
                } else {
                    List(items) { item in
                        row(item)
                    }
                    .listStyle(.insetGrouped)
                }
            }
            .navigationTitle("审批")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await refresh() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                }
            }
            .refreshable {
                await refresh()
            }
            .alert("确认审批", isPresented: Binding(
                get: { confirmTarget != nil },
                set: { if !$0 { confirmTarget = nil } }
            )) {
                Button("同意") {
                    if let target = confirmTarget {
                        Task { await answer(target, with: "agree") }
                    }
                    confirmTarget = nil
                }
                Button("拒绝", role: .destructive) {
                    if let target = confirmTarget {
                        Task { await answer(target, with: "reject") }
                    }
                    confirmTarget = nil
                }
                Button("取消", role: .cancel) {
                    confirmTarget = nil
                }
            } message: {
                Text(confirmTarget?.displaySummary ?? "确认你的答复")
            }
            .task {
                while !Task.isCancelled {
                    await refresh()
                    try? await Task.sleep(nanoseconds: 15_000_000_000)
                }
            }
        }
    }

    private func row(_ item: ApprovalItem) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(item.displayTitle)
                .font(.headline)
            Text(item.displaySummary)
                .font(.subheadline)
                .foregroundStyle(.secondary)
            if let expires = item.resolvedExpiresAt {
                Text("到期：\(expires)")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
            }
            if let id = item.id, !id.isEmpty {
                Text(id)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            HStack {
                Button("同意") {
                    confirmTarget = item
                }
                .buttonStyle(.borderedProminent)
                .disabled(busyID == item.id)
                Button("拒绝", role: .destructive) {
                    confirmTarget = item
                }
                .buttonStyle(.bordered)
                .disabled(busyID == item.id)
                if busyID == item.id {
                    ProgressView()
                }
            }
            .padding(.top, 4)
        }
        .padding(.vertical, 4)
    }

    private func refresh() async {
        do {
            let api = try ApiClient.fromStorage()
            let rows = try await api.approvals()
            items = rows.filter { !($0.expired ?? false) && !($0.id ?? "").isEmpty }
            errorText = nil
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            errorText = message
        }
        loading = false
    }

    private func answer(_ item: ApprovalItem, with answer: String) async {
        guard let id = item.id else { return }
        busyID = id
        defer { busyID = nil }
        do {
            let api = try ApiClient.fromStorage()
            _ = try await api.answerApproval(id: id, answer: answer)
            await refresh()
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            errorText = message
        }
    }
}
