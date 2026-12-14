import Foundation

/// `WS /v1/device` with reconnect and backoff.
///
/// Main-thread confined: the URLSession delegate queue is `.main` and every
/// callback hops to the main queue. Call `invalidate()` when replacing it, because
/// URLSession keeps a strong reference to its delegate.
///
/// iOS suspends the app in the background and the socket dies with it; the app
/// reconnects and catches up over REST when it returns to the foreground.
public final class RelayWebSocket: NSObject, URLSessionWebSocketDelegate {
    public enum Status: Equatable {
        case stopped
        case connecting
        case connected
        case retrying(inSeconds: Int)
        /// The relay refused the token. No automatic retry.
        case unauthorized
    }

    public var onMessage: ((RelayToDevice) -> Void)?
    public var onStatus: ((Status) -> Void)?
    public private(set) var status: Status = .stopped {
        didSet { if status != oldValue { onStatus?(status) } }
    }

    private let endpoint: RelayEndpoint
    private var urlSession: URLSession!
    private var task: URLSessionWebSocketTask?
    private var wanted = false
    private var retryDelay: TimeInterval = 1
    private var retryWork: DispatchWorkItem?
    private var pingTimer: Timer?
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    public init(endpoint: RelayEndpoint) {
        self.endpoint = endpoint
        super.init()
        urlSession = URLSession(configuration: .default, delegate: self, delegateQueue: .main)
    }

    public func start() {
        wanted = true
        if task == nil { connect() }
    }

    public func stop() {
        wanted = false
        retryWork?.cancel()
        retryWork = nil
        pingTimer?.invalidate()
        pingTimer = nil
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        status = .stopped
    }

    /// Stops and releases the URLSession. The object is unusable afterwards.
    public func invalidate() {
        stop()
        urlSession.invalidateAndCancel()
    }

    /// Reconnect now if not connected (e.g. on returning to the foreground).
    public func reconnectIfNeeded() {
        guard wanted, status != .connected else { return }
        retryWork?.cancel()
        retryDelay = 1
        task?.cancel()
        task = nil
        connect()
    }

    public func send(_ message: DeviceToRelay) {
        guard let task, let data = try? encoder.encode(message), let text = String(data: data, encoding: .utf8) else { return }
        task.send(.string(text)) { _ in }
    }

    // MARK: - Internals

    private func connect() {
        guard wanted, let url = endpoint.webSocketURL() else { return }
        status = .connecting
        var request = URLRequest(url: url)
        request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        let t = urlSession.webSocketTask(with: request)
        task = t
        t.resume()
        receive(on: t)
    }

    private func receive(on t: URLSessionWebSocketTask) {
        t.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self, t === self.task else { return }
                switch result {
                case .success(let message):
                    self.handle(message)
                    self.receive(on: t)
                case .failure:
                    self.failed(t)
                }
            }
        }
    }

    private func handle(_ message: URLSessionWebSocketTask.Message) {
        let data: Data?
        switch message {
        case .string(let s): data = s.data(using: .utf8)
        case .data(let d): data = d
        @unknown default: data = nil
        }
        guard let data, let decoded = try? decoder.decode(RelayToDevice.self, from: data) else { return }
        onMessage?(decoded)
    }

    private func failed(_ t: URLSessionTask) {
        guard t === task else { return }
        task = nil
        pingTimer?.invalidate()
        pingTimer = nil
        if (t.response as? HTTPURLResponse)?.statusCode == 401 {
            wanted = false
            status = .unauthorized
            return
        }
        guard wanted else { status = .stopped; return }
        let delay = retryDelay
        retryDelay = min(retryDelay * 2, 30)
        status = .retrying(inSeconds: Int(delay))
        let work = DispatchWorkItem { [weak self] in self?.connect() }
        retryWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    // MARK: - URLSessionWebSocketDelegate (delivered on the main queue)

    public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                           didOpenWithProtocol protocol: String?) {
        guard webSocketTask === task else { return }
        status = .connected
        retryDelay = 1
        pingTimer?.invalidate()
        // The protocol defines no application keepalive; WebSocket pings keep NATs
        // and proxies from dropping an idle connection.
        pingTimer = Timer.scheduledTimer(withTimeInterval: 25, repeats: true) { [weak self, weak webSocketTask] _ in
            webSocketTask?.sendPing { error in
                guard error != nil, let webSocketTask else { return }
                DispatchQueue.main.async { self?.failed(webSocketTask) }
            }
        }
    }

    public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                           didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        failed(webSocketTask)
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        failed(task)
    }
}
