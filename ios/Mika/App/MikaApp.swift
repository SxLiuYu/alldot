import SwiftUI

@main
struct MikaApp: App {
    @StateObject private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .onOpenURL { url in
                    model.handleDeepLink(url)
                }
                .onChange(of: scenePhase) { _, newPhase in
                    // 只在前台恢复时立即刷新；后台不保活、不常驻麦克风。
                    if newPhase == .active {
                        Task { await model.checkConnection() }
                    }
                }
        }
    }
}

struct RootView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        Group {
            if model.isConfigured {
                TabView(selection: $model.selectedTab) {
                    ChatView()
                        .tabItem { Label("聊天", systemImage: "bubble.left.and.bubble.right") }
                        .tag(0)
                    TaskListView()
                        .tabItem { Label("任务", systemImage: "list.bullet.clipboard") }
                        .tag(1)
                    ApprovalsView()
                        .tabItem { Label("审批", systemImage: "checkmark.shield") }
                        .tag(2)
                    SettingsView()
                        .tabItem { Label("设置", systemImage: "gear") }
                        .tag(3)
                }
            } else {
                SettingsView()
            }
        }
        .overlay(alignment: .top) {
            if let toast = model.toast {
                Text(toast)
                    .font(.footnote)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(.regularMaterial, in: Capsule())
                    .padding(.top, 8)
                    .task {
                        try? await Task.sleep(nanoseconds: 3_000_000_000)
                        model.toast = nil
                    }
            }
        }
        .task {
            await model.checkConnection()
        }
    }
}
