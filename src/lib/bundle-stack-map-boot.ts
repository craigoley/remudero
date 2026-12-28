/**
 * lib/bundle-stack-map-boot.ts — W1-T19594: every built program names its .ts lines without keeping the whole source map.
 *
 * scripts/build-child-entries.mjs puts this module first in every bundle it builds, so {@link installOwnBundleStackMap}
 * runs before any other module can format a stack: once Node has parsed a map, it keeps it for the life of the isolate.
 * MEASURED 2026-12-28, Node 24.24.0: about 300 MiB of serve's 1,109 MiB heap was the map of its 16 MB main bundle.
 * Without source maps on, it changes nothing. Nothing in `src/` imports it.
 */

import { installOwnBundleStackMap } from "./bundle-stack-map.js";

installOwnBundleStackMap(true);
