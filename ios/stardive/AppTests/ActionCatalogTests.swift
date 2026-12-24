import XCTest
import ActionModels
import StardiveProtocol
@testable import Stardive

final class TapHistoryTests: XCTestCase {
    func testPrivateBoundedTapHistory() {
        let log = SessionLog()
        let screen = Observation(jpeg: nil, width: 440, height: 956, elements: [
            ScreenElement(index: 1, kind: "Button", label: "Compose post", x: 375, y: 808, width: 56, height: 56),
            ScreenElement(index: 2, kind: "Key", label: "7", x: 5, y: 500, width: 32, height: 32),
            ScreenElement(index: 3, kind: "Cell", label: "Private content", x: 0, y: 160, width: 440, height: 100),
        ])
        log.recordTap(.type(text: "Secret"), on: screen)
        log.recordTap(.tap(element: 2), on: screen)
        log.recordTap(.tapPoint(x: 12, y: 510), on: screen)
        XCTAssertTrue(log.recentTaps.isEmpty)
        for _ in 0..<20 { log.recordTap(.tap(element: 3), on: screen) }
        log.recordTap(.tap(element: 1), on: screen)
        XCTAssertEqual(log.recentTaps.count, 20)
        XCTAssertTrue(log.recentTaps[0].contains("Compose post #1"))
        XCTAssertTrue(log.recentTaps[0].contains("403, 836"))
        XCTAssertFalse(log.recentTaps.joined().contains("Private content"))
        log.clearTaps()
        XCTAssertTrue(log.recentTaps.isEmpty)
    }
}

