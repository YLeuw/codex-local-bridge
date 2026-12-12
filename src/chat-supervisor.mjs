import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { visibleChildEvent, ChildOutputVisibility } from './child-output.mjs';
import { HttpError } from './journal.mjs';
import { checkId, checkText } from './validation.mjs';
import { readProtectedFile, writeProtectedFile } from './protected-storage.mjs';

export const publicSupervisorGroup = (group) => ({
  parentThreadId: group.parentThreadId,
  workspace: group.workspace,
  createdAt: group.createdAt,
  closed: group.closed,
  workers: group.workers.map(
    ({
      slot,
      title,
      state,
      threadId,
      turnId,
      previousState,
      waitingForInput,
      statusKnown,
      statusObserved,
      activeTurnId
    }) => ({
      slot,
      title,
      state,
      threadId,
      turnId,
      waitingForInput: waitingForInput === true,
      statusKnown: statusKnown === true,
      statusObserved: statusObserved === true,
      activeTurnId: statusKnown === true && typeof activeTurnId === 'string' ? activeTurnId : null,
      ...(previousState ? { previousState } : {})
    })
  )
});
const uncertain = () =>
  new HttpError(
    409,
    'A supervisor action needs reconciliation; it will not be automatically repeated.',
    'delivery_unknown'
  );

