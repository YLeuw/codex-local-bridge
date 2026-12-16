export interface QueueReceipt {
  ownerDigest?: string;
  queueRowHash?: string;
  id?: string;
  state: 'pending' | 'complete' | 'uncertain' | 'rejected';
  operation?: string;
  at?: string;
  requestedAt?: string;
  result?: { threadId?: string; queuedId?: string; turnId?: string; status?: string };
}
export interface BridgeEvent {
  method: string;
  params: Record<string, unknown>;
}
export interface QueuedInputPart {
  type: string;
  text?: string;
  text_elements?: unknown[];
  [key: string]: unknown;
}
export interface QueuedMessage {
  id: string;
  source?: string;
  input?: QueuedInputPart[];
  [key: string]: unknown;
}
export interface QueueControlCapabilities {
  nativeControls?: boolean;
  nativeDispatch?: boolean;
  nativeRevision?: string;
  nativeReorder?: boolean;
}
export type QueueMethod =
  'thread/queue/list' | 'thread/queue/start' | 'thread/turns/list' | 'thread/loaded/list';
export interface QueueEntry {
  id: string;
  clientUserMessageId?: string;
}
export interface QueueReplies {
  'thread/queue/list': { data: QueueEntry[]; nextCursor?: string | null };
  'thread/queue/start': unknown;
  'thread/turns/list': { data: Array<{ id: string; status: string }> };
  'thread/loaded/list': { data: string[]; nextCursor?: string | null };
}
export interface QueueParams {
  'thread/queue/list': { threadId: string; limit?: number; cursor?: string | null };
  'thread/queue/start': { threadId: string; queuedSubmissionId: string };
  'thread/turns/list': {
    threadId: string;
    limit?: number;
    sortDirection?: 'asc' | 'desc';
    itemsView?: 'notLoaded';
  };
  'thread/loaded/list': { cursor?: string | null; limit?: number };
}
export type QueueObservationMethod = Exclude<QueueMethod, 'thread/queue/start'>;
/** Passive reads cannot acquire a native writer or activate a submission. */
export interface QueueObservationRpc {
  readonly epoch?: string | number;
  epochFor?(threadId: string): string | number | null | undefined;
  request<M extends QueueObservationMethod>(
    method: M,
    params: QueueParams[M]
  ): Promise<QueueReplies[M]>;
}
/** The lifecycle's explicitly supplied activation port adds only atomic queue start. */
export interface QueueRpc extends QueueObservationRpc {
  beginDelivery?(
    id: string,
    options: { expectedOwner: string }
  ): Promise<(action: () => Promise<unknown>) => Promise<unknown>>;
  request<M extends QueueMethod>(method: M, params: QueueParams[M]): Promise<QueueReplies[M]>;
}
export interface QueuePorts {
  rpc: QueueRpc;
  config: { nativeServerQueue?: boolean };
  getEditorQueue(): { failedThreads?(): Promise<string[]> } | undefined;
  getEditorHosts(): { observeServerQueue?(threadId: string): Promise<unknown> } | undefined;
  activeTurn(threadId: string): Promise<{ id: string } | null>;
  verifyTarget?(threadId: string): Promise<void>;
  attach(threadId: string): Promise<unknown>;
  isDisposed(): boolean;
  queueIdleMs: number;
}
export interface RequestRecord {
  id: string;
  rpcId: RpcId;
  method: string;
  params: Record<string, any>;
  status: 'pending' | 'sending' | 'unknown' | 'unverified';
  receivedAt: string;
}
export type RpcId = string | number | null;
export interface RequestEnvelope {
  id: RpcId;
  method: string;
  params: Record<string, any>;
}
export interface RequestSnapshot {
  /** Native-engine owner identity, not an account or a per-connection route revision. */
  ownerId: string;
  threadIds: string[];
  requestIds: RpcId[];
  complete: boolean;
}
export interface AnswerBody {
  threadId?: string;
  requestId: string;
  answers?: Record<string, string>;
  decision?: string;
  scope?: string;
  permissions?: unknown;
}
export type AnswerGuard = (
  write: (beforeWrite?: () => void) => Promise<unknown>
) => Promise<unknown>;
export interface RequestPorts {
  rpc: {
    epoch: number;
    respond(id: unknown, response: unknown): Promise<unknown>;
    canRespond?(id: unknown): boolean;
    captureAnswer?(id: RpcId, message: RequestEnvelope): Promise<AnswerGuard>;
    /** Callbacks still held by independent editor engines on fallback disconnect. */
    pendingRequests?(): RequestEnvelope[];
  };
  savedQuestions: import('./saved-questions.mjs').SavedQuestions;
  read(threadId: string): Promise<unknown>;
  send(
    threadId: string,
    input: { text: string; mode: 'queue'; requestId: string }
  ): Promise<unknown>;
  requestScope: string;
}
