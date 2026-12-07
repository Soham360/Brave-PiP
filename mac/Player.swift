import AppKit
import ImageIO
import UniformTypeIdentifiers

// Brave sends two kinds of updates over the local connection. One carries a picture.
// The other tells us whether the video is paused and whether captions are on.
struct Frame: Decodable {
    let type: String
    let jpeg: Data?
    let paused: Bool?
    let captions: Bool?
    let captionsAvailable: Bool?
    let visible: Bool?
}

let maxFrameBytes = 512 * 1024

// The connection can deliver a message in pieces. Keep reading until we have the whole part.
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

// Each message starts with four bytes that say how much data follows.
func readFrame(from input: FileHandle) throws -> Frame? {
    guard let header = try readExactly(4, from: input) else { return nil }
    let length = header.enumerated().reduce(0) { size, byte in
        size | (Int(byte.element) << (8 * byte.offset))
    }
    guard (1...maxFrameBytes).contains(length),
          let payload = try readExactly(length, from: input) else { return nil }
    let frame = try JSONDecoder().decode(Frame.self, from: payload)
    guard frame.type == "frame" || frame.type == "state" || frame.type == "visibility" else { return nil }
    return frame
}

// Check the picture type and size before opening it so a bad frame cannot use too much memory.
func decodeVideoFrame(_ data: Data) -> NSImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          CGImageSourceGetType(source) as String? == UTType.jpeg.identifier,
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int,
          let height = properties[kCGImagePropertyPixelHeight] as? Int,
          (1...960).contains(width), (1...540).contains(height),
          let image = CGImageSourceCreateImageAtIndex(source, 0, [
            kCGImageSourceShouldCacheImmediately: true
          ] as CFDictionary) else { return nil }
    return NSImage(cgImage: image, size: NSSize(width: width, height: height))
}

// Keep button commands and frame replies from getting mixed together on the way back to Brave.
let outputLock = NSLock()

func send(_ type: String, protocolVersion: String? = nil, visibilityControl: String? = nil) throws {
    var message = ["type": type]
    message["protocolVersion"] = protocolVersion
    message["visibilityControl"] = visibilityControl
    let data = try JSONEncoder().encode(message)
    var size = UInt32(data.count).littleEndian
    var packet = withUnsafeBytes(of: &size) { Data($0) }
    packet.append(data)
    try outputLock.withLock {
        try FileHandle.standardOutput.write(contentsOf: packet)
    }
}

// Let the first click work even when another Mac app is in front.
final class PlaybackButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

// Put the window in the nearest corner, inside the area above the Dock.
func cornerOrigin(for frame: NSRect, in visibleFrame: NSRect) -> NSPoint {
    let inset = visibleFrame.insetBy(dx: 16, dy: 16)
    let left = inset.minX
    let right = max(left, inset.maxX - frame.width)
    let bottom = inset.minY
    let top = max(bottom, inset.maxY - frame.height)
    return NSPoint(x: frame.midX < visibleFrame.midX ? left : right,
                   y: frame.midY < visibleFrame.midY ? bottom : top)
}

// Fit a saved window on a connected display without stretching the video.
func fittedWindow(width: CGFloat, aspect: CGFloat, origin: NSPoint, in screen: NSRect) -> NSRect {
    let width = min(width, screen.width, screen.height * aspect)
    let height = width / aspect
    return NSRect(x: min(max(origin.x, screen.minX), screen.maxX - width),
                  y: min(max(origin.y, screen.minY), screen.maxY - height),
                  width: width, height: height)
}

// Scale up without stretching. A screen with a different shape crops the outer edges.
func fullscreenVideoRect(image: NSSize, in bounds: NSRect) -> NSRect {
    guard image.width > 0, image.height > 0 else { return bounds }
    let scale = max(bounds.width / image.width, bounds.height / image.height)
    let size = NSSize(width: image.width * scale, height: image.height * scale)
    return NSRect(x: bounds.midX - size.width / 2, y: bounds.midY - size.height / 2,
                  width: size.width, height: size.height)
}

// Let the window decide how big the video should be, regardless of the picture’s original size.
final class VideoView: NSImageView {
    var fillsScreen = false { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        guard fillsScreen, let image else { return super.draw(dirtyRect) }
        NSGraphicsContext.saveGraphicsState()
        NSBezierPath(rect: bounds).addClip()
        image.draw(in: fullscreenVideoRect(image: image.size, in: bounds), from: .zero,
                   operation: .copy, fraction: 1, respectFlipped: true, hints: nil)
        NSGraphicsContext.restoreGraphicsState()
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override var intrinsicContentSize: NSSize {
        NSSize(width: NSView.noIntrinsicMetric, height: NSView.noIntrinsicMetric)
    }

    override func mouseDown(with event: NSEvent) {
        guard let window, !fillsScreen else {
            super.mouseDown(with: event)
            return
        }

        let beforeDrag = window.frame.origin
        window.performDrag(with: event)
        guard beforeDrag != window.frame.origin,
              !event.modifierFlags.contains(.command),
              let screen = window.screen else { return }
        window.setFrameOrigin(cornerOrigin(for: window.frame, in: screen.visibleFrame))
    }
}

// Escape restores the original floating window size.
final class PlayerPanel: NSPanel {
    var restoreExpanded: (() -> Bool)?

