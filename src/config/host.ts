import { isAbsolute, join, relative, resolve } from "node:path";

/** Where the run host keeps what the crew uses. Each path has one default here and may be set in the env file. */
export interface HostPaths {
  readonly home: string;
  /** This crew's own folder. */
  readonly crew: string;
  /** The clone of the fork that attempt worktrees are made from. */
  readonly arrow: string;
  /** Holds tirion, claude, uv and gitleaks. No Tirion workspace may contain it. */
  readonly binDir: string;
  readonly tirion: string;
  readonly gitleaks: string;
  /** Made before the night from a lockfile with hashes. Nothing is installed in them during a night. */
  readonly venvs: { readonly py310: string; readonly py314: string; readonly verify: string };
  /**
   * The optional voice venv (`<venvs>/voice`) with kokoro-onnx, and the folder that holds the Kokoro model files. When
   * either is missing, the morning briefing is made with flite.
   */
  readonly voice: { readonly venv: string; readonly models: string };
  /** The uv-managed Python builds the venv interpreters link into. */
  readonly uvPython: string;
  /** Tirion's own settings folder, the only Tirion state a child is told about. */
  readonly tirionHome: string;
  /** The PATH a child process gets: the env file's PATH, or this default. */
  readonly childPath: string;
}

/** The settings that move a host path. Each is optional and holds an absolute path, never a secret. */
export const HOST_SETTINGS = {
  crew: "NIGHTCREW_CREW_DIR",
  arrow: "NIGHTCREW_ARROW_DIR",
  binDir: "NIGHTCREW_BIN_DIR",
  tirion: "NIGHTCREW_TIRION",
  gitleaks: "NIGHTCREW_GITLEAKS",
  venvs: "NIGHTCREW_VENVS_DIR",
  voiceModels: "NIGHTCREW_VOICE_MODELS",
  uvPython: "NIGHTCREW_UV_PYTHON_DIR",
  tirionHome: "NIGHTCREW_TIRION_HOME",
} as const;

export class HostPathError extends Error {
  override readonly name = "HostPathError";
}

type Env = Readonly<Record<string, string | undefined>>;

function absolute(env: Env, name: string, fallback: string): string {
  const value = env[name]?.trim() ?? "";
  if (value === "") return fallback;
  if (!isAbsolute(value)) throw new HostPathError(`${name} must be an absolute path.`);
  return resolve(value);
}

/** The host paths, from HOME and the optional settings. The defaults are the layout of the run host. */
export function hostPaths(env: Env): HostPaths {
  const home = env["HOME"]?.trim() ?? "";
  if (home === "" || !isAbsolute(home)) throw new HostPathError("HOME must be set to an absolute path.");
  const binDir = absolute(env, HOST_SETTINGS.binDir, join(home, ".local", "bin"));
  const venvs = absolute(env, HOST_SETTINGS.venvs, join(home, "venvs"));
  const path = env["PATH"]?.trim() ?? "";
  return {
    home: resolve(home),
    crew: absolute(env, HOST_SETTINGS.crew, join(home, "night-crew")),
    arrow: absolute(env, HOST_SETTINGS.arrow, join(home, "arrow")),
    binDir,
    tirion: absolute(env, HOST_SETTINGS.tirion, join(binDir, "tirion")),
    gitleaks: absolute(env, HOST_SETTINGS.gitleaks, join(binDir, "gitleaks")),
    venvs: { py310: join(venvs, "py310"), py314: join(venvs, "py314"), verify: join(venvs, "verify") },
    voice: { venv: join(venvs, "voice"), models: absolute(env, HOST_SETTINGS.voiceModels, join(venvs, "voice-models")) },
    uvPython: absolute(env, HOST_SETTINGS.uvPython, join(home, ".local", "share", "uv", "python")),
    tirionHome: absolute(env, HOST_SETTINGS.tirionHome, join(home, ".tirion")),
    childPath: path === "" ? [binDir, "/usr/local/bin", "/usr/bin", "/bin"].join(":") : path,
  };
}

/** True when `inner` is `outer` or lies inside it. */
export function isWithin(inner: string, outer: string): boolean {
  const path = relative(resolve(outer), resolve(inner));
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/**
 * Tirion refuses a provider whose program lies inside its workspace, and a workspace that holds the home folder sees
 * every secret on the host. A Tirion workspace is therefore never the home folder, nor a folder that holds it or
 * the program folder. Returns the reason, or undefined when the folder is safe.
 */
export function unsafeWorkspace(folder: string, host: Pick<HostPaths, "home" | "binDir">): string | undefined {
  if (!isAbsolute(folder)) return `${folder} is not an absolute path`;
  if (isWithin(host.home, folder)) return `${folder} is the home folder or holds it`;
  if (isWithin(host.binDir, folder)) return `${folder} holds ${host.binDir}, where the provider programs are`;
  return undefined;
}
