import XCTest
// The Xcode project compiles Shared/ into the FormRec app; Package.swift compiles the same files as FormRecShared.
#if canImport(FormRecShared)
@testable import FormRecShared
#else
@testable import FormRec
#endif

final class PairingLinkTests: XCTestCase {
    func testQRLinkGivesAddressPortAndCode() {
        let link = PairingLink.parse("https://192.168.1.20:8771/phone/#pair=123456")
        XCTAssertEqual(link, PairingLink(host: "192.168.1.20", port: 8771, code: "123456"))
    }

    func testTypedAddressUsesTheDefaultPortAndTheTypedCode() {
        XCTAssertEqual(PairingLink.parse("studio.local", code: "123 456"), PairingLink(host: "studio.local", port: 8771, code: "123456"))
    }

    func testRefusesAMissingOrShortCodeAndPlainHTTP() {
        XCTAssertNil(PairingLink.parse("https://192.168.1.20:8771/phone/"))
        XCTAssertNil(PairingLink.parse("https://192.168.1.20:8771/phone/#pair=12345"))
        XCTAssertNil(PairingLink.parse("http://192.168.1.20:8771/phone/#pair=123456"))
        XCTAssertNil(PairingLink.parse("   "))
    }
}
