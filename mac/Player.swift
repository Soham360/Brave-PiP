import AppKit

struct Frame: Decodable {
    let type: String
    let jpeg: Data
}

let maxFrameBytes = 512 * 1024

func readExactly(_ count: Int, from input: FileHandle) throws -> Data? {
    var data = Data()
    while data.count < count {
        guard let chunk = try input.read(upToCount: count - data.count), !chunk.isEmpty else {
            return nil
        }
        data.append(chunk)
    }
    return data
}

func readFrame(from input: FileHandle) throws -> Frame? {
    guard let header = try readExactly(4, from: input) else { return nil }
    let length = header.enumerated().reduce(0) { size, byte in
        size | (Int(byte.element) << (8 * byte.offset))
    }
    guard (1...maxFrameBytes).contains(length),
          let payload = try readExactly(length, from: input) else { return nil }
    let frame = try JSONDecoder().decode(Frame.self, from: payload)
    guard frame.type == "frame" else { return nil }
    return frame
}

func send(_ type: String) throws {
    let data = try JSONEncoder().encode(["type": type])
    var size = UInt32(data.count).littleEndian
    var packet = withUnsafeBytes(of: &size) { Data($0) }
    packet.append(data)
    try FileHandle.standardOutput.write(contentsOf: packet)
}

@MainActor
final class Player: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let imageView = NSImageView()
    private let panel = NSPanel(
        contentRect: NSRect(x: 0, y: 0, width: 400, height: 225),
        styleMask: [.titled, .closable, .resizable, .nonactivatingPanel],
        backing: .buffered, defer: false
    )

    func applicationDidFinishLaunching(_ notification: Notification) {
        panel.title = "Brave Space PiP"
        panel.delegate = self
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .canJoinAllApplications, .fullScreenAuxiliary]
        panel.hidesOnDeactivate = false
        panel.minSize = NSSize(width: 200, height: 120)
        panel.backgroundColor = .black
        imageView.imageScaling = .scaleProportionallyUpOrDown
        panel.contentView = imageView
        if let screen = NSScreen.main {
            panel.setFrameOrigin(NSPoint(x: screen.visibleFrame.maxX - panel.frame.width - 24,
                                         y: screen.visibleFrame.minY + 24))
        }

        DispatchQueue.global(qos: .userInitiated).async {
            do {
                try send("ready")
                while let frame = try readFrame(from: .standardInput) {
                    let shown = DispatchQueue.main.sync { self.show(frame) }
                    guard shown else { break }
                    try send("ack")
                }
            } catch {
                FileHandle.standardError.write(Data("Player stream: \(error)\n".utf8))
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    private func show(_ frame: Frame) -> Bool {
        guard let image = NSImage(data: frame.jpeg) else { return false }
        if imageView.image == nil {
            let height = 400 * image.size.height / max(1, image.size.width)
            panel.setContentSize(NSSize(width: 400, height: min(480, max(120, height))))
            panel.orderFrontRegardless()
        }
        imageView.image = image
        return true
    }

    func windowWillClose(_ notification: Notification) {
        NSApp.terminate(nil)
    }
}

func checkProtocol() throws {
    let pipe = Pipe()
    let sample = Data(#"{"type":"frame","jpeg":"AQID"}"#.utf8)
    var length = UInt32(sample.count).littleEndian
    let header = withUnsafeBytes(of: &length) { Data($0) }
    try pipe.fileHandleForWriting.write(contentsOf: header + sample)
    try pipe.fileHandleForWriting.write(contentsOf: Data([0, 0, 16, 0]))
    try pipe.fileHandleForWriting.close()
    let frame = try readFrame(from: pipe.fileHandleForReading)
    let oversizedFrame = try readFrame(from: pipe.fileHandleForReading)
    precondition(frame?.jpeg == Data([1, 2, 3]))
    precondition(oversizedFrame == nil)
    print("Native message framing checks passed.")
}

if CommandLine.arguments == [CommandLine.arguments[0], "--check-protocol"] {
    try checkProtocol()
} else {
    MainActor.assumeIsolated {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let player = Player()
        app.delegate = player
        app.run()
    }
}
