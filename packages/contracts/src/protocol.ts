import { z } from 'zod';
import {
  ErrorInfoSchema,
  IdSchema,
  NameSchema,
  RelativePathSchema,
  TimestampSchema,
} from './common.js';
import { API_BASE_PATH } from './http.js';
import {
  SessionActivityPayloadSchema,
  SessionSyncPayloadSchema,
  SessionExitPayloadSchema,
  SessionInputPayloadSchema,
  SessionOutputPayloadSchema,
  SessionResizePayloadSchema,
  SessionStartPayloadSchema,
  SessionStartedPayloadSchema,
  SessionStopPayloadSchema,
} from './sessions.js';
import { BaseBranchSchema, GithubFullNameSchema } from './github.js';
import {
  AGENT_SESSION_CAPABILITY,
  AGENT_SESSION_STATUS_CAPABILITY,
  REPOSITORY_CLONE_CAPABILITY,
  REPOSITORY_INIT_CAPABILITY,
  REPOSITORY_PUSH_CAPABILITY,
} from './workers.js';

export const WORKER_CONNECT_PATH = `${API_BASE_PATH}/workers/connect`;
export const PROTOCOL_VERSION = 1;
export const MAX_WS_FRAME_BYTES = 256 * 1024;
export const REGISTRATION_TIMEOUT_MS = 5_000;
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_STALE_MS = 30_000;
export const RECONNECT_INITIAL_DELAY_MS = 500;
export const RECONNECT_MAX_DELAY_MS = 30_000;
// How long after dispatch the API still grants a credential for a clone.
export const CREDENTIAL_GRANT_WINDOW_MS = 900_000;
// How long the Worker waits for a reply to a credential request.
export const CREDENTIAL_REPLY_TIMEOUT_MS = 30_000;

const envelope = {
  protocolVersion: z.literal(PROTOCOL_VERSION),
  messageId: IdSchema,
};
const commandEnvelope = { ...envelope, commandId: IdSchema };
const emptyPayload = z.strictObject({});

export const CommitIdSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

// The branch every task works on; the Worker and the API both derive it from the task ID.
export const TASK_BRANCH_PATTERN = /^atlas\/task-[a-zA-Z0-9-]+$/;
export function taskBranchName(taskId: string): string {
  return `atlas/task-${taskId.replace(/[^a-zA-Z0-9-]/g, '') || 'task'}`;
}

// A closed list: the session summary's message carries the code, never free text.
export const TaskWorkErrorCodeSchema = z.enum([
  'invalid_branch',
  'unknown_worktree',
  'head_moved',
  'credential_refused',
  'credential_unavailable',
  'invalid_credential',
  'invalid_repository',
  'remote_changed',
  'push_rejected',
  'push_timeout',
  'push_interrupted',
  'git_failed',
  'push_lost',
  'github_unavailable',
  'repository_not_accessible',
  'no_base_branch',
  'pull_request_rejected',
]);

export const WorkerRegisterSchema = z.strictObject({
  ...envelope,
  type: z.literal('worker.register'),
  payload: z.strictObject({
    workerId: IdSchema,
    name: NameSchema,
    workspaceRoot: z.string(),
    // Workers that predate agent sessions advertise only repository initialization.
    // Workers that predate cloning omit the clone capability.
    capabilities: z.union([
      z.tuple([z.literal(REPOSITORY_INIT_CAPABILITY)]),
      z.tuple([z.literal(REPOSITORY_INIT_CAPABILITY), z.literal(AGENT_SESSION_CAPABILITY)]),
      z.tuple([
        z.literal(REPOSITORY_INIT_CAPABILITY),
        z.literal(AGENT_SESSION_CAPABILITY),
        z.literal(REPOSITORY_CLONE_CAPABILITY),
      ]),
      z.tuple([
        z.literal(REPOSITORY_INIT_CAPABILITY),
        z.literal(AGENT_SESSION_CAPABILITY),
        z.literal(REPOSITORY_CLONE_CAPABILITY),
        z.literal(AGENT_SESSION_STATUS_CAPABILITY),
      ]),
      z.tuple([
        z.literal(REPOSITORY_INIT_CAPABILITY),
        z.literal(AGENT_SESSION_CAPABILITY),
        z.literal(REPOSITORY_CLONE_CAPABILITY),
        z.literal(AGENT_SESSION_STATUS_CAPABILITY),
        z.literal(REPOSITORY_PUSH_CAPABILITY),
      ]),
    ]),
  }),
});

