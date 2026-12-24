import Foundation
import SwiftUI

struct ProviderEndpoint: Identifiable {
    let id: String
    let name: String
    let tier: String
    let rates: String

    static func decode(_ data: Data) throws -> [ProviderEndpoint] {
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let model = json?["data"] as? [String: Any],
              let rows = model["endpoints"] as? [[String: Any]] else { throw URLError(.cannotParseResponse) }
        var seen = Set<String>()
        let endpoints: [ProviderEndpoint] = rows.compactMap { row in
            guard let tag = row["tag"] as? String, !tag.isEmpty, seen.insert(tag).inserted,
                  let name = row["provider_name"] as? String else { return nil }
            let prices = row["pricing"] as? [String: Any]
            let input = CatalogModel.price(prices?["prompt"] as? String)
            let output = CatalogModel.price(prices?["completion"] as? String)
            let tier = row["service_tier"] as? String ?? "default"
            return ProviderEndpoint(id: tag, name: name, tier: tier,
                                    rates: String(localized: "\(input) in  /  \(output) out"))
        }
        return endpoints.sorted { $0.id < $1.id }
    }

    static func fetch(for model: String) async throws -> [ProviderEndpoint] {
        let url = URL(string: "https://openrouter.ai/api/v1/models")!
            .appending(path: model).appending(path: "endpoints")
        let (data, response) = try await URLSession.shared.data(for: URLRequest(url: url, timeoutInterval: 12))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try decode(data)
    }
}

struct ProviderPicker: View {
    let catalog: ActionCatalog
    let choice: ActionChoice
    @Environment(\.dismiss) private var dismiss
    @State private var endpoints: [ProviderEndpoint] = []
    @State private var loading = true
    @State private var query = ""

    var body: some View {
        List {
            Section {
                option(nil, title: String(localized: "Use routing preference"), detail: catalog.routing.title)
            } footer: {
                Text("Choosing a provider overrides routing for this model. If it’s unavailable, OpenRouter won’t try another provider. Rates are USD per 1M tokens.")
            }
            if loading {
                ProgressView("Loading providers…")
            } else if endpoints.isEmpty {
                Button("Providers unavailable. Retry") { Task { await load() } }
            } else {
                Section(catalog.model(choice.primaryID).name) {
                    ForEach(endpoints.filter(matches)) { endpoint in
                        option(endpoint.id, title: endpoint.name, detail: "\(endpoint.id)  ·  \(endpoint.rates)",
                               tier: endpoint.tier)
                    }
                }
            }
        }
        .navigationTitle("Provider")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: "Search providers or tiers")
        .task { await load() }
    }

    private func matches(_ endpoint: ProviderEndpoint) -> Bool {
        query.isEmpty || "\(endpoint.name) \(endpoint.id) \(endpoint.tier)".localizedCaseInsensitiveContains(query)
    }

    private func option(_ tag: String?, title: String, detail: String, tier: String = "default") -> some View {
        Button {
            catalog.setProvider(tag, for: choice)
            dismiss()
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(title).fontWeight(.medium)
                        if tier != "default" {
                            Text(tierTitle(tier)).font(.caption).foregroundStyle(.orange)
                        }
                    }
                    Text(detail).font(.caption).monospacedDigit().foregroundStyle(.secondary)
                }
                Spacer()
                if tag == catalog.provider(for: choice) {
                    Image(systemName: "checkmark").foregroundStyle(.tint)
                }
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("provider-route-\(tag ?? "auto")")
    }

    private func tierTitle(_ tier: String) -> String {
        switch tier.lowercased() {
        case "default": return String(localized: "Default")
        case "priority": return String(localized: "Priority")
        case "ultra_fast", "ultrafast": return String(localized: "Ultra Fast")
        default: return tier.capitalized
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        endpoints = (try? await ProviderEndpoint.fetch(for: choice.primaryID)) ?? []
    }
}
