const FIXED: Readonly<Record<string, string>> = {
  OMEGA_TELEMETRY: "0",
  DO_NOT_TRACK: "1",
  OMEGA_NO_UPDATE_CHECK: "1",
  OMEGA_TRACE_EXPORT_MODE: "off",
};

const REMOVED_PREFIXES = ["FI_", "OTEL_EXPORTER_OTLP_"];
const REMOVED_NAMES = new Set(["OMEGA_TRACE_FILE", "OMEGA_FI_TRACING", "OMEGA_FI_CAPTURE_CONTENT"]);

/** Omega turns trace export on from any of these variables, so inherited ones are removed as well. */
export function disableTelemetry(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of Object.keys(env)) {
    if (REMOVED_NAMES.has(name) || REMOVED_PREFIXES.some((prefix) => name.startsWith(prefix))) delete env[name];
  }
  Object.assign(env, FIXED);
}
