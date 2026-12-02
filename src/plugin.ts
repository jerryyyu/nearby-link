import { registerPlugin } from "@capacitor/core";
import type { NearbyLinkPlugin } from "./definitions.js";

/** The registered native plugin. On the web it is a stand-in whose
 *  `capabilities()` says `available: false` and whose other methods reject
 *  with `unavailable`; use `FakeTransport` to run sessions in a browser or
 *  in tests. */
export const NearbyLink = registerPlugin<NearbyLinkPlugin>("NearbyLink", {
  web: () => import("./web.js").then((m) => new m.NearbyLinkWeb()),
});
