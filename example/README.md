# Demo app

A minimal Capacitor iOS app for trying nearby-link on two iPhones. One phone
taps **Host** and shows a code; the other taps **Join** and types it. Once
linked, both phones share a tap counter and a short message log, and a status
line says whether the link runs over a Wi-Fi network or over peer-to-peer
Wi-Fi (no network at all).

The app uses the library from this repository through a local path
dependency (`"capacitor-nearby-link": "file:.."`), so it always runs the
code in this checkout.

## What you need

- A Mac with Xcode 16 or later and Node 22.12 or later (the Capacitor CLI
  needs Node 22; Vite needs 20.19 or 22.12+).
- Two iPhones (or iPads) on iOS 15 or later, with a USB cable or Wi-Fi
  pairing to the Mac.
- An Apple developer account signed in to Xcode (Xcode > Settings >
  Accounts). A free personal team works too, with 7-day profiles.

## Build

From the repository root:

```sh
npm install
npm run build              # the library's dist/, which the demo imports

cd example
npm install
npm run sync               # vite build + npx cap sync ios
```

To check that it compiles without a device or signing:

```sh
cd ios/App
xcodebuild -project App.xcodeproj -scheme App \
  -destination 'generic/platform=iOS Simulator' build
```

The Simulator can host and join too (two Simulators on one Mac find each
other over the Mac's network), but peer-to-peer Wi-Fi needs real devices.

## Install on two iPhones

1. `npm run open` (or open `example/ios/App/App.xcodeproj` in Xcode).
2. Select the **App** project in the navigator, then the **App** target,
   then the **Signing & Capabilities** tab.
3. Leave **Automatically manage signing** on and pick your account in the
   **Team** menu.
4. If Xcode says the bundle identifier is not available, change **Bundle
   Identifier** to something unique to you (for example
   `com.yourname.nearbylinkdemo`).
5. On each iPhone: Settings > Privacy & Security > **Developer Mode** on
   (iOS 16 and later; the phone restarts), and trust the Mac when asked.
6. Connect the first iPhone, choose it as the run destination in the
   toolbar, and press Run (⌘R). Repeat with the second iPhone.
7. Open the app on both phones once and allow **Local Network** when iOS
   asks. Without it the app cannot find or reach the other phone; if you
   denied it, tap the status line to open Settings, or go to Settings >
   Privacy & Security > Local Network.

Choosing a team writes it into `App.xcodeproj/project.pbxproj`. Keep that
change local: do not commit it.

## Try it with no network

1. On both phones open Control Center and turn on **Airplane Mode**.
2. Turn **Wi-Fi** back on, but do not join a network. Airplane mode turns the
   Wi-Fi radio off; peer-to-peer Wi-Fi needs the radio on, not a network.
   Bluetooth does not matter. If a phone joins a known network on its own,
   forget that network or turn off its Auto-Join.
3. Phone A: **Host**. A six-character code appears.
4. Phone B: **Join**, type the code, **Join**.
5. Both phones switch to the shared screen. The status line reads
   **Linked … peer-to-peer Wi-Fi**. Tap the circle or send a message on
   either phone and it shows on the other.

With both phones on the same Wi-Fi network the link runs over that network
instead, and the status line says **Wi-Fi network**.

## What it shows

- `src/main.ts` is the whole app: `NearbyServer` on the host,
  `NearbyClient` on the joiner, `newCode`/`normalizeCode` for the code.
- The host owns the counter. A joiner's tap carries an id; the host applies
  each id once and sends the new count to everyone.
- `capacitor.config.ts` holds the native config (`plugins.NearbyLink`), and
  `ios/App/App/Info.plist` lists the matching Bonjour service type and the
  Local Network usage string. These must agree, or iOS silently refuses to
  browse or advertise.
- The app keeps the screen awake while a session runs (`keepScreenAwake`).
