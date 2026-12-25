import AppIntents

/// 装 App 后，这些短语自动出现在 Siri 与快捷指令的动作列表里。
/// 不依赖 APNs、不依赖付费开发者账号。
struct MikaShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        return [
            AppShortcut(
                intent: AskCharlieIntent(),
                phrases: ["问\(.applicationName)", "让\(.applicationName)回答"],
                shortTitle: "问言出",
                systemImageName: "bubble.left.and.bubble.right"
            ),
            AppShortcut(
                intent: DispatchTaskIntent(),
                phrases: ["让\(.applicationName)办件事", "让\(.applicationName)给电脑派活"],
                shortTitle: "给电脑派活",
                systemImageName: "paperplane"
            ),
            AppShortcut(
                intent: TaskStatusIntent(),
                phrases: ["问\(.applicationName)电脑进度", "让\(.applicationName)查任务进度"],
                shortTitle: "查任务进度",
                systemImageName: "list.bullet.clipboard"
            )
        ]
    }
}
