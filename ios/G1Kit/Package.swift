// swift-tools-version:5.9
// Swift 5 language mode on purpose: the BLE and relay classes are main-thread
// confined by convention, not by actor annotations, so Swift 6 strict
// concurrency checking would reject them.
import PackageDescription

let package = Package(
    name: "G1Kit",
    platforms: [
        .iOS(.v17),
        // macOS only so `swift test` can run the pure-logic tests on a Mac
        // without a simulator. The app itself is iOS only.
        .macOS(.v14),
    ],
    products: [
        .library(name: "G1Kit", targets: ["G1Kit"]),
        .library(name: "G1BLE", targets: ["G1BLE"]),
    ],
    targets: [
        // Pure logic: packets, parsing, text layout, relay models and client,
        // session store, glasses interaction state machine. No CoreBluetooth.
        .target(name: "G1Kit"),
        // CoreBluetooth manager for the two arms.
        .target(name: "G1BLE", dependencies: ["G1Kit"]),
        .testTarget(name: "G1KitTests", dependencies: ["G1Kit"]),
    ]
)
