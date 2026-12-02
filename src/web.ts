import { WebPlugin } from "@capacitor/core";
import type { NearbyCapabilities, NearbyLinkPlugin } from "./definitions.js";

/** Browsers have no Bonjour or raw sockets: nothing here links. */
export class NearbyLinkWeb extends WebPlugin implements Partial<NearbyLinkPlugin> {
  async capabilities(): Promise<NearbyCapabilities> {
    return { available: false, platform: "web" };
  }

  async openSettings(): Promise<void> {
    throw this.unavailable("nearby links are not available on the web");
  }

  async host(): Promise<void> {
    throw this.unavailable("nearby links are not available on the web");
  }

  async join(): Promise<void> {
    throw this.unavailable("nearby links are not available on the web");
  }

  async send(): Promise<void> {
    throw this.unavailable("nearby links are not available on the web");
  }

  async close(): Promise<void> {}

  async stop(): Promise<void> {}
}
