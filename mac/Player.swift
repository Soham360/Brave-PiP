import AppKit

struct Frame: Decodable {
    let type: String
    let jpeg: Data?
    let paused: Bool?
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
    guard frame.type == "frame" || frame.type == "state" else { return nil }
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

final class PlaybackButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class VideoView: NSImageView {
    override var intrinsicContentSize: NSSize {
        NSSize(width: NSView.noIntrinsicMetric, height: NSView.noIntrinsicMetric)
    }
}

final class ResizeGrip: NSView {
    private var start = NSPoint.zero
    private var original = NSRect.zero

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.black.withAlphaComponent(0.55).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 4, yRadius: 4).fill()
        NSColor.white.setStroke()
        let lines = NSBezierPath()
        for inset in [CGFloat(5), 9, 13] {
            lines.move(to: NSPoint(x: inset, y: 4))
            lines.line(to: NSPoint(x: 19, y: 23 - inset))
        }
        lines.lineWidth = 1.5
        lines.stroke()
    }

    override func mouseDown(with event: NSEvent) {
        guard let window else { return }
        start = NSEvent.mouseLocation
        original = window.frame
    }

    override func mouseDragged(with event: NSEvent) {
        guard let window else { return }
        let cursor = NSEvent.mouseLocation
        let width = max(window.minSize.width, original.width + cursor.x - start.x)
        let height = max(window.minSize.height, original.height + start.y - cursor.y)
        window.setFrame(NSRect(x: original.minX, y: original.maxY - height,
                               width: width, height: height), display: true)
    }
}

final class HoverView: NSView {
    var hoverChanged: ((Bool) -> Void)?
    private var area: NSTrackingArea?

    override func updateTrackingAreas() {
        if let area { removeTrackingArea(area) }
        let tracking = NSTrackingArea(rect: .zero,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        addTrackingArea(tracking)
        area = tracking
        super.updateTrackingAreas()
    }

    override func mouseEntered(with event: NSEvent) { hoverChanged?(true) }
    override func mouseExited(with event: NSEvent) { hoverChanged?(false) }
}

@MainActor
final class Player: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let imageView = VideoView()
    private let controlsBar = NSVisualEffectView()
    private var playbackButton: NSButton!
    private var isPaused = false
    private let floatingBehavior: NSWindow.CollectionBehavior = [
        .canJoinAllSpaces, .canJoinAllApplications, .fullScreenAuxiliary
    ]
    private let panel = NSPanel(
        contentRect: NSRect(x: 0, y: 0, width: 400, height: 225),
        styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView, .nonactivatingPanel],
        backing: .buffered, defer: false
    )

    func applicationDidFinishLaunching(_ notification: Notification) {
        panel.title = "Brave Space PiP"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        let green = panel.standardWindowButton(.zoomButton)
        green?.target = self
        green?.action = #selector(toggleFullScreen)
        green?.isEnabled = true
        panel.delegate = self
        panel.level = .floating
        panel.collectionBehavior = floatingBehavior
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
                    if frame.type == "state" {
                        if let paused = frame.paused {
                            DispatchQueue.main.async { self.updatePlaybackButton(paused: paused) }
                        }
                        continue
                    }
                    guard let jpeg = frame.jpeg, let image = NSImage(data: jpeg) else { break }
                    DispatchQueue.main.sync { self.show(image) }
                    try send("ack")
                }
            } catch {
                FileHandle.standardError.write(Data("Player stream: \(error)\n".utf8))
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    private func installControls() {
        let content = HoverView()
        playbackButton = makeButton("pause.fill", label: "Pause", action: #selector(togglePlayback))
        let controls = NSStackView(views: [
            makeButton("gobackward.10", label: "Back 10 seconds", action: #selector(back)),
            playbackButton,
            makeButton("goforward.10", label: "Forward 10 seconds", action: #selector(forward))
        ])
        controls.spacing = 8
        controls.alignment = .centerY
        let bar = controlsBar
        bar.material = .hudWindow
        bar.blendingMode = .withinWindow
        bar.state = .active
        bar.wantsLayer = true
        bar.layer?.cornerRadius = 12
        bar.layer?.masksToBounds = true
        bar.isHidden = true
        let grip = ResizeGrip()
        grip.isHidden = true
        grip.toolTip = "Drag to resize"
        content.hoverChanged = { [weak bar, weak grip, weak content] isInside in
            bar?.isHidden = !isInside
            grip?.isHidden = !isInside || content?.window?.styleMask.contains(.fullScreen) == true
        }

        panel.contentView = content
        content.addSubview(imageView)
        content.addSubview(bar)
        content.addSubview(grip)
        bar.addSubview(controls)
        for view in [imageView, bar, controls, grip] {
            view.translatesAutoresizingMaskIntoConstraints = false
        }
        NSLayoutConstraint.activate([
            imageView.topAnchor.constraint(equalTo: content.topAnchor),
            imageView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            imageView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            imageView.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            grip.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -4),
            grip.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -4),
            grip.widthAnchor.constraint(equalToConstant: 24),
            grip.heightAnchor.constraint(equalToConstant: 24),
            bar.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            bar.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -14),
            controls.leadingAnchor.constraint(equalTo: bar.leadingAnchor, constant: 10),
            controls.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -10),
            controls.topAnchor.constraint(equalTo: bar.topAnchor, constant: 6),
            controls.bottomAnchor.constraint(equalTo: bar.bottomAnchor, constant: -6)
        ])
    }

    private func makeButton(_ icon: String, label: String, action: Selector) -> NSButton {
        let button = PlaybackButton(title: label, target: self, action: action)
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
    @objc private func togglePlayback() { control("toggle") }
    @objc private func forward() { control("forward-10") }

    @objc private func toggleFullScreen() {
        if !panel.styleMask.contains(.fullScreen) {
            panel.collectionBehavior = [.fullScreenPrimary]
            panel.level = .normal
        }
        panel.toggleFullScreen(nil)
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        panel.collectionBehavior = floatingBehavior
        panel.level = .floating
    }

    func windowDidFailToEnterFullScreen(_ window: NSWindow) {
        windowDidExitFullScreen(Notification(name: NSWindow.didExitFullScreenNotification))
    }

    private func updatePlaybackButton(paused: Bool) {
        isPaused = paused
        let label = isPaused ? "Play" : "Pause"
        playbackButton.image = NSImage(systemSymbolName: isPaused ? "play.fill" : "pause.fill",
                                       accessibilityDescription: label)
        playbackButton.toolTip = label
        playbackButton.setAccessibilityLabel(label)
    }

    private func show(_ image: NSImage) {
        if imageView.image == nil {
            let height = 400 * image.size.height / max(1, image.size.width)
            panel.setContentSize(NSSize(width: 400, height: min(480, max(120, height))))
            panel.orderFrontRegardless()
        }
        imageView.image = image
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