    override func cancelOperation(_ sender: Any?) {
        if restoreExpanded?() != true { super.cancelOperation(sender) }
    }
}

@MainActor
final class Player: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let imageView = VideoView()
    private let controlsBar = NSVisualEffectView()
    private var playbackButton: NSButton!
    private var captionsButton: NSButton!
    private var videoAspect: CGSize = .zero
    private var wantsVisible = true
    private var restoredFrame: NSRect?
    private let preferences = UserDefaults(suiteName: "com.bravespacepip.player")
    private var savedFrame: NSRect? {
        guard let value = preferences?.string(forKey: "windowFrame") else { return nil }
        let frame = NSRectFromString(value)
        return frame.width > 0 && frame.height > 0 ? frame : nil
    }
    private var hoverTimer: Timer?
    private var hovering: Bool?
    // These Mac settings let the window float above other apps, including full-screen apps.
    private let floatingBehavior: NSWindow.CollectionBehavior = [
        .canJoinAllSpaces, .canJoinAllApplications, .fullScreenAuxiliary
    ]
    private let panel = PlayerPanel(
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
        green?.action = #selector(toggleExpanded)
        green?.toolTip = "Expand or restore PiP"
        panel.restoreExpanded = { [weak self] in
            guard let self, self.restoredFrame != nil else { return false }
            self.toggleExpanded()
            return true
        }
        green?.isEnabled = true
        panel.delegate = self
        panel.level = .floating
        panel.collectionBehavior = floatingBehavior
        panel.hidesOnDeactivate = false
        panel.minSize = NSSize(width: 200, height: 120)
        panel.backgroundColor = .black
        imageView.imageScaling = .scaleProportionallyUpOrDown
        installControls()
        // Track the whole window, including the title bar, so moving to a window button keeps it visible.
        let timer = Timer(timeInterval: 0.08, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.setHover(self.panel.isVisible && self.panel.frame.contains(NSEvent.mouseLocation))
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        hoverTimer = timer
        // Read and decode frames away from the main thread so the window stays responsive.
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                try send("ready", protocolVersion: "1", visibilityControl: "1")
                while let frame = try readFrame(from: .standardInput) {
                    if frame.type == "visibility" {
                        if let visible = frame.visible {
                            DispatchQueue.main.sync { self.setVisible(visible) }
                        }
                        continue
                    }
                    if frame.type == "state" {
                        DispatchQueue.main.async { self.updateControls(from: frame) }
                        continue
                    }
                    guard let jpeg = frame.jpeg, let image = decodeVideoFrame(jpeg) else { break }
                    DispatchQueue.main.sync { self.show(image) }
                    try send("ack")
                }
            } catch {
                FileHandle.standardError.write(Data("Player stream: \(error)\n".utf8))
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    // Put the buttons over the video so they take up no space when hidden.
    private func installControls() {
        let content = NSView()
        playbackButton = makeButton("pause.fill", label: "Pause", action: #selector(togglePlayback))
        captionsButton = makeButton("captions.bubble", label: "Turn captions on", action: #selector(toggleCaptions))
        captionsButton.isEnabled = false
        let controls = NSStackView(views: [
            makeButton("gobackward.10", label: "Back 10 seconds", action: #selector(back)),
            playbackButton,
            makeButton("goforward.10", label: "Forward 10 seconds", action: #selector(forward)),
            captionsButton,
            makeButton("arrow.up.left.square", label: "Return to Brave", action: #selector(returnToBrave))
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
        setHover(false)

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
            imageView.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            bar.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            bar.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -14),
            controls.leadingAnchor.constraint(equalTo: bar.leadingAnchor, constant: 10),
            controls.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -10),
            controls.topAnchor.constraint(equalTo: bar.topAnchor, constant: 6),
            controls.bottomAnchor.constraint(equalTo: bar.bottomAnchor, constant: -6)
        ])
    }

    private func setHover(_ hovering: Bool) {
        guard self.hovering != hovering else { return }
        self.hovering = hovering
        controlsBar.isHidden = !hovering
        for kind in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
            panel.standardWindowButton(kind)?.isHidden = !hovering
        }
    }

    private func setVisible(_ visible: Bool) {
        wantsVisible = visible
        guard restoredFrame == nil else { return }
        if !visible {
            panel.orderOut(nil)
            setHover(false)
        } else if imageView.image != nil && !panel.isVisible && !panel.isMiniaturized {
            panel.orderFrontRegardless()
        }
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
    @objc private func toggleCaptions() { control("captions") }
    @objc private func forward() { control("forward-10") }
    @objc private func returnToBrave() { control("return-to-tab") }

    // Expand in the current Space. AppKit’s native full-screen exit can crash this floating panel.
    @objc private func toggleExpanded() {
        if let original = restoredFrame {
            restoredFrame = nil
            imageView.fillsScreen = false
            panel.setFrame(original, display: true)
            panel.contentAspectRatio = videoAspect
            setVisible(wantsVisible)
        } else if let screen = panel.screen {
            restoredFrame = panel.frame
            panel.contentAspectRatio = .zero
            imageView.fillsScreen = true
            panel.setFrame(screen.visibleFrame, display: true)
        }
    }

    private func updateControls(from frame: Frame) {
        if let paused = frame.paused {
            let label = paused ? "Play" : "Pause"
            playbackButton.image = NSImage(systemSymbolName: paused ? "play.fill" : "pause.fill",
                                           accessibilityDescription: label)
            playbackButton.toolTip = label
            playbackButton.setAccessibilityLabel(label)
        }
        if let captions = frame.captions {
            let label = captions ? "Turn captions off" : "Turn captions on"
            captionsButton.image = NSImage(systemSymbolName: captions ? "captions.bubble.fill" : "captions.bubble",
                                           accessibilityDescription: label)
            captionsButton.toolTip = label
            captionsButton.setAccessibilityLabel(label)
        }
        if let available = frame.captionsAvailable {
            captionsButton.isEnabled = available
        }
    }

    // Match the window’s shape to the video when it first opens or the video changes shape.
    private func show(_ image: NSImage) {
        let first = imageView.image == nil
        let pixelSize = image.size
        if pixelSize != videoAspect, pixelSize.width > 0, pixelSize.height > 0 {
            videoAspect = pixelSize
            if restoredFrame == nil { panel.contentAspectRatio = pixelSize }
            let aspect = pixelSize.width / pixelSize.height
            panel.contentMinSize = NSSize(width: max(225, 100 * aspect),
                                          height: max(100, 225 / aspect))
            if restoredFrame == nil {
                let previous = first ? savedFrame : panel.frame
                let screen = previous.flatMap { frame in
                    NSScreen.screens.first { $0.visibleFrame.contains(NSPoint(x: frame.midX, y: frame.midY)) }
                } ?? NSScreen.main
                if let visible = screen?.visibleFrame {
                    let requested = previous?.width ?? min(400, 420 * aspect)
                    let width = max(requested, panel.contentMinSize.width)
                    let initial = NSPoint(x: visible.maxX - width - 24, y: visible.minY + 24)
                    panel.setFrame(fittedWindow(width: width, aspect: aspect,
                                                origin: previous?.origin ?? initial, in: visible), display: false)
                }
            }
        }
        imageView.image = image
        if first && wantsVisible { panel.orderFrontRegardless() }
    }

    private func saveWindowFrame() {
        guard imageView.image != nil, restoredFrame == nil else { return }
        preferences?.set(NSStringFromRect(panel.frame), forKey: "windowFrame")
    }

    func windowDidMove(_ notification: Notification) { saveWindowFrame() }
    func windowDidEndLiveResize(_ notification: Notification) { saveWindowFrame() }

    func windowWillClose(_ notification: Notification) {
        saveWindowFrame()
        hoverTimer?.invalidate()
        try? send("closed")
        NSApp.terminate(nil)
    }
}

// Use a tiny test message to check the connection format without opening a window.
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
    precondition(decodeVideoFrame(Data([1, 2, 3])) == nil)
    let screen = NSRect(x: 100, y: 50, width: 1000, height: 800)
    precondition(cornerOrigin(for: NSRect(x: 800, y: 600, width: 200, height: 100),
                             in: screen) == NSPoint(x: 884, y: 734))
    precondition(cornerOrigin(for: NSRect(x: 100, y: 50, width: 200, height: 100),
                             in: screen) == NSPoint(x: 116, y: 66))
    precondition(fittedWindow(width: 400, aspect: 2, origin: NSPoint(x: 5000, y: -100),
                              in: screen) == NSRect(x: 700, y: 50, width: 400, height: 200))
    precondition(fittedWindow(width: 2000, aspect: 0.5, origin: .zero,
                              in: screen).size == NSSize(width: 400, height: 800))
    let fill = fullscreenVideoRect(image: NSSize(width: 400, height: 225),
                                   in: NSRect(x: 0, y: 0, width: 1600, height: 1000))
    precondition(abs(fill.width - 16000.0 / 9) < 0.001 && abs(fill.height - 1000) < 0.001 && fill.midX == 800)
    print("Native message framing and window placement checks passed.")
}

if CommandLine.arguments == [CommandLine.arguments[0], "--check-protocol"] {
    try checkProtocol()
} else {
    signal(SIGPIPE, SIG_IGN)
    MainActor.assumeIsolated {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let player = Player()
        app.delegate = player
        app.run()
    }
}
