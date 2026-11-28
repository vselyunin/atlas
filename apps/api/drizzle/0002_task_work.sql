CREATE TABLE task_work (
  taskId TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
  repositoryId INTEGER NOT NULL,
  reportedHead TEXT,
  reportedAhead INTEGER NOT NULL DEFAULT 0,
  pushedHead TEXT,
  lostHead TEXT,
  pendingCommandId TEXT,
  pendingWorkerId TEXT,
  pendingHead TEXT,
  pendingDeadline TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  nextAttemptAt TEXT,
  errorCode TEXT,
  errorAt TEXT,
  prNumber INTEGER,
  prUrl TEXT,
  prState TEXT,
  prHead TEXT,
  unreachableRounds INTEGER NOT NULL DEFAULT 0,
  updatedAt TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX task_work_pending_command ON task_work(pendingCommandId);
