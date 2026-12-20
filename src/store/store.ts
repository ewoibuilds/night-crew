import { AttemptStore } from "./attempts.js";
import { BaseTestRuns } from "./base-test-runs.js";
import { CheckpointStore } from "./checkpoints.js";
import { CommandStore } from "./commands.js";
import { inTransaction, openDatabase, type Database } from "./database.js";
import { DeliveryStore } from "./deliveries.js";
import { FindingStore } from "./findings.js";
import { IntentStore } from "./intents.js";
import { JobStore } from "./jobs.js";
import { MergeHolds } from "./merge-holds.js";
import { ModelOutages } from "./model-outages.js";
import { NightCounts } from "./night-counts.js";
import { NightHolds } from "./night-holds.js";
import { Outbox } from "./outbox.js";
import { RankingStore } from "./rankings.js";
import { ReviewStore } from "./reviews.js";
import { RoundStore } from "./rounds.js";
import { RunStore } from "./runs.js";
import { ServiceOutages } from "./service-outages.js";
import { SlackMessageStore } from "./slack-messages.js";
import { TokenStore } from "./tokens.js";

export class CrewStore {
  readonly jobs: JobStore;
  readonly attempts: AttemptStore;
  readonly findings: FindingStore;
  readonly commands: CommandStore;
  readonly intents: IntentStore;
  readonly checkpoints: CheckpointStore;
  readonly deliveries: DeliveryStore;
  readonly reviews: ReviewStore;
  readonly outbox: Outbox;
  readonly runs: RunStore;
  readonly rounds: RoundStore;
  readonly rankings: RankingStore;
  readonly tokens: TokenStore;
  readonly counts: NightCounts;
  readonly slack: SlackMessageStore;
  readonly holds: NightHolds;
  readonly outages: ModelOutages;
  readonly serviceOutages: ServiceOutages;
  readonly mergeHolds: MergeHolds;
  readonly baseTestRuns: BaseTestRuns;

  constructor(readonly db: Database) {
    this.jobs = new JobStore(db);
    this.attempts = new AttemptStore(db);
    this.findings = new FindingStore(db);
    this.commands = new CommandStore(db);
    this.intents = new IntentStore(db);
    this.checkpoints = new CheckpointStore(db);
    this.deliveries = new DeliveryStore(db);
    this.reviews = new ReviewStore(db);
    this.outbox = new Outbox(db);
    this.runs = new RunStore(db);
    this.rounds = new RoundStore(db);
    this.rankings = new RankingStore(db);
    this.tokens = new TokenStore(db);
    this.counts = new NightCounts(db);
    this.slack = new SlackMessageStore(db);
    this.holds = new NightHolds(db);
    this.outages = new ModelOutages(db);
    this.serviceOutages = new ServiceOutages(db);
    this.mergeHolds = new MergeHolds(db);
    this.baseTestRuns = new BaseTestRuns(db);
  }

  static open(file: string): CrewStore {
    return new CrewStore(openDatabase(file));
  }

  transaction<T>(work: () => T): T {
    return inTransaction(this.db, work);
  }

  close(): void {
    this.db.close();
  }
}
