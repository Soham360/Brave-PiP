# Brave Space PiP

Brave Space PiP keeps a web video tab playing in Brave with its existing Shields settings. When you click the extension, a native Mac panel displays the video itself. Audio comes from the original Brave tab.

## Install the prototype

You need Brave for macOS 13 or later and the Xcode command-line tools. The helper builds locally for your current Mac.

1. Clone or download this repository. Open `brave://extensions`, enable **Developer mode**, and load the `extension` directory with **Load unpacked**.
2. Copy the extension ID shown on its card. From the repository root, build and register the helper.

   ```sh
   ./mac/install.sh YOUR_EXTENSION_ID
   ```

3. Play a video on an HTTPS page and wait for the player to load. Click **Brave Space PiP** in the extension menu or pin it to the toolbar. On first use, read the setup screen, choose **Allow local capture**, and click the toolbar button again. Switch to any full-screen Mac app.
4. Hover over the video to reveal playback controls and the Mac window buttons. Drag any window edge or corner to resize the panel at the video’s aspect ratio. Use the captions button to toggle YouTube captions when available. **Return to Brave** closes the panel and focuses the original tab. Drag the video to snap the panel to the nearest corner. Hold Command while starting the drag to place it freely. Use the Mac window buttons to close, minimize, or expand PiP. Expand fills the usable area of the current display and may crop the outer edges. Click Expand again or press Escape to restore the window. You can also use the full-screen button on the original video in the browser while PiP is active. Click the extension again to stop. If the helper is missing or out of date, the extension opens setup with a download link. For other problems, hover over **ERR** on the toolbar to read the error. If Brave cannot find the helper just after installation, restart the browser and retry.

The installer places the locally signed helper in `~/Applications` and registers its exact extension ID under the Chrome-compatible per-user Native Messaging directory that Brave uses on macOS. The helper does not need to be launched separately.

## Automatic PiP

Open the extension’s **Options** and enable **Open PiP automatically when I leave the video tab**. Click the toolbar button once on the video and wait for **AUTO**. The window opens when you switch tabs, browser windows, or apps, and hides when you return. Click the toolbar button again to stop the session. For another video, click its toolbar button to prepare it. Auto PiP requires the updated Mac helper.

## Build the Web Store helper installer

Upload the contents of the extension directory to the Chrome Web Store as a draft. Use the assigned **Item ID** for the signed package.

```sh
PIP_APP_SIGNING_IDENTITY='Developer ID Application: …' \
PIP_INSTALLER_SIGNING_IDENTITY='Developer ID Installer: …' \
./mac/build-package.sh YOUR_STORE_ITEM_ID Brave-Space-PiP.pkg
```

The package includes an Intel and Apple silicon helper and registers the exact item ID for all local users. Installation requires a Mac administrator. On a Mac that already has the development helper installed, its per-user registration can take precedence. Test the store build on a clean account. Running the build without signing identities produces a local test package.

Notarize and staple the signed package before attaching it to a GitHub release. In reviewer instructions, link to that release, specify macOS 13 or later, and explain how to install the helper, approve local capture, test a public YouTube video over another full-screen app, and close the overlay to stop capture.

Read the [privacy policy](PRIVACY.md) for details on local capture and storage.

## Data and limits

Capture starts on a toolbar click and stops on browser navigation, tab close, or overlay close. The extension reads the selected video element and sends compressed frames over Brave’s local Native Messaging pipe to the helper. A separate low-frame-rate tab capture keeps Brave rendering in the background, and its pixels are discarded. It does not capture audio, create recordings, or send frames to a server.

The extension picks a visible video in the main page, preferring a playing video. It can work with standard HTML5 players on sites like YouTube, Instagram, and X. The captions button is available on supported YouTube watch pages. The panel shows video pixels without YouTube’s surrounding interface. It delivers frames as the source presents them, up to 960 × 540 pixels, and drops frames if the helper falls behind. Videos inside embedded frames and videos that block frame copying may be unavailable for capture.

## Checks

```sh
node --check extension/worker.js
node --check extension/capture.js
node --check extension/source.js
node --test tests/*.test.mjs
bash -n mac/install.sh
plutil -lint mac/Info.plist
xcrun swiftc -O mac/Player.swift -o /tmp/brave-space-pip-check
/tmp/brave-space-pip-check --check-protocol
```

For an end-to-end smoke test, watch the video in the panel for several seconds over another full-screen Mac app. Check that it keeps moving, audio comes from Brave, and play, pause, and both seek buttons control the source tab. Close the panel to check that capture stops. Repeat after switching Spaces, resizing Brave, and navigating the source tab away from the video.
