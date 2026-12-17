import { AttemptStore } from "./attempts.js";
import { CheckpointStore } from "./checkpoints.js";
import { CommandStore } from "./commands.js";
import { inTransaction, openDatabase, type Database } from "./database.js";
import { DeliveryStore } from "./deliveries.js";
import { FindingStore } from "./findings.js";
import { IntentStore } from "./intents.js";
import { JobStore } from "./jobs.js";
import { Outbox } from "./outbox.js";
import { ReviewStore } from "./reviews.js";
import { RunStore } from "./runs.js";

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
