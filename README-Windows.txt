Nuvio Audio Bridge - Windows package
====================================

This folder has everything it needs: Node.js, ffmpeg, ffprobe and the
Audio Bridge server. Nothing else to install. The merge runs only on this PC.

1. Run "Start Audio Bridge.bat" (double-click it).
   - A black console window opens. Keep it open while you watch.
   - Your browser opens the local setup page: http://127.0.0.1:8787/configure
   - If Windows asks about the firewall, allow Private networks only
     (needed only when Nuvio runs on another device in your home).
   - If Windows SmartScreen shows a warning, click "More info" then
     "Run anyway".

2. On the setup page:
   - Add your addon manifest links and Nuvio plugin manifest links.
   - Click "Scan sources".
   - Choose the video provider.
   - Pick the language each provider gives for audio.
   - Click "Save settings".
   - Click "Export (copy share text)" to copy all settings as one text.

3. Install the Nuvio plugin:
   https://raw.githubusercontent.com/Poe1924/nuvio-audio-bridge/main/manifest.json
   In Nuvio: Settings -> Media -> Plugins -> paste the link -> Install.
   The settings gear is below the repository list, in the Providers
   section (Audio Bridge -> gear icon). There you can also paste the
   addon/plugin links, the video provider, the languages, or an exported
   share text.

4. Search a movie or series in Nuvio and play the "Audio Bridge" stream.
   Use the player audio menu to change language.

To stop Audio Bridge: close the console window (or press Ctrl+C in it).

More help: https://github.com/Poe1924/nuvio-audio-bridge
