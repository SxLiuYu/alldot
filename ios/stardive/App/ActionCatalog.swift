import ActionModels
import Foundation
import Observation

struct CatalogModel: Codable, Identifiable {
    let id: String
    let name: String
    let provider: String
    let inputPrice: String
    let outputPrice: String
    let efforts: [String]?
    let defaultEffort: String?

    init(id: String, label: String? = nil, prompt: String? = nil, completion: String? = nil,
         reasoning: [String: Any]? = nil) {
        self.id = id
        let parts = label?.components(separatedBy: ": ") ?? []
        let author = String(id.prefix { $0 != "/" })
        provider = parts.count > 1 ? parts[0] : author.capitalized
        let title = parts.count > 1 ? parts.dropFirst().joined(separator: ": ") : label
        name = ActionPreset(rawValue: id)?.title ?? title ?? String(id.dropFirst(author.count + 1))
        inputPrice = Self.price(prompt)
        outputPrice = Self.price(completion)
        // An explicit null means all gateway levels. An omitted field means no effort picker.
        let levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
        let supported = reasoning?["supported_efforts"]
        let listed = supported is NSNull ? levels : (supported as? [String] ?? [])
        let mandatory = reasoning?["mandatory"] as? Bool == true
        efforts = levels.filter { listed.contains($0) && ($0 != "none" || !mandatory) }
        defaultEffort = reasoning?["default_effort"] as? String
    }

    static func price(_ value: String?) -> String {
        guard let value, let price = Double(value), price.isFinite else { return "—" }
        guard price >= 0 else { return String(localized: "Varies") }
        let million = price * 1_000_000
        if million > 0 && million < 0.0001 { return "<$0.0001" }
        return "$" + million.formatted(.number.locale(Locale(identifier: "en_US")).precision(.fractionLength(0...4)))
    }

    func matches(_ query: String) -> Bool {
        query.split(whereSeparator: \.isWhitespace).allSatisfy {
            "\(provider) \(name) \(id)".localizedCaseInsensitiveContains(String($0))
        }
    }

    static func decode(_ data: Data) throws -> [CatalogModel] {
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let rows = json?["data"] as? [[String: Any]] else { throw URLError(.cannotParseResponse) }
        var seen = Set<String>()
        return rows.compactMap { row in
            guard let id = row["id"] as? String, id.contains("/"), !id.hasSuffix(":batch"),
                  let architecture = row["architecture"] as? [String: Any],
                  let inputs = architecture["input_modalities"] as? [String],
                  let outputs = architecture["output_modalities"] as? [String],
                  inputs.contains("image"), inputs.contains("text"), outputs.contains("text") else { return nil }
            if let endpoints = row["endpoints"] as? [String], !endpoints.contains("/api/v1/chat/completions") {
                return nil
            }
            guard seen.insert(id).inserted else { return nil }
            let prices = row["pricing"] as? [String: Any]
            return CatalogModel(id: id, label: row["name"] as? String, prompt: prices?["prompt"] as? String,
                                completion: prices?["completion"] as? String, reasoning: row["reasoning"] as? [String: Any])
        }
    }

    static func fetch() async throws -> [CatalogModel] {
        let url = URL(string: "https://openrouter.ai/api/v1/models")!
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        let models = try decode(data)
        guard !models.isEmpty else { throw URLError(.cannotParseResponse) }
        return models
    }
}

@MainActor @Observable
final class ActionCatalog {
    private let defaults: UserDefaults
    var routing: OpenRouterRouting {
        didSet { defaults.set(routing.rawValue, forKey: "actionRouting") }
    }
    private var efforts: [String: String]
    private var providers: [String: String]
    private(set) var favorites: [String]
    private(set) var models: [CatalogModel]
    private(set) var loading = false
    private(set) var failed = false

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        routing = OpenRouterRouting(rawValue: defaults.string(forKey: "actionRouting") ?? "") ?? .recommended
        efforts = defaults.dictionary(forKey: "actionEfforts") as? [String: String] ?? [:]
        providers = defaults.dictionary(forKey: "actionProviders") as? [String: String] ?? [:]
        favorites = defaults.stringArray(forKey: "favoriteActions") ?? []
        let data = defaults.data(forKey: "actionCatalog") ?? Data()
        models = (try? JSONDecoder().decode([CatalogModel].self, from: data)) ?? []
    }

    func model(_ id: String) -> CatalogModel {
        models.first { $0.id == id } ?? CatalogModel(id: id)
    }

    func effort(for choice: ActionChoice) -> String? {
        guard let value = efforts[choice.rawValue],
              model(choice.primaryID).efforts?.contains(value) == true else { return nil }
        return value
    }

    func setEffort(_ value: String?, for choice: ActionChoice) {
        efforts[choice.rawValue] = value
        defaults.set(efforts, forKey: "actionEfforts")
    }

    func provider(for choice: ActionChoice) -> String? {
        providers[choice.rawValue]
    }

    func setProvider(_ tag: String?, for choice: ActionChoice) {
        providers[choice.rawValue] = tag
        defaults.set(providers, forKey: "actionProviders")
    }

    func actionModels(for choice: ActionChoice, apiKey: String)
        -> (primary: ChatCompletionsActionModel, fallback: ChatCompletionsActionModel?) {
        let primary = ChatCompletionsActionModel.openRouterModel(
            id: choice.primaryID, apiKey: apiKey, routing: routing,
            effort: effort(for: choice), providerTag: provider(for: choice))
        // A DeepSeek endpoint or reasoning level is not a valid override for Terra.
        guard choice == .automatic else { return (primary, nil) }
        return (primary, .openRouterModel(id: ActionPreset.terra.rawValue, apiKey: apiKey, routing: routing))
    }

    func toggleFavorite(_ id: String) {
        if favorites.contains(id) {
            favorites.removeAll { $0 == id }
        } else {
            favorites.insert(id, at: 0)
        }
        defaults.set(favorites, forKey: "favoriteActions")
    }

    func refresh() async {
        guard !loading else { return }
        loading = true
        failed = false
        defer { loading = false }
        do {
            let fresh = try await CatalogModel.fetch()
            try Task.checkCancellation()
            models = fresh
            defaults.set(try JSONEncoder().encode(fresh), forKey: "actionCatalog")
        } catch {
            failed = !Task.isCancelled
        }
    }
}
