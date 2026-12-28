# Brave Space PiP

[Install Brave Space PiP from the Chrome Web Store](https://chromewebstore.google.com/detail/brave-space-pip/pdcaknncmhfoopokjgkakglkomoolcgb)

Brave Space PiP keeps a web video tab playing in Brave with its existing Shields settings. Click the toolbar icon to toggle PiP. Right-click and choose **PiP controls and settings** to pick a mode or video. Audio comes from the original Brave tab.

## Use without a Mac helper

Play a supported video on an HTTPS page, click **Brave Space PiP** in the extensions menu. Browser PiP is the default on a fresh install. If the page asks you to confirm, click **Open Picture-in-Picture**. This mode uses Brave’s built-in controls and behavior across macOS Spaces. If several videos are visible, pick one from the menu before starting PiP.

## Use the Mac helper

Install the Mac helper for your extension ID once. On your video tab, right-click the toolbar icon, choose **PiP controls and settings**, then click **Allow and start Mac PiP**. That click grants local capture and starts playback in the floating panel. On later videos, click the toolbar icon to use Mac PiP again. Choosing **Open Browser PiP** from the controls switches the toolbar back to Browser PiP. The toolbar shows whether Mac PiP is running or automatic PiP is armed, and offers **Stop Mac PiP**. The helper remembers its window size and position and fits it onto a connected display when it reopens.

## Install the Mac helper from source

You need Brave for macOS 13 or later and the Xcode command-line tools. The helper builds locally for your current Mac.

1. Clone or download this repository. Open `brave://extensions`, enable **Developer mode**, and load the `extension` directory with **Load unpacked**.
2. Copy the extension ID shown on its card. From the repository root, build and register the helper.

   ```sh
   ./mac/install.sh YOUR_EXTENSION_ID
   ```

3. Play a video on an HTTPS page and wait for the player to load. Click **Brave Space PiP** in the extension menu or pin it to the toolbar. Choose **Allow and start Mac PiP**. Switch to any full-screen Mac app.
4. Hover over the video to reveal playback controls and the Mac window buttons. Drag any window edge or corner to resize the panel at the video’s aspect ratio. Use the captions button for supported YouTube players and standard HTML5 caption tracks. **Return to Brave** closes the panel and focuses the original tab. Drag the video to snap the panel to the nearest corner. Hold Command while starting the drag to place it freely. Use the Mac window buttons to close, minimize, or expand PiP. Expand fills the usable area of the current display and may crop the outer edges. Click Expand again or press Escape to restore the window. You can also use the full-screen button on the original video in the browser while PiP is active. Use **Stop Mac PiP** in the toolbar menu to stop. If the helper is missing or out of date, the extension shows a toolbar menu with a download link and a browser PiP option. For other problems, hover over **ERR** on the toolbar to read the error. If Brave cannot find the helper just after installation, restart the browser and retry.

The installer places the locally signed helper in `~/Applications` and registers its exact extension ID under the Chrome-compatible per-user Native Messaging directory that Brave uses on macOS. The helper does not need to be launched separately.

## Automatic PiP

In the toolbar menu, check **Open Mac PiP when I leave this tab** and click **Start Mac PiP**. The checkbox preference is remembered when you start Mac PiP. When the toolbar shows **A** (Auto PiP is ready), the window opens on switching tabs, browser windows, or apps and hides on return. Browser tab capture runs only while you’re away, so YouTube can enter its regular full-screen mode while the tab is in front. Select another video and start a new session to arm it instead.

## Build the Web Store helper installer

Upload the contents of the extension directory to the Chrome Web Store as a draft. Use the assigned **Item ID** for the signed package.

```sh
PIP_APP_SIGNING_IDENTITY='Developer ID Application: …' \
PIP_INSTALLER_SIGNING_IDENTITY='Developer ID Installer: …' \
./mac/build-package.sh YOUR_STORE_ITEM_ID Brave-Space-PiP.pkg
```

The package includes an Intel and Apple silicon helper and registers the exact item ID for all local users. Installation requires a Mac administrator. On a Mac that already has the development helper installed, its per-user registration can take precedence. Test the store build on a clean account. Running the build without signing identities produces a local test package.

Submit the signed package from a release Mac with a configured notarytool keychain profile, then staple and validate the ticket before attaching the package to a GitHub release.

```sh
xcrun notarytool submit Brave-Space-PiP.pkg --keychain-profile YOUR_NOTARY_PROFILE --wait
xcrun stapler staple Brave-Space-PiP.pkg
xcrun stapler validate Brave-Space-PiP.pkg
```
In reviewer instructions, link to that release, specify macOS 13 or later, and explain how to install the helper, approve local capture, test a public YouTube video over another full-screen app, and close the overlay to stop capture.

Read the [privacy policy](PRIVACY.md) for details on local capture and storage.

## Data and limits

Capture starts after choosing Mac PiP in the toolbar menu and stops on browser navigation, tab close, or overlay close. The extension reads the selected video element and sends compressed frames over Brave’s local Native Messaging pipe to the helper. A separate low-frame-rate tab capture keeps Brave rendering in the background, and its pixels are discarded. It does not capture audio, create recordings, or send frames to a server.

The extension picks a visible video in the main page, preferring a playing video. It can work with standard HTML5 players on sites like YouTube, Instagram, and X. The captions button is available on supported YouTube watch pages and players with standard HTML5 caption tracks. The panel shows video pixels without YouTube’s surrounding interface. It delivers frames as the source presents them, up to 960 × 540 pixels, and drops frames if the helper falls behind. Videos inside embedded frames and videos that block frame copying may be unavailable for capture.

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
