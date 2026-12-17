import { describe, test } from "node:test";
import { KILL_POINTS } from "../harness/kill-points.js";
import { pullThePlug } from "../harness/pull-the-plug.js";

describe("the crew stopped by SIGHUP", { concurrency: 4 }, () => {
  for (const point of KILL_POINTS) test(`at ${point.name}`, (t) => pullThePlug(t, point, "SIGHUP"));
});