export const WorkerRegisteredSchema = z.strictObject({
  ...envelope,
  type: z.literal('worker.registered'),
  payload: z.strictObject({
    workerId: IdSchema,
    heartbeatIntervalMs: z.literal(HEARTBEAT_INTERVAL_MS),
  }),
});

export const WorkerHeartbeatSchema = z.strictObject({
  ...envelope,
  type: z.literal('worker.heartbeat'),
  payload: z.strictObject({ workerId: IdSchema }),
});

export const RepositoryInitCommandSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('command.dispatch'),
  payload: z.strictObject({
    kind: z.literal(REPOSITORY_INIT_CAPABILITY),
    projectId: IdSchema,
    relativePath: RelativePathSchema,
  }),
});

// The credential never travels in the command: the Worker asks for one by command ID.
export const RepositoryCloneCommandSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('command.dispatch'),
  payload: z.strictObject({
    kind: z.literal(REPOSITORY_CLONE_CAPABILITY),
    projectId: IdSchema,
    relativePath: RelativePathSchema,
    repository: GithubFullNameSchema,
  }),
});

export const CommandDispatchSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('command.dispatch'),
  payload: z.discriminatedUnion('kind', [
    RepositoryInitCommandSchema.shape.payload,
    RepositoryCloneCommandSchema.shape.payload,
  ]),
});

export const CredentialRequestSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('credential.request'),
  payload: emptyPayload,
});

export const CredentialGrantSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('credential.grant'),
  payload: z.strictObject({
    token: z.string().min(1),
    expiresAt: TimestampSchema,
    repository: GithubFullNameSchema,
  }),
});

export const CredentialRefusalSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('credential.refusal'),
  payload: ErrorInfoSchema,
});

export const CommandAcceptedSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('command.accepted'),
  payload: emptyPayload,
});

export const CommandOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('succeeded'), localPath: z.string() }),
  z.strictObject({
    status: z.enum(['failed', 'needs_attention']),
    error: ErrorInfoSchema,
  }),
]);

export const CommandResultSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('command.result'),
  payload: CommandOutcomeSchema,
});

export const CommandResultAckSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('command.result_ack'),
  payload: emptyPayload,
});

export const ProtocolErrorSchema = z.strictObject({
  ...envelope,
  commandId: IdSchema.optional(),
  type: z.literal('protocol.error'),
  payload: ErrorInfoSchema,
});

// Spike: agent terminal sessions.
export const SessionStartSchema = z.strictObject({
  ...envelope,
  type: z.literal('session.start'),
  payload: SessionStartPayloadSchema,
});
export const SessionInputSchema = z.strictObject({
  ...envelope,
  type: z.literal('session.input'),
  payload: SessionInputPayloadSchema,
});
export const SessionResizeSchema = z.strictObject({
  ...envelope,
  type: z.literal('session.resize'),
  payload: SessionResizePayloadSchema,
});
export const SessionStopSchema = z.strictObject({
  ...envelope,
  type: z.literal('session.stop'),
  payload: SessionStopPayloadSchema,
});
export const SessionStartedSchema = z.strictObject({
  ...envelope,
  type: z.literal('session.started'),
  payload: SessionStartedPayloadSchema,
});
export const SessionOutputSchema = z.strictObject({
  ...envelope,
  type: z.literal('session.output'),
  payload: SessionOutputPayloadSchema,
});
export const SessionExitSchema = z.strictObject({
  ...envelope,
  type: z.literal('session.exit'),
  payload: SessionExitPayloadSchema,
});
export const SessionActivityMessageSchema = z.strictObject({
  ...envelope,
  type: z.literal('session.activity'),
  payload: SessionActivityPayloadSchema,
});
export const SessionSyncMessageSchema = z.strictObject({
  ...envelope,
  type: z.literal('session.sync'),
  payload: SessionSyncPayloadSchema,
});

