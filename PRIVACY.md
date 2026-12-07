# Brave Space PiP privacy policy

Brave Space PiP displays a web video playing in your browser in a floating macOS window. Capture starts when you approve local capture in setup and click the toolbar button on an HTTPS page with a supported video.

The extension checks the active tab’s address to confirm it is an HTTPS page and limit the session to its origin. During a PiP session, it uses a tab video stream to keep the selected tab rendering in the background and discards that stream’s pixels. It reads the video element and any displayed captions on supported YouTube players, creates video frames in memory, and sends them to the Mac helper on the same computer. The helper displays those frames. Audio stays in the browser. Capture stops when you close the floating player, navigate away, close the tab, or click the extension again.

The extension and helper do not record video, retain browsing history, send captured material to a server, or collect analytics. If you enable automatic PiP, the selected tab continues to be captured locally while the floating window is hidden. The extension uses tab and window focus to decide when to show the floating player. It saves your capture choice and automatic PiP setting locally until you remove the extension or clear its data. The installer saves the helper executable and its browser registration on your Mac. Links to GitHub open only when clicked.

Our use of information received from Chrome extension APIs adheres to the Chrome Web Store User Data Policy, including the Limited Use requirements.

For privacy questions, use the [project’s GitHub issue tracker](https://github.com/Soham360/Brave-PiP/issues). Keep private details out of public issues.
