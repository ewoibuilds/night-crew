import { CREW_NAME } from "../report/crew-name.js";

/** Every Slack route. Only the active ones are required and used; the others wait for their webhooks to come back. */
export const ROUTES = {
  critical: { variable: "SLACK_WEBHOOK_CRITICAL", active: true, here: true },
  report: { variable: "SLACK_WEBHOOK_REPORT", active: true, here: false },
  errors: { variable: "SLACK_WEBHOOK_ERRORS", active: false, here: false },
  activity: { variable: "SLACK_WEBHOOK_ACTIVITY", active: false, here: false },
  cost: { variable: "SLACK_WEBHOOK_COST", active: false, here: false },
  security: { variable: "SLACK_WEBHOOK_SECURITY", active: false, here: false },
} as const;

export type RouteName = keyof typeof ROUTES;

export const ACTIVE_ROUTES = (Object.keys(ROUTES) as RouteName[]).filter((name) => ROUTES[name].active);

/** Each kind of message, its route and its heading. */
export const MESSAGE_KINDS = {
  critical_over_limits: { route: "critical", title: "A critical issue is over the limits" },
  critical_not_fixed: { route: "critical", title: "A critical issue could not be fixed" },
  invariant_broken: { route: "critical", title: "An invariant is broken" },
  crew_stop: { route: "critical", title: `${CREW_NAME} stopped` },
  safe_mode: { route: "critical", title: `${CREW_NAME} is in safe mode` },
  crew_down: { route: "critical", title: `${CREW_NAME} is down` },
  main_gate_red: { route: "critical", title: "Main's quality gate is red" },
  main_gate_unread: { route: "critical", title: "Main's quality gate could not be read" },
  model_unavailable: { route: "critical", title: "The model is not reachable" },
  job_stalled: { route: "critical", title: "A job stopped moving" },
  model_reachable: { route: "report", title: "The model is reachable again" },
  // An outage of SonarQube or GitHub is waited out by itself: a plain message, never an @here alert.
  service_outage: { route: "report", title: "An outside service is not answering" },
  service_back: { route: "report", title: "An outside service answers again" },
  merges_released: { route: "report", title: "The crew lifted its own merge hold" },
  night_start: { route: "report", title: `${CREW_NAME} started` },
  summary: { route: "report", title: "Hourly summary" },
  morning_report: { route: "report", title: "Morning Report" },
  probe: { route: "report", title: `${CREW_NAME} probe` },
} as const satisfies Record<string, { readonly route: RouteName; readonly title: string }>;

export type MessageKind = keyof typeof MESSAGE_KINDS;

export const routeOf = (kind: MessageKind): RouteName => MESSAGE_KINDS[kind].route;
