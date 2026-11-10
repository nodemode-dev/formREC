import XCTest
import Foundation
@testable import FormRecShared

final class PinningTests: XCTestCase {
    func testSHA256MatchesTheFIPSTestVectors() {
        func hex(_ data: Data) -> String { PortableSHA256.hash(data).map { String(format: "%02x", $0) }.joined() }
        XCTAssertEqual(hex(Data()), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        XCTAssertEqual(hex(Data("abc".utf8)), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        XCTAssertEqual(hex(Data("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq".utf8)), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1")
        // One million "a": many blocks.
        XCTAssertEqual(hex(Data(repeating: 0x61, count: 1_000_000)), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0")
    }

    func testFingerprintIsUpperCaseHexPairsJoinedByColons() {
        let print = fingerprint(ofDER: Data("abc".utf8))
        XCTAssertEqual(print, "BA:78:16:BF:8F:01:CF:EA:41:41:40:DE:5D:AE:22:23:B0:03:61:A3:96:17:7A:9C:B4:10:FF:61:F2:00:15:AD")
    }

    func testAPinnedClientAcceptsOnlyTheConfirmedCertificate() {
        let pinned = "AA:BB:CC"
        XCTAssertTrue(PinPolicy.accepts(seen: "AA:BB:CC", pinned: pinned))
        XCTAssertTrue(PinPolicy.accepts(seen: "aa:bb:cc", pinned: pinned))
        XCTAssertFalse(PinPolicy.accepts(seen: "AA:BB:CD", pinned: pinned))
        XCTAssertFalse(PinPolicy.accepts(seen: "", pinned: pinned))
        XCTAssertFalse(PinPolicy.accepts(seen: "AA:BB:CC:DD", pinned: pinned))
    }

    func testNoPinMeansTheOneObservingRequest() {
        XCTAssertTrue(PinPolicy.accepts(seen: "AA:BB:CC", pinned: nil))
    }
}
