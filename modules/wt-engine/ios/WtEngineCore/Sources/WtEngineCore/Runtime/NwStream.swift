// One TCP (or TLS) connection of Network.framework.
#if canImport(Network)
  import Foundation
  import Network

  public final class NwStream: ByteStream {
    private let connection: NWConnection
    private let queue: DispatchQueue
    private var opened: ((Bool) -> Void)?

    public init(_ connection: NWConnection, _ queue: DispatchQueue) {
      self.connection = connection
      self.queue = queue
    }

    public func open(_ done: @escaping (Bool) -> Void) {
      opened = done
      connection.stateUpdateHandler = { [weak self] state in
        switch state {
        case .ready: self?.report(true)
        // "waiting" is a refused or unreachable peer. JS dials again with its own back-off.
        case .failed, .waiting, .cancelled: self?.report(false)
        default: break
        }
      }
      connection.start(queue: queue)
    }

    /// After the first answer, errors arrive through `receive` and `send`.
    private func report(_ ok: Bool) {
      guard let done = opened else { return }
      opened = nil
      done(ok)
    }

    public func receive(maxBytes: Int, _ done: @escaping (StreamRead) -> Void) {
      connection.receive(minimumIncompleteLength: 1, maximumLength: maxBytes) { data, _, isComplete, error in
        if let data, !data.isEmpty {
          done(.bytes([UInt8](data)))
        } else if error != nil {
          done(.failed)
        } else {
          done(isComplete ? .eof : .bytes([]))
        }
      }
    }

    public func send(_ bytes: [UInt8], _ done: @escaping (Bool) -> Void) {
      connection.send(content: Data(bytes), completion: .contentProcessed { error in done(error == nil) })
    }

    public func close() {
      opened = nil
      connection.stateUpdateHandler = nil
      connection.cancel()
    }
  }
#endif
