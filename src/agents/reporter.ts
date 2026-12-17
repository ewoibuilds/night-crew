import { runRole } from "../omega/runtime.js";
import { writeMorningReport, type ReportTarget } from "../report/morning-report.js";

/** Returns the report's path below the runs folder. */
export const report = (target: ReportTarget): Promise<string> => runRole("reporter", async () => writeMorningReport(target));
