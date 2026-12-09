/**
 * The image full-machine sandboxes boot from. Built once with `images.build()` at our sandbox size, so sandboxes start
 * from a snapshot instead of cold-booting (measured: create→running 3.8 s cold vs 1.5–2.6 s from the built image).
 * A tag is rebuilt on every build call, so we keep the digest reference after the first build; building from a digest
 * returns at once. Building an image creates nothing per visitor and deletes nothing.
 */
import { archil } from "./archil.js";
import { config } from "./config.js";
import { store } from "./store.js";

const KEY = () => `sandboxImage:${config.baseImage}:${config.vcpu}:${config.memMiB}`;
let pending: Promise<string> | undefined;

/** imageId for full-machine sandboxes. Joins an in-flight build. */
export function sandboxImageId(): Promise<string> {
  pending ??= (async () => {
    const saved = store.kvGet(KEY());
    const t0 = performance.now();
    const img = await archil().images.build({ source: saved ?? config.baseImage, vcpuCount: config.vcpu, memSizeMiB: config.memMiB });
    if (img.canonicalSource && img.canonicalSource !== saved) store.kvSet(KEY(), img.canonicalSource);
    if (!saved) console.log(`sandbox image ${config.baseImage} built (${Math.round(performance.now() - t0)} ms): ${img.imageId}`);
    return img.imageId;
  })().catch((e) => {
    pending = undefined; // retry on the next session
    throw e;
  });
  return pending;
}
