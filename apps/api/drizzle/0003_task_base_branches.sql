CREATE TABLE task_base_branches (
  taskId TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
  repositoryId INTEGER NOT NULL,
  branch TEXT NOT NULL,
  createdAt TEXT NOT NULL
);
