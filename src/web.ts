import { WebPlugin } from "@capacitor/core";
import type { NearbyCapabilities, NearbyLinkPlugin } from "./definitions.js";

/** Browsers have no Bonjour or raw sockets: nothing here links. */
export class NearbyLinkWeb extends WebPlugin implements Partial<NearbyLinkPlugin> {
  private readonly refuse = async (): Promise<never> => {
    throw this.unavailable("nearby links are not available on the web");
  };

  readonly openSettings = this.refuse;
  readonly host = this.refuse;
  readonly join = this.refuse;
  readonly send = this.refuse;

  async capabilities(): Promise<NearbyCapabilities> {
    return { available: false, platform: "web" };
  }

  async close(): Promise<void> {}

  async stop(): Promise<void> {}
}
