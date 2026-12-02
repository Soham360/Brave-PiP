# Brave Space PiP

Brave Space PiP keeps a YouTube watch tab playing in Brave with its existing Shields settings. When you click the extension, a native Mac panel displays a cropped copy of the video. Audio comes from the original Brave tab.

## Install the prototype

You need Brave for macOS 13 or later and the Xcode command-line tools. The helper builds locally for your current Mac.

1. Clone or download this repository. Open `brave://extensions`, enable **Developer mode**, and load the `extension` directory with **Load unpacked**.
2. Copy the extension ID shown on its card. From the repository root, build and register the helper.

   ```sh
   ./mac/install.sh YOUR_EXTENSION_ID
   ```

3. Play a video on `www.youtube.com` and make the entire player visible in the tab. Click **Brave Space PiP** in the extension menu or pin it to the toolbar. Switch to a full-screen app, such as Fusion.
4. Use the floating controls to pause, play, or jump 10 seconds in either direction. Click the extension again or use the floating close button to stop. If the toolbar shows **ERR**, hover over it to see the error. If Brave cannot find the helper just after installation, restart the browser and retry.

The installer places the locally signed helper in `~/Applications` and registers its exact extension ID under the Chrome-compatible per-user Native Messaging directory that Brave uses on macOS. The helper does not need to be launched separately.

## Data and limits

Capture starts on a toolbar click and stops on browser navigation, tab close, or overlay close. The extension captures the selected tab's video, crops it in memory, and sends compressed frames over Brave's local Native Messaging pipe to the helper. It does not capture audio, create recordings, or send frames to a server.

The prototype supports desktop YouTube watch pages with the whole player visible. The extension hides the YouTube header and in-player title while the panel is open and caps frames at 640 × 480 and 24 fps. Changes to YouTube's player layout or macOS full-screen behavior can affect the prototype.

## Checks

```sh
node --check extension/worker.js
node --check extension/capture.js
bash -n mac/install.sh
plutil -lint mac/Info.plist
xcrun swiftc -O mac/Player.swift -o /tmp/brave-space-pip-check
/tmp/brave-space-pip-check --check-protocol
```

For an end-to-end smoke test, watch the video in the panel for several seconds over full-screen Fusion. Check that it keeps moving, audio comes from Brave, and play, pause, and both seek buttons control the source tab. Close the panel to check that capture stops and the YouTube header returns. Repeat after switching Spaces, resizing Brave, and navigating the source tab away from the video.
