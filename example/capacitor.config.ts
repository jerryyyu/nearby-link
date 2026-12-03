import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "io.github.jerryyyu.nearbylinkdemo",
  appName: "Nearby Link",
  webDir: "dist",
  ios: { contentInset: "never" },
  plugins: {
    NearbyLink: {
      // must match NSBonjourServices in ios/App/App/Info.plist
      serviceType: "_nearby-link._tcp",
      pskIdentity: "nearby-link-v1",
      protocolVersion: 1,
      codeLength: 6,
      keepScreenAwake: true,
    },
  },
};

export default config;
