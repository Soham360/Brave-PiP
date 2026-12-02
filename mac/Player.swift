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

let outputLock = NSLock()

func send(_ type: String) throws {
    let data = try JSONEncoder().encode(["type": type])
    var size = UInt32(data.count).littleEndian
    var packet = withUnsafeBytes(of: &size) { Data($0) }
    packet.append(data)
    try outputLock.withLock {
        try FileHandle.standardOutput.write(contentsOf: packet)
    }
}

@MainActor
final class Player: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let imageView = NSImageView()
    private let controlsHeight: CGFloat = 42
    private let panel = NSPanel(
        contentRect: NSRect(x: 0, y: 0, width: 400, height: 225),
        styleMask: [.titled, .closable, .resizable, .fullSizeContentView, .nonactivatingPanel],
        backing: .buffered, defer: false
    )

    func applicationDidFinishLaunching(_ notification: Notification) {
        panel.title = "Brave Space PiP"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        for button in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
            panel.standardWindowButton(button)?.isHidden = true
        }
        panel.delegate = self
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .canJoinAllApplications, .fullScreenAuxiliary]
        panel.hidesOnDeactivate = false
        panel.minSize = NSSize(width: 200, height: 120)
        panel.backgroundColor = .black
        imageView.imageScaling = .scaleProportionallyUpOrDown
        installControls()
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

    private func installControls() {
        let content = NSView()
        let buttons = [
            makeButton("gobackward.10", label: "Back 10 seconds", action: #selector(back)),
            makeButton("pause.fill", label: "Pause", action: #selector(pause)),
            makeButton("play.fill", label: "Play", action: #selector(play)),
            makeButton("goforward.10", label: "Forward 10 seconds", action: #selector(forward)),
            makeButton("xmark", label: "Close floating player", action: #selector(close))
        ]
        let controls = NSStackView(views: buttons)
        controls.spacing = 6
        controls.alignment = .centerY
        let bar = NSVisualEffectView()
        bar.material = .hudWindow
        bar.blendingMode = .withinWindow
        bar.state = .active

        panel.contentView = content
        content.addSubview(imageView)
        content.addSubview(bar)
        bar.addSubview(controls)
        for view in [imageView, bar, controls] {
            view.translatesAutoresizingMaskIntoConstraints = false
        }
        NSLayoutConstraint.activate([
            imageView.topAnchor.constraint(equalTo: content.topAnchor),
            imageView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            imageView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            imageView.bottomAnchor.constraint(equalTo: bar.topAnchor),
            bar.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            bar.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            bar.heightAnchor.constraint(equalToConstant: controlsHeight),
            controls.centerXAnchor.constraint(equalTo: bar.centerXAnchor),
            controls.centerYAnchor.constraint(equalTo: bar.centerYAnchor)
        ])
    }

    private func makeButton(_ icon: String, label: String, action: Selector) -> NSButton {
        let button = NSButton(title: label, target: self, action: action)
        if let image = NSImage(systemSymbolName: icon, accessibilityDescription: label) {
            button.image = image
            button.imagePosition = .imageOnly
        }
        button.bezelStyle = .texturedRounded
        button.toolTip = label
        button.setAccessibilityLabel(label)
        return button
    }

    private func control(_ command: String) {
        do {
            try send(command)
        } catch {
            NSApp.terminate(nil)
        }
    }

    @objc private func back() { control("back-10") }
    @objc private func pause() { control("pause") }
    @objc private func play() { control("play") }
    @objc private func forward() { control("forward-10") }
    @objc private func close() { panel.close() }

    private func show(_ frame: Frame) -> Bool {
        guard let image = NSImage(data: frame.jpeg) else { return false }
        if imageView.image == nil {
            let height = 400 * image.size.height / max(1, image.size.width)
            panel.setContentSize(NSSize(width: 400, height: min(480, max(120, height)) + controlsHeight))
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