// Real app-server chats, never native Codex subagents. All control entry points
// are authenticated/signed by the server before reaching this component.
export class BridgeSupervisor {
  constructor({
    runtime,
    cipher,
    service,
    emit = () => {},
    freeMemory = () => os.freemem(),
    allowLowMemory = process.env.CODEX_BRIDGE_SUPERVISOR_ALLOW_LOW_MEMORY === '1',
    reserveBytes = 1024 ** 3,
    workerBytes = 128 * 1024 ** 2,
    isMaintenance = () => false
  }) {
    Object.assign(this, {
      file: path.join(runtime, 'supervisors.json'),
      cipher,
      service,
      emit,
      freeMemory,
      allowLowMemory,
      reserveBytes,
      workerBytes,
      isMaintenance
    });
    this.operation = Promise.resolve();
    this.groups = [];
    this.childVisibility = new ChildOutputVisibility();
    this.observations = new WeakMap();
    this.reconciliations = new WeakMap();
    if (fs.existsSync(this.file)) {
      const state = JSON.parse(readProtectedFile(this.file, cipher));
      if (state.version !== 1 || !Array.isArray(state.groups) || state.groups.length > 200)
        throw Error('Unsupported supervisor state; existing chats were not changed.');
      this.groups = state.groups;
      for (const group of this.groups)
        for (const worker of group.workers) {
          worker.statusKnown = false;
          worker.activeTurnId = null;
          if (['creating', 'starting', 'sending'].includes(worker.state))
            worker.state = 'uncertain';
        }
    }
  }
  save() {
    try {
      writeProtectedFile(
        this.file,
        Buffer.from(JSON.stringify({ version: 1, groups: this.groups })),
        this.cipher
      );
    } catch {
      this.storageError = true;
      throw new HttpError(503, 'Supervisor storage is unavailable. Existing chats were kept.');
    }
  }
  serial(action) {
    const operation = this.operation.then(() => {
      if (this.storageError)
        throw new HttpError(503, 'Supervisor storage needs repair before further actions.');
      return action();
    });
    this.operation = operation.catch(() => {});
    return operation;
  }
  async list(parentThreadId) {
    if (parentThreadId !== undefined) checkId(parentThreadId);
    await Promise.all(
      this.groups
        .filter((g) => !g.closed && (!parentThreadId || g.parentThreadId === parentThreadId))
        .map((g) => this.reconcile(g))
    );
    return {
      data: this.groups
        .filter((g) => !parentThreadId || g.parentThreadId === parentThreadId)
        .map(publicSupervisorGroup),
      memory: this.memory()
    };
  }
  reconcile(group) {
    if (this.reconciliations.has(group)) return this.reconciliations.get(group);
    const service = this.service(),
      operation = this.operation;
    const pending = Promise.all(
      group.workers.map(async (worker) => {
        if (
          !worker.threadId ||
          ['reserved', 'creating', 'starting', 'sending'].includes(worker.state)
        )
          return;
        const before = JSON.stringify(worker),
          observation = this.observations.get(worker);
        let state = worker.state,
          turnId = worker.turnId,
          statusKnown = false,
          statusObserved = false,
          activeTurnId = null;
        try {
          const { thread } = await service.rpc.request(
            'thread/read',
            { threadId: worker.threadId, includeTurns: false },
            2000
          );
          if (thread?.id !== worker.threadId) throw Error('Child status unavailable');
          const turns = await service.rpc.request(
            'thread/turns/list',
            { threadId: worker.threadId, limit: 3, sortDirection: 'desc', itemsView: 'notLoaded' },
            2000
          );
          const latest = turns.data?.[0],
            active = latest?.status === 'inProgress' ? latest : null;
          if (active && thread.status?.type === 'active') {
            activeTurnId = active.id;
            turnId = active.id;
            if (worker.state !== 'uncertain') statusKnown = true;
          }
          if (worker.state !== 'uncertain' && worker.state !== 'queued') {
            if (active) {
              state = 'running';
              turnId = active.id;
              statusKnown = thread.status?.type === 'active';
              statusObserved = !statusKnown;
            } else if (
              thread.status?.type === 'idle' ||
              (['completed', 'failed', 'interrupted'].includes(latest?.status) &&
                thread.status?.type !== 'active')
            ) {
              state =
                latest?.status === 'failed'
                  ? 'failed'
                  : latest?.status === 'interrupted'
                    ? 'stopped'
                    : 'idle';
              statusKnown = true;
            }
          } else if (worker.state === 'queued' && service.waitingQueues?.has(worker.threadId))
            statusKnown = true;
        } catch {
          /* Keep delivery state and label the last observation unavailable. */
        }
        if (
          group.closed ||
          this.service() !== service ||
          this.operation !== operation ||
          this.observations.get(worker) !== observation ||
          JSON.stringify(worker) !== before
        )
          return;
        Object.assign(worker, { state, turnId, statusKnown, statusObserved, activeTurnId });
        if (JSON.stringify(worker) !== before) this.changed(group, true);
      })
    ).finally(() => this.reconciliations.delete(group));
    this.reconciliations.set(group, pending);
    return pending;
  }
  memory(count = 0) {
    const availableBytes = this.freeMemory(),
      requiredBytes = this.reserveBytes + count * this.workerBytes;
    return {
      availableBytes,
      requiredBytes,
      sufficient: availableBytes >= requiredBytes,
      lowMemoryAllowed: this.allowLowMemory === true,
      reserveBytes: this.reserveBytes,
      perWorkerBytes: this.workerBytes
    };
  }
  group(parentThreadId) {
    checkId(parentThreadId);
    const group = this.groups.find((g) => g.parentThreadId === parentThreadId && !g.closed);
    if (!group) throw new HttpError(404, 'No open Bridge supervisor team for this chat.');
    return group;
  }
  changed(group, passive = false) {
    if (passive && this.isMaintenance()) this.dirty = true;
    else this.save();
    this.emit({
      method: 'bridge/supervisorChanged',
      params: { threadId: group.parentThreadId, group: publicSupervisorGroup(group) }
    });
  }
  flush() {
    if (this.dirty && !this.isMaintenance()) {
      this.save();
      this.dirty = false;
    }
  }
  create(body) {
    return this.serial(async () => {
      if (body.activation !== 'bridge-supervisor')
        throw new HttpError(
          400,
          'Explicit Bridge supervisor activation is required. Native Codex agents are unchanged.'
        );
      checkId(body.parentThreadId);
      if (!Array.isArray(body.workers) || body.workers.length < 1 || body.workers.length > 3)
        throw new HttpError(400, 'Choose one to three real subchats.');
      for (const task of body.workers) {
        checkText(task.text);
        if (typeof task.title !== 'string' || !task.title.trim() || task.title.length > 120)
          throw new HttpError(400, 'Each subchat needs a short title.');
      }
      if (this.groups.some((g) => g.workers.some((w) => w.threadId === body.parentThreadId)))
        throw new HttpError(403, 'A worker cannot create another supervisor team.');
      if (this.groups.some((g) => !g.closed && g.parentThreadId === body.parentThreadId))
        throw new HttpError(
          409,
          'An open supervisor team already exists for this chat. Reuse its subchats or close that team first.'
        );
      if (this.groups.length >= 200)
        throw new HttpError(
          409,
          'The supervisor archive needs reviewed maintenance before creating another team.'
        );
      if (!this.memory(body.workers.length).sufficient && this.allowLowMemory !== true)
        throw new HttpError(
          409,
          'Not enough available memory for the requested subchats. No chats were started.',
          'supervisor_memory_low'
        );
      const service = this.service();
      if (
        !service ||
        !service.config.workspaces.some(
          (w) =>
            typeof body.workspace === 'string' &&
            path.resolve(w).toLowerCase() === path.resolve(body.workspace).toLowerCase()
        )
      )
        throw new HttpError(400, 'Choose a configured workspace.');
      // Passive metadata read: the supervising editor keeps its existing writer.
      const parent = await service.rpc.request('thread/read', {
        threadId: body.parentThreadId,
        includeTurns: false
      });
      if (!parent?.thread || parent.thread.id !== body.parentThreadId)
        throw new HttpError(404, 'The main chat was not found.');
      const group = {
        parentThreadId: body.parentThreadId,
        workspace: body.workspace,
        createdAt: new Date().toISOString(),
        closed: false,
        workers: body.workers.map((task, index) => ({
          slot: index + 1,
          title: task.title.trim(),
          taskText: task.text,
          state: 'reserved',
          threadId: null,
          turnId: null
        }))
      };
      this.groups.push(group);
      this.changed(group);
      for (let index = 0; index < group.workers.length; index++) {
        const worker = group.workers[index];
        worker.state = 'creating';
        this.changed(group);
        try {
          const result = await service.create(
            {
              workspace: body.workspace,
              title: 'Bridge worker · ' + worker.title,
              text: body.workers[index].text
            },
            {
              onCreated: (id) => {
                worker.threadId = id;
                worker.state = 'starting';
                this.changed(group);
              }
            }
          );
          worker.threadId = result.threadId;
          worker.turnId = result.turnId;
          if (['creating', 'starting'].includes(worker.state))
            worker.state = result.status === 'completed' ? 'idle' : 'running';
          this.changed(group);
        } catch (error) {
          worker.threadId = error.threadId || worker.threadId;
          worker.state = 'uncertain';
          this.changed(group);
          throw uncertain(error);
        }
      }
      return publicSupervisorGroup(group);
    });
  }
  add(parentThreadId, body) {
    return this.serial(async () => {
      if (body.activation !== 'bridge-supervisor')
        throw new HttpError(400, 'Explicit Bridge supervisor activation is required.');
      if (!Array.isArray(body.workers) || body.workers.length < 1 || body.workers.length > 3)
        throw new HttpError(400, 'Choose one to three additional subchats.');
      // Capture and validate the entire batch before reserving slots or creating
      // a chat. Existing workers, including active turns, retain their state.
      const tasks = body.workers.map((task) => {
        checkText(task.text);
        if (typeof task.title !== 'string' || !task.title.trim() || task.title.length > 120)
          throw new HttpError(400, 'Each subchat needs a short title.');
        return { title: task.title.trim(), text: task.text };
      });
      const group = this.group(parentThreadId);
      if (group.workers.length + tasks.length > 3)
        throw new HttpError(409, 'A supervisor team can contain at most three subchats.');
      if (!this.memory(tasks.length).sufficient && this.allowLowMemory !== true)
        throw new HttpError(
          409,
          'Not enough available memory for additional subchats.',
          'supervisor_memory_low'
        );
      const service = this.service(),
        epoch = service?.rpc?.epoch;
      if (
        !service?.config.workspaces.some(
          (w) => path.resolve(w).toLowerCase() === path.resolve(group.workspace).toLowerCase()
        )
      )
        throw new HttpError(400, 'Choose a configured workspace.');
      const { thread } = await service.rpc.request(
        'thread/read',
        { threadId: parentThreadId, includeTurns: false },
        2000
      );
      const current = () =>
        this.service() === service &&
        service.rpc.epoch === epoch &&
        this.groups.find((g) => g.parentThreadId === parentThreadId && !g.closed) === group;
      if (
        !current() ||
        thread?.id !== parentThreadId ||
        thread.archived === true ||
        typeof thread.cwd !== 'string' ||
        !path.isAbsolute(thread.cwd) ||
        path.resolve(thread.cwd).toLowerCase() !== path.resolve(group.workspace).toLowerCase()
      )
        throw new HttpError(409, 'The supervising chat or its workspace could not be verified.');
      const added = tasks.map((task, index) => ({
        slot: group.workers.length + index + 1,
        title: task.title,
        taskText: task.text,
        creationRequestId: body.requestId,
        state: 'reserved',
        threadId: null,
        turnId: null
      }));
      // Persist every reservation before the first external effect. Unknown
      // creation outcomes occupy capacity after restart and are never retried.
      group.workers.push(...added);
      this.changed(group);
      for (let index = 0; index < added.length; index++) {
        const worker = added[index];
        if (!current()) throw uncertain();
        worker.state = 'creating';
        this.changed(group);
        try {
          const result = await service.create(
            {
              workspace: group.workspace,
              title: 'Bridge worker · ' + worker.title,
              text: tasks[index].text
            },
            {
              onCreated: (id) => {
                worker.threadId = id;
                worker.state = 'starting';
                this.changed(group);
              }
            }
          );
          worker.threadId = result.threadId;
          if (!current()) throw uncertain();
          if (['creating', 'starting'].includes(worker.state)) {
            worker.turnId = result.turnId;
            worker.state = result.status === 'completed' ? 'idle' : 'running';
          }
          // Notifications can finish the initial turn and start another one
          // before creation acknowledges. Keep their newer control identity.
          worker.turnId ??= result.turnId;
          this.changed(group);
        } catch (error) {
          worker.threadId = error.threadId || worker.threadId;
          worker.state = 'uncertain';
          this.changed(group);
          throw uncertain();
        }
      }
      return publicSupervisorGroup(group);
    });
  }
  reopen(parentThreadId, body) {
    return this.serial(async () => {
      checkId(parentThreadId);
      if (body.activation !== 'bridge-supervisor')
        throw new HttpError(400, 'Explicit Bridge supervisor activation is required.');
      if (
        !Array.isArray(body.workerThreadIds) ||
        body.workerThreadIds.length < 1 ||
        body.workerThreadIds.length > 3
      )
        throw new HttpError(400, 'Choose the exact existing one to three subchats.');
      for (const id of body.workerThreadIds) checkId(id);
      const ids = new Set(body.workerThreadIds);
      if (ids.size !== body.workerThreadIds.length)
        throw new HttpError(400, 'Choose distinct existing subchats.');
      if (this.groups.some((g) => g.workers.some((w) => w.threadId === parentThreadId)))
        throw new HttpError(403, 'A worker cannot reopen another supervisor team.');
      if (this.groups.some((g) => !g.closed && g.parentThreadId === parentThreadId))
        throw new HttpError(409, 'An open supervisor team already exists for this chat.');
      if (this.groups.some((g) => !g.closed && g.workers.some((w) => ids.has(w.threadId))))
        throw new HttpError(409, 'An existing subchat already belongs to an open team.');
      const service = this.service();
      if (
        typeof body.workspace !== 'string' ||
        !path.isAbsolute(body.workspace) ||
        !service?.config.workspaces.some(
          (w) => path.resolve(w).toLowerCase() === path.resolve(body.workspace).toLowerCase()
        )
      )
        throw new HttpError(400, 'Choose a configured workspace.');
      const candidates = this.groups.filter(
        (g) =>
          g.closed === true &&
          g.parentThreadId === parentThreadId &&
          path.resolve(g.workspace).toLowerCase() === path.resolve(body.workspace).toLowerCase() &&
          g.workers.length === ids.size &&
          g.workers.every((w) => ids.has(w.threadId))
      );
      if (candidates.length !== 1)
        throw new HttpError(409, 'Choose one known closed team with its exact original subchats.');
      const group = candidates[0];
      if (
        group.workers.some(
          (w) =>
            !['idle', 'failed', 'stopped'].includes(w.state) || w.pendingTask || w.waitingForInput
        )
      )
        throw new HttpError(409, 'Reconcile existing subchat delivery before reopening the team.');
      if (!this.memory(group.workers.length).sufficient && this.allowLowMemory !== true)
        throw new HttpError(
          409,
          'Not enough available memory to reopen the subchats.',
          'supervisor_memory_low'
        );
      const before = JSON.stringify(group);
      // Reopening changes only Bridge membership. Do not resume a writer,
      // recreate a chat, replace a pending request, or submit another prompt.
      for (const threadId of [parentThreadId, ...group.workers.map((w) => w.threadId)]) {
        const { thread } = await service.rpc.request(
          'thread/read',
          { threadId, includeTurns: false },
          2000
        );
        if (
          this.service() !== service ||
          JSON.stringify(group) !== before ||
          thread?.id !== threadId ||
          thread.archived === true ||
          typeof thread.cwd !== 'string' ||
          !path.isAbsolute(thread.cwd) ||
          path.resolve(thread.cwd).toLowerCase() !== path.resolve(group.workspace).toLowerCase()
        )
          throw new HttpError(409, 'The original chats or their workspace could not be verified.');
      }
      group.closed = false;
      try {
        this.changed(group);
      } catch (error) {
        group.closed = true;
        throw error;
      }
      return publicSupervisorGroup(group);
    });
  }
  prompt(parentThreadId, body) {
    return this.serial(async () => {
      const group = this.group(parentThreadId),
        worker = group.workers.find((w) => w.threadId === body.threadId);
      if (
        !worker ||
        ['reserved', 'creating', 'starting', 'sending', 'uncertain'].includes(worker.state)
      )
        throw new HttpError(409, 'Choose a known subchat with reconciled delivery state.');
      checkText(body.text);
      const previous = worker.state;
      worker.state = 'sending';
      worker.pendingTask = { text: body.text, requestId: body.requestId };
      const eventVersion = worker.eventVersion || 0;
      const previousTurnId = worker.turnId;
      this.changed(group);
      try {
        const result = await this.service().send(worker.threadId, {
          text: body.text,
          mode: 'queue',
          requestId: body.requestId
        });
        // A fast turn can start and finish before admission acknowledges it.
        if ((worker.eventVersion || 0) === eventVersion || worker.turnId === previousTurnId)
          worker.state = result.turnId ? 'running' : 'queued';
        worker.turnId = result.turnId || worker.turnId;
        delete worker.pendingTask;
        this.changed(group);
        return result;
      } catch (error) {
        // Even a disconnected caller cannot authorize a duplicate worker task.
        worker.state = 'uncertain';
        worker.previousState = previous;
        this.changed(group);
        throw uncertain(error);
      }
    });
  }
  close(parentThreadId) {
    return this.serial(async () => {
      const group = this.group(parentThreadId);
      if (
        group.workers.some(
          (w) => w.waitingForInput || !['idle', 'failed', 'stopped', 'reserved'].includes(w.state)
        )
      )
        throw new HttpError(
          409,
          'Finish or explicitly stop running subchats and reconcile uncertain actions before closing the team.'
        );
      group.closed = true;
      for (const worker of group.workers) delete worker.taskText;
      this.changed(group);
      return publicSupervisorGroup(group);
    });
  }
  stop(parentThreadId, body) {
    return this.serial(async () => {
      const group = this.group(parentThreadId),
        worker = group.workers.find((w) => w.threadId === body.threadId);
      if (!worker || !body.turnId || worker.turnId !== body.turnId)
        throw new HttpError(409, 'The subchat turn changed. Refresh before stopping it.');
      const result = await this.service().stop(worker.threadId, body.turnId);
      // An acknowledgement belongs to that exact turn, never a later native
      // turn or a pending task whose delivery still needs reconciliation.
      if (worker.turnId === body.turnId) {
        if (worker.state !== 'uncertain') worker.state = 'stopped';
        worker.activeTurnId = null;
      }
      this.changed(group);
      return result;
    });
  }
  unavailable(group, worker) {
    this.observations.set(worker, (this.observations.get(worker) || 0) + 1);
    worker.activeTurnId = null;
    if (worker.statusKnown !== false) {
      worker.statusKnown = false;
      this.changed(group, true);
    }
  }
  observe(event) {
    if (event.method === 'bridge/disconnected') {
      this.childVisibility.clear();
      for (const group of this.groups)
        if (!group.closed)
          for (const worker of group.workers) if (worker.threadId) this.unavailable(group, worker);
      return;
    }
    const id = event.params?.threadId || event.params?.thread?.id;
    if (!id || event.method.startsWith('bridge/supervisor')) return;
    const group = this.groups.find((g) => !g.closed && g.workers.some((w) => w.threadId === id));
    if (!group) return;
    const worker = group.workers.find((w) => w.threadId === id),
      turn = event.params?.turn;
    if (['bridge/approval', 'bridge/requestResolved'].includes(event.method)) {
      worker.waitingForInput = Boolean(this.service()?.approvalViews?.(id)?.length);
      this.changed(group, true);
    }
    if (
      event.method === 'thread/status/changed' &&
      Array.isArray(event.params.status?.activeFlags)
    ) {
      worker.waitingForInput = event.params.status.activeFlags.includes('waitingOnApproval');
      this.changed(group, true);
    }
    if (event.method === 'bridge/ownerChanged') {
      this.childVisibility.forget(id);
      this.unavailable(group, worker);
      return;
    }
    if (event.method === 'turn/started') {
      worker.waitingForInput = false;
      worker.eventVersion = (worker.eventVersion || 0) + 1;
      this.observations.set(worker, (this.observations.get(worker) || 0) + 1);
      worker.statusKnown = true;
      worker.statusObserved = false;
      worker.state = 'running';
      worker.turnId = turn?.id || event.params.turnId;
      worker.activeTurnId = worker.turnId;
      this.changed(group, true);
    } else if (
      event.method === 'turn/completed' &&
      (!worker.turnId || worker.turnId === (turn?.id || event.params.turnId))
    ) {
      worker.eventVersion = (worker.eventVersion || 0) + 1;
      worker.waitingForInput = false;
      worker.activeTurnId = null;
      this.observations.set(worker, (this.observations.get(worker) || 0) + 1);
      worker.statusKnown = worker.state !== 'queued';
      worker.statusObserved = false;
      if (worker.state !== 'queued')
        worker.state =
          turn?.status === 'failed'
            ? 'failed'
            : turn?.status === 'interrupted'
              ? 'stopped'
              : 'idle';
      this.changed(group, true);
    }
    const output = visibleChildEvent(
      event,
      (item) => this.service()?.publicItem?.(id, item, event.params?.turnId) || item,
      this.service()?.childVisibility || this.childVisibility
    );
    if (output) {
      this.emit({
        method: 'bridge/supervisorActivity',
        params: {
          threadId: group.parentThreadId,
          childThreadId: id,
          title: worker.title,
          method: event.method,
          output,
          turnId: worker.turnId
        }
      });
    }
  }
}