final class ActionCatalogTests: XCTestCase {
    func testEffortMetadataDistinguishesNullFromMissingAndMandatory() throws {
        let models = try CatalogModel.decode(Data(#"""
        {"data":[
          {"id":"a/one","architecture":{"input_modalities":["image","text"],"output_modalities":["text"]},"reasoning":{"mandatory":true,"supported_efforts":["high","low","none"],"default_effort":"high"}},
          {"id":"a/two","architecture":{"input_modalities":["image","text"],"output_modalities":["text"]},"reasoning":{"supported_efforts":null}},
          {"id":"a/three","architecture":{"input_modalities":["image","text"],"output_modalities":["text"]},"reasoning":{"mandatory":false}}
        ]}
        """#.utf8))
        XCTAssertEqual(models[0].efforts, ["low", "high"])
        XCTAssertEqual(models[0].defaultEffort, "high")
        XCTAssertEqual(models[1].efforts, ["none", "minimal", "low", "medium", "high", "xhigh", "max"])
        XCTAssertEqual(models[2].efforts, [])
    }

    @MainActor
    func testSavedOverridesAreScopedAndCannotLeakIntoFallback() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let deepSeek = CatalogModel(id: ActionPreset.deepSeek.rawValue, reasoning: ["supported_efforts": ["low", "none"]])
        defaults.set(try JSONEncoder().encode([deepSeek]), forKey: "actionCatalog")
        let catalog = ActionCatalog(defaults: defaults)
        XCTAssertEqual(catalog.routing, .recommended)
        let first = catalog.actionModels(for: .automatic, apiKey: "test")
        XCTAssertEqual(first.primary.configuration.extraBody, ChatCompletionsActionModel.deepSeekFlash(apiKey: "test").configuration.extraBody)
        XCTAssertEqual(first.fallback?.configuration.extraBody, ChatCompletionsActionModel.terraFast(apiKey: "test").configuration.extraBody)
        catalog.setEffort("low", for: .automatic)
        catalog.setProvider("modal/fast", for: .automatic)
        let restored = ActionCatalog(defaults: defaults)
        let models = restored.actionModels(for: .automatic, apiKey: "test")
        XCTAssertEqual(models.primary.configuration.extraBody["reasoning"], ["effort": "low"])
        XCTAssertEqual(models.primary.configuration.extraBody["provider"], ["order": ["modal/fast"], "allow_fallbacks": false])
        XCTAssertEqual(models.fallback?.configuration.extraBody, first.fallback?.configuration.extraBody)
        let manual = ActionChoice.model(deepSeek.id)
        XCTAssertNil(restored.effort(for: manual))
        XCTAssertNil(restored.provider(for: manual))
        XCTAssertNil(restored.actionModels(for: manual, apiKey: "test").fallback)
        restored.setEffort("medium", for: .automatic)
        XCTAssertNil(restored.effort(for: .automatic))
        restored.setProvider(nil, for: .automatic)
        restored.routing = .ultrafast
        let reloaded = ActionCatalog(defaults: defaults)
        XCTAssertNil(reloaded.provider(for: .automatic))
        XCTAssertEqual(reloaded.routing, .ultrafast)
        defaults.set("price", forKey: "actionRouting")
        XCTAssertEqual(ActionCatalog(defaults: defaults).routing, .price)
    }

    func testProviderVariantsKeepTheirExactSlugsAndPricing() throws {
        let endpoints = try ProviderEndpoint.decode(Data(#"""
        {"data":{"endpoints":[
            {"provider_name":"Modal","tag":"modal/fast","service_tier":"priority","pricing":{"prompt":"0.00000025","completion":"0.000001"}},
            {"provider_name":"Modal","tag":"modal"},
            {"provider_name":"Modal","tag":"modal/fast"},
            {"provider_name":"Unknown"}
        ]}}
        """#.utf8))
        XCTAssertEqual(endpoints.map(\.id), ["modal", "modal/fast"])
        XCTAssertEqual(endpoints.last?.rates, "$0.25 in  /  $1 out")
        XCTAssertEqual(endpoints.last?.tier, "priority")
    }

    func testCatalogKeepsOnlyVisionChatModelsAndDeduplicates() throws {
        let data = Data(#"""
        {"data":[
          {"id":"acme/sight","name":"Acme: Sight","architecture":{"input_modalities":["image","text"],"output_modalities":["text"]},"pricing":{"prompt":"0.000000034","completion":"0.000005"}},
          {"id":"acme/sight","architecture":{"input_modalities":["text","image"],"output_modalities":["text"]}},
          {"id":"acme/text","architecture":{"input_modalities":["text"],"output_modalities":["text"]}},
          {"id":"acme/bad","architecture":{"input_modalities":["image","text"],"output_modalities":["image"]}},
          {"id":"acme/sight:batch","architecture":{"input_modalities":["image","text"],"output_modalities":["text"]}},
          {"id":"acme/nochat","architecture":{"input_modalities":["image","text"],"output_modalities":["text"]},"endpoints":["/api/v1/responses"]},
          {"id":"missing-fields"},
          {"id":"other/vision","name":"Partner: View","architecture":{"input_modalities":["image","text"],"output_modalities":["text"]},"pricing":{"prompt":"0","completion":"-1"}}
        ]}
        """#.utf8)
        let models = try CatalogModel.decode(data)
        XCTAssertEqual(models.map(\.id), ["acme/sight", "other/vision"])
        XCTAssertTrue(models[0].matches("ACME"))
        XCTAssertTrue(models[0].matches("sight"))
        XCTAssertTrue(models[1].matches("other"))
        XCTAssertTrue(models[1].matches("partner"))
        XCTAssertFalse(models[1].matches("acme"))
        XCTAssertEqual(models[0].inputPrice, "$0.034")
        XCTAssertEqual(models[0].outputPrice, "$5")
        XCTAssertEqual(models[1].inputPrice, "$0")
        XCTAssertEqual(models[1].outputPrice, "Varies")
    }

    func testLegacyChoicesAndNewSlugs() {
        for (stored, preset) in [("deepSeek", ActionPreset.deepSeek), ("gemini", .gemini), ("opus", .opus), ("terra", .terra)] {
            XCTAssertEqual(ActionChoice(rawValue: stored), .model(preset.rawValue))
        }
        XCTAssertEqual(ActionChoice(rawValue: "acme/vision"), .model("acme/vision"))
        XCTAssertEqual(ActionChoice(rawValue: "automatic"), .automatic)
        XCTAssertNil(ActionChoice(rawValue: ""))
    }
}
