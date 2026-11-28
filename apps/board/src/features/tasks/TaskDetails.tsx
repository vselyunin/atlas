import { Select } from '../../components/ui/select';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { TaskResponseSchema, TaskStatusSchema, TASK_STATUS_LABELS } from '@atlas/contracts';
import type {
  Task,
  TaskCreate,
  TaskChanges,
  Worker,
  Version,
  TaskStatus,
  SessionSummary,
} from '@atlas/contracts';
import { Dialog } from '../../components/ui/dialog';
import { request, errorMessage } from '../../lib/api';
import { mayEnterDone } from '../board/doneByMerge';
import { PullRequestNote } from '../sessions/PullRequestNote';
import { TaskSession } from '../sessions/TaskSession';
import type { SessionMessage } from '../sessions/useTaskSession';
import { TaskFields } from './TaskFields';

export function TaskDetails({
  task,
  workers,
  versions,
  onClose,
  onMove,
  moving,
  summary,
  doneByMerge,
}: {
  task: Task;
  workers: Worker[];
  versions: Version[];
  onClose: () => void;
  onMove: (task: Task, status: TaskStatus, before: string | null) => void;
  moving: boolean;
  summary?: SessionSummary;
  doneByMerge?: boolean;
}) {
  const [draft, setDraft] = useState<TaskCreate>(() => ({
    title: task.title,
    description: task.description,
    type: task.type,
    priority: task.priority,
    assigneeId: task.assigneeId,
  }));
  const [versionId, setVersionId] = useState(task.versionId);
  const editable = task.status === 'backlog' || task.status === 'todo';
  const [saved, setSaved] = useState(false);
  const client = useQueryClient();
  const [session, setSession] = useState<SessionMessage | null>(null);
  const mutation = useMutation({
    mutationFn: () => {
      const changes: TaskChanges = editable
        ? { ...draft, versionId }
        : { description: draft.description };
      return request(`/tasks/${task.id}`, TaskResponseSchema, {
        method: 'PATCH',
        body: JSON.stringify({ expectedRevision: task.revision, changes }),
      });
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['tasks', task.projectId] });
      setSaved(true);
      if (versionId !== task.versionId) onClose();
    },
    onError: () => {
      void client.invalidateQueries({ queryKey: ['tasks', task.projectId] });
    },
  });
  return (
    <Dialog
      panel
      title="Task details"
      description={`${task.id.slice(0, 8).toUpperCase()} · ${TASK_STATUS_LABELS[task.status]}`}
      onClose={onClose}
    >
      <TaskSession taskId={task.id} taskStatus={task.status} onInfo={setSession} />
      <PullRequestNote summary={summary} doneByMerge={doneByMerge} />
      <label className="status-field">
        Status
        <Select
          aria-label="Status"
          value={task.status}
          disabled={moving || mutation.isPending || summary?.locked === true}
          onChange={(e) => onMove(task, TaskStatusSchema.parse(e.target.value), null)}
        >
          {TaskStatusSchema.options
            .filter((status) => !(doneByMerge && status === 'done' && !mayEnterDone(task, summary)))
            .map((status) => (
              <option key={status} value={status}>
                {TASK_STATUS_LABELS[status]}
              </option>
            ))}
        </Select>
      </label>
      <p className="field-note">
        {editable
          ? 'All fields are editable in Backlog and To do.'
          : task.status === 'done'
            ? 'Done tasks are read-only. Move to Backlog or To do to make changes.'
            : 'Only the description can be edited here. Move to Backlog or To do to change other fields.'}
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!mutation.isPending && task.status !== 'done') mutation.mutate();
        }}
      >
        <fieldset disabled={mutation.isPending || moving}>
          <TaskFields
            value={draft}
            onChange={(next) => {
              setDraft(next);
              setSaved(false);
            }}
            workers={workers}
            locked={!editable}
            descriptionLocked={task.status === 'done'}
            versions={versions}
            versionId={versionId}
            onVersionChange={setVersionId}
          />
        </fieldset>
        {session && session.state !== 'none' && (
          <p className="field-note">
            The agent got the description when its session first started. Later edits do not reach
            it.
          </p>
        )}
        <p className="field-note">Assignment records responsibility. It does not start work.</p>
        {mutation.error && (
          <p role="alert" className="error">
            {errorMessage(mutation.error)} Your draft has been kept.
          </p>
        )}
        {saved && (
          <p role="status" className="success">
            Changes saved.
          </p>
        )}
        <div className="form-actions">
          <button
            className="button primary"
            disabled={task.status === 'done' || mutation.isPending || moving || !draft.title.trim()}
          >
            {mutation.isPending ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
