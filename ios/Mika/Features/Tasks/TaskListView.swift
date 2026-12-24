import SwiftUI

struct TaskListView: View {
    @State private var statusText = "尚未读取"
    @State private var loading = false
    @State private var errorText: String?

    var body: some View {
        NavigationStack {
            List {
                Section("任务进度") {
                    if loading {
                        ProgressView()
                    }
                    Text(statusText)
                        .textSelection(.enabled)
                        .font(.body)
                }
            }
            .navigationTitle("任务")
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
            .alert("出错了", isPresented: Binding(
                get: { errorText != nil },
                set: { if !$0 { errorText = nil } }
            )) {
                Button("好", role: .cancel) {}
            } message: {
                Text(errorText ?? "")
            }
            .task {
                // 前台每 5 秒刷新；离开视图自动取消。
                while !Task.isCancelled {
                    await refresh()
                    try? await Task.sleep(nanoseconds: 5_000_000_000)
                }
            }
        }
    }

    private func refresh() async {
        do {
            loading = statusText == "尚未读取"
            let api = try ApiClient.fromStorage()
            statusText = try await api.statusText()
            errorText = nil
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            errorText = message
        }
        loading = false
    }
}
