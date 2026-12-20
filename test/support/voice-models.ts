import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL_FILES } from "../../src/report/kokoro.js";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export interface VoiceFiles {
  /** Stands in for the crew's `voice/` folder: a stub `speak.py` and a `SHA256SUMS`. */
  readonly scripts: string;
  /** Stands in for NIGHTCREW_VOICE_MODELS. */
  readonly models: string;
}

/**
 * A voice folder whose SHA256SUMS pins two small stand-in model files, and a models folder. `models: "match"` writes
 * the pinned files, `"mismatch"` other bytes, `"none"` nothing. The real model is never used in a test.
 */
export function voiceFiles(root: string, models: "match" | "mismatch" | "none" = "match"): VoiceFiles {
  const scripts = join(root, "voice");
  const folder = join(root, "voice-models");
  mkdirSync(scripts, { recursive: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(scripts, "speak.py"), "# a stand-in: the tests never run it\n");
  writeFileSync(join(scripts, "SHA256SUMS"), MODEL_FILES.map((name) => `${sha256(`pinned ${name}`)}  ${name}\n`).join(""));
  if (models !== "none") for (const name of MODEL_FILES) writeFileSync(join(folder, name), models === "match" ? `pinned ${name}` : `changed ${name}`);
  return { scripts, models: folder };
}