// The Worker reports the commit of a task branch. No text from the agent travels here.
export const SessionWorkSchema = z.strictObject({
  ...envelope,
  type: z.literal('session.work'),
  payload: z.strictObject({
    sessionId: IdSchema,
    head: CommitIdSchema.nullable(),
    ahead: z.int().min(0).max(1_000_000),
  }),
});

// The write token is not in this message: the Worker asks for it by command ID.
export const RepositoryPushSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('repository.push'),
  payload: z.strictObject({
    projectId: IdSchema,
    relativePath: RelativePathSchema,
    branch: z.string().regex(TASK_BRANCH_PATTERN),
    expectedHead: CommitIdSchema,
    lastPushedHead: CommitIdSchema.nullable(),
    // Set when the host may have no base branch yet: the Worker then also creates it there, at a
    // commit the task branch already contains, if the host has no branch of that name.
    baseBranch: BaseBranchSchema.optional(),
  }),
});

export const RepositoryPushResultSchema = z.strictObject({
  ...commandEnvelope,
  type: z.literal('repository.push.result'),
  payload: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('succeeded'),
      head: CommitIdSchema,
      // The base branch this push created on the host, when it did.
      createdBaseBranch: BaseBranchSchema.optional(),
    }),
    z.strictObject({ status: z.literal('failed'), code: TaskWorkErrorCodeSchema }),
  ]),
});

export const WorkerToApiMessageSchema = z.discriminatedUnion('type', [
  WorkerRegisterSchema,
  WorkerHeartbeatSchema,
  CommandAcceptedSchema,
  CommandResultSchema,
  CredentialRequestSchema,
  ProtocolErrorSchema,
  SessionStartedSchema,
  SessionOutputSchema,
  SessionExitSchema,
  SessionActivityMessageSchema,
  SessionSyncMessageSchema,
  SessionWorkSchema,
  RepositoryPushResultSchema,
]);

export const ApiToWorkerMessageSchema = z.discriminatedUnion('type', [
  WorkerRegisteredSchema,
  CommandDispatchSchema,
  CommandResultAckSchema,
  CredentialGrantSchema,
  CredentialRefusalSchema,
  ProtocolErrorSchema,
  SessionStartSchema,
  SessionInputSchema,
  SessionResizeSchema,
  SessionStopSchema,
  RepositoryPushSchema,
]);

export type TaskWorkErrorCode = z.infer<typeof TaskWorkErrorCodeSchema>;
export type SessionWork = z.infer<typeof SessionWorkSchema>;
export type RepositoryPush = z.infer<typeof RepositoryPushSchema>;
export type RepositoryPushResult = z.infer<typeof RepositoryPushResultSchema>;
export type SessionStarted = z.infer<typeof SessionStartedSchema>;
export type SessionOutput = z.infer<typeof SessionOutputSchema>;
export type SessionExit = z.infer<typeof SessionExitSchema>;
export type SessionActivityMessage = z.infer<typeof SessionActivityMessageSchema>;
export type SessionSyncMessage = z.infer<typeof SessionSyncMessageSchema>;

export type WorkerRegister = z.infer<typeof WorkerRegisterSchema>;
export type WorkerRegistered = z.infer<typeof WorkerRegisteredSchema>;
export type WorkerHeartbeat = z.infer<typeof WorkerHeartbeatSchema>;
export type RepositoryInitCommand = z.infer<typeof RepositoryInitCommandSchema>;
export type RepositoryCloneCommand = z.infer<typeof RepositoryCloneCommandSchema>;
export type CommandDispatch = z.infer<typeof CommandDispatchSchema>;
export type CredentialRequest = z.infer<typeof CredentialRequestSchema>;
export type CredentialGrant = z.infer<typeof CredentialGrantSchema>;
export type CredentialRefusal = z.infer<typeof CredentialRefusalSchema>;
export type CommandAccepted = z.infer<typeof CommandAcceptedSchema>;
export type CommandOutcome = z.infer<typeof CommandOutcomeSchema>;
export type CommandResult = z.infer<typeof CommandResultSchema>;
export type CommandResultAck = z.infer<typeof CommandResultAckSchema>;
export type ProtocolError = z.infer<typeof ProtocolErrorSchema>;
export type WorkerToApiMessage = z.infer<typeof WorkerToApiMessageSchema>;
export type ApiToWorkerMessage = z.infer<typeof ApiToWorkerMessageSchema>;
