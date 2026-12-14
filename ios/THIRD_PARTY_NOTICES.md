# Third-party notices

## EvenDemoApp

Parts of this directory are derived from Even Realities' EvenDemoApp,
https://github.com/even-realities/EvenDemoApp, read at commit
`3899aac2b39ce969582cf6eb96ecb36be3e0e9e6`:

- `G1Kit/Sources/G1Kit/G1Protocol.swift`: UUIDs, command bytes, the 0x4E text
  packet layout, heartbeat, mic and exit packets, touchbar codes, arm-name
  pairing rule, LC3 parameters (from `README.md`, `ios/Runner/*.swift`,
  `ios/Runner/PcmConverter.m` and `lib/**/*.dart`).
- `G1Kit/Sources/G1BLE/G1BluetoothManager.swift`: connection flow modelled on
  `ios/Runner/BluetoothManager.swift`; request/response and left-then-right
  ordering modelled on `lib/ble_manager.dart` and `lib/services/proto.dart`.
- `App/SpeechTranscriber.swift`: the PCM buffer path, adapted from
  `ios/Runner/SpeechStreamRecognizer.swift`.

No EvenDemoApp file is copied verbatim. Its licence:

```
BSD 2-Clause License

Copyright (c) 2024, even-realities

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

A binary distribution of the app must reproduce this notice, for example on an
"Acknowledgements" screen. A personal build installed from Xcode is not
distributed, but add the screen before sharing builds (TestFlight, ad hoc).

## Not included: liblc3

The LC3 decoder in EvenDemoApp (`ios/Runner/lc3/`) is Google's liblc3,
Copyright 2022 Google LLC, Apache License 2.0. It is **not** vendored here. If
you add it (see README, "LC3 decoding"), keep its licence headers and add its
notice to this file.
