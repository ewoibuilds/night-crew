import { describe, test } from "node:test";
import { KILL_POINTS } from "../harness/kill-points.js";
import { pullThePlug } from "../harness/pull-the-plug.js";

describe("the crew killed with SIGKILL", { concurrency: 4 }, () => {
  for (const point of KILL_POINTS) test(`at ${point.name}`, (t) => pullThePlug(t, point, "SIGKILL"));
});
