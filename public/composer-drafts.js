// Private content stays in memory until the authenticated server encrypts it.
/** @typedef {import('./composer-attempts.js').ComposerCapture} ComposerCapture */
/** @typedef {Readonly<{clearedVersion?:number,confirmationRevision?:string|null}>} DeliveryRevisionOptions */
/** @typedef {Readonly<{expectedRevision:string|null,session?:object|null,version?:number}>} DeliveryRevisionProof */
/** @typedef {Readonly<{text:string,attachments:readonly string[],revision:string|null,nativeSync?:string|null}>} RetiredDraft */
/** @typedef {Readonly<{status:'acknowledged'|'draft_changed',draftRetirement?:Readonly<{baseRevision:string|null}>,draft?:RetiredDraft|null}>} DraftDeliveryAcknowledgment */
export class ComposerDrafts {
  constructor({ api, capture, restore, notice, onState = () => {} }) {
    Object.assign(this, { api, capture, restore, notice, onState });
    this.current = null;
    this.kept = new Map();
    this.saves = new Map();
    this.persisted = new WeakMap();
    this.keptOwners = new WeakMap();
    this.deliveryProofs = new WeakMap();
    this.reads = new WeakMap();
  }
  keep(threadId, value, session, version) {
    this.kept.set(threadId, value);
    this.keptOwners.set(value, { session, version });
  }
  /**
   * @param {ComposerCapture} capture
   * @param {DeliveryRevisionOptions} options
   * @returns {Promise<DeliveryRevisionProof|null>}
   */
  async deliveryRevision(capture, options = {}) {
    const { clearedVersion } = options;
    const session = capture?.session;
    if (Object.hasOwn(options, 'confirmationRevision')) {
      const revision = options.confirmationRevision;
      if (revision !== null && (typeof revision !== 'string' || !revision || revision.length > 200))
        return null;
      const proof = Object.freeze({
        expectedRevision: revision,
        session,
        version: session?.changeVersion
      });
      this.deliveryProofs.set(proof, {
        metadataOnly: true,
        saved: session && this.persisted.get(session),
        captureVersion: capture.version
      });
      return proof;
    }
    const owns = () =>
      session &&
      Number.isSafeInteger(capture.version) &&
      (session.changeVersion === capture.version ||
        (Number.isSafeInteger(clearedVersion) && session.changeVersion === clearedVersion));
    if (!owns()) return null;
    // This promise belongs to the captured session, not a reopened chat or the
    // current editor's save. A newer edit invalidates ownership after the await.
    if (session.saving) await session.saving;
    if (!owns()) return null;
    const saved = this.persisted.get(session);
    const absent = saved && saved.revision === null && !saved.text && !saved.attachments.length;
    if (
      !saved ||
      saved.revision !== session.expectedRevision ||
      (!absent &&
        (saved.text !== capture.text ||
          JSON.stringify(saved.attachments) !== JSON.stringify(capture.attachments)))
    )
      return null;
    const kept = this.kept.get(session.threadId),
      owner = kept && this.keptOwners.get(kept);
    if (owner?.session === session && owner.version > capture.version) return null;
    if (owner && owner.session !== session) {
      const previousSaved = this.persisted.get(owner.session);
      if (
        kept.pending ||
        !previousSaved ||
        previousSaved.revision !== saved.revision ||
        kept.text !== capture.text ||
        JSON.stringify(kept.attachments) !== JSON.stringify(capture.attachments)
      )
        return null;
    }
    const proof = Object.freeze({
      expectedRevision: saved.revision,
      session,
      version: session.changeVersion
    });
    this.deliveryProofs.set(proof, {
      saved,
      kept,
      captureVersion: capture.version,
      text: capture.text,
      attachments: [...capture.attachments]
    });
    return proof;
  }
  /**
   * @param {ComposerCapture} capture
   * @param {DeliveryRevisionProof|null} proof
   * @param {DraftDeliveryAcknowledgment} result
   * @returns {void}
   */
  retiredDelivery(capture, proof, result) {
    const owned = proof && this.deliveryProofs.get(proof),
      session = capture?.session;
    if (
      !owned ||
      proof.session !== session ||
      owned.captureVersion !== capture.version ||
      result?.status !== 'acknowledged' ||
      !result.draftRetirement ||
      !Object.hasOwn(result.draftRetirement, 'baseRevision') ||
      result.draftRetirement.baseRevision !== proof.expectedRevision ||
      !session ||
      this.persisted.get(session) !== owned.saved ||
      session.expectedRevision !== proof.expectedRevision
    )
      return;
    this.deliveryProofs.delete(proof);
    const draft = result.draft ?? { text: '', attachments: [], revision: null };
    const replacement = {
      text: draft.text || '',
      attachments: [...(draft.attachments || [])],
      pending: false
    };
    // The CAS advanced our known persisted revision even if the user has since
    // typed again. Rebase that metadata without touching their newer RAM draft.
    session.expectedRevision = draft.revision ?? null;
    session.nativeSync = draft.nativeSync ?? session.nativeSync;
    this.persisted.set(session, {
      ...replacement,
      revision: session.expectedRevision,
      version: proof.version
    });
    if (owned.metadataOnly) return;
    const reading = this.current?.threadId === session.threadId && this.reads.get(this.current);
    if (reading)
      reading.retirement = {
        baseRevision: proof.expectedRevision,
        draft: { ...draft, attachments: [...(draft.attachments || [])] },
        text: owned.text,
        attachments: owned.attachments
      };
    if (session.changeVersion !== proof.version) return;
    const currentKept = this.kept.get(session.threadId);
    if (currentKept && currentKept !== owned.kept) return;
    this.keep(session.threadId, replacement, session, proof.version);
    const active = this.current,
      activeSaved = active && this.persisted.get(active);
    if (
      active &&
      active !== session &&
      active.threadId === session.threadId &&
      !active.saving &&
      active.expectedRevision === proof.expectedRevision &&
      activeSaved?.revision === proof.expectedRevision &&
      activeSaved.text === owned.text &&
      JSON.stringify(activeSaved.attachments) === JSON.stringify(owned.attachments)
    ) {
      active.expectedRevision = draft.revision ?? null;
      active.nativeSync = draft.nativeSync ?? active.nativeSync;
      this.persisted.set(active, {
        ...replacement,
        revision: active.expectedRevision,
        version: activeSaved.version
      });
      const current = this.capture();
      if (
        !active.edits &&
        active.changeVersion === activeSaved.version &&
        current.text === owned.text &&
        JSON.stringify(current.attachments) === JSON.stringify(owned.attachments)
      )
        this.restore(replacement);
    }
    if (this.current === session) {
      const current = this.capture();
      const original =
        current.text === owned.text &&
        JSON.stringify(current.attachments) === JSON.stringify(owned.attachments);
      const cleared = !current.text && !current.attachments.length;
      if (original || cleared) {
        this.restore(replacement);
        session.edits = 0;
      }
    }
    this.onState();
  }
  prepare(threadId) {
    const session = {
      threadId,
      edits: 0,
      changeVersion: 0,
      loaded: false,
      expectedRevision: null,
      nativeRevision: null
    };
    this.current = session;
    const kept = this.kept.get(threadId);
    this.restore(kept || { text: '', attachments: [] });
    return session;
  }
  async open(threadId) {
    const session = this.current?.threadId === threadId ? this.current : this.prepare(threadId);
    const reading = {};
    this.reads.set(session, reading);
    try {
      // A reopened chat must read after its own outstanding save, otherwise
      // its next departure would reuse the revision from before that write.
      const pending = this.saves.get(threadId);
      if (pending) await pending;
      if (this.current !== session) return;
      const kept = this.kept.get(threadId);
      let value = await this.api('/api/threads/' + threadId + '/draft');
      if (this.current !== session) return;
      const retirement = reading.retirement;
      if (
        retirement &&
        (value.draft?.revision ?? null) === retirement.baseRevision &&
        (!value.draft ||
          (value.draft.text === retirement.text &&
            JSON.stringify(value.draft.attachments) === JSON.stringify(retirement.attachments)))
      )
        value = { ...value, draft: retirement.draft };
      session.loaded = true;
      session.expectedRevision = value.draft?.revision ?? null;
      this.persisted.set(session, {
        text: value.draft?.text || '',
        attachments: [...(value.draft?.attachments || [])],
        revision: session.expectedRevision,
        version: session.changeVersion
      });
      session.nativeRevision =
        value.draft && Object.hasOwn(value.draft, 'nativeRevision')
          ? value.draft.nativeRevision
          : (value.nativeDraft?.revision ?? null);
      session.nativeWritable = value.nativeWritable === true;
      session.nativeSync = value.draft?.nativeSync ?? null;
      session.liveNativeDraft = value.nativeDraft ?? null;
      if (!session.edits && !kept?.pending)
        this.restore(
          value.draft ||
            (!value.nativeDraft?.hasRichContext &&
            !value.nativeDraft?.stale &&
            !value.nativeDraft?.contextUnknown
              ? { text: value.nativeDraft?.text || '', attachments: [] }
              : { text: '', attachments: [] })
        );
    } catch {
      if (this.current === session)
        this.notice(
          'Draft storage could not be loaded. Your edits stay in this browser session.',
          true
        );
    } finally {
      if (this.reads.get(session) === reading) this.reads.delete(session);
      if (this.current === session) this.onState();
    }
  }
  touch() {
    if (this.current) {
      this.current.edits++;
      this.current.changeVersion = (this.current.changeVersion ?? 0) + 1;
    }
  }
  async leave(requestId) {
    const session = this.current;
    if (!session) return;
    if (session.saving) {
      await session.saving;
      if (this.current !== session || !session.edits) return;
      return this.leave(requestId);
    }
    const content = this.capture(),
      adopting = session.adoptNative === true;
    session.adoptNative = false;
    const keptRecord = { ...content, pending: Boolean(session.edits) || !session.loaded };
    const savedVersion = session.changeVersion;
    this.keep(session.threadId, keptRecord, session, savedVersion);
    if (!session.loaded || !session.edits) return;
    session.edits = 0;
    const save = async () => {
      try {
        const value = await this.api('/api/threads/' + session.threadId + '/draft', {
          requestId,
          ...(adopting ? { intent: 'adopt-native' } : {}),
          text: content.text,
          attachments: content.attachments,
          expectedRevision: session.expectedRevision,
          nativeRevision: session.nativeRevision
        });
        session.expectedRevision = value.draft?.revision ?? session.expectedRevision;
        this.persisted.set(session, {
          text: content.text,
          attachments: [...content.attachments],
          revision: session.expectedRevision,
          version: savedVersion
        });
        session.nativeSync = value.draft?.nativeSync ?? null;
        session.liveNativeDraft = value.nativeDraft ?? null;
        if (value.draft?.nativeSync === 'synced')
          session.nativeRevision = value.draft.nativeRevision ?? session.nativeRevision;
        // A background save may finish after typing has resumed. Keep the
        // newer edit pending; never restore the older saved snapshot over it.
        const newer = this.current?.threadId === session.threadId && this.current.edits > 0;
        if (newer)
          this.keep(
            session.threadId,
            { ...this.capture(), pending: true },
            this.current,
            this.current.changeVersion
          );
        else if (this.kept.get(session.threadId) === keptRecord)
          this.keep(session.threadId, { ...content, pending: false }, session, savedVersion);
        // Successful Bridge saves are routine. Adapter limitations belong in
        // the draft help, not a notification every time the tab is hidden.
        const sync = value.draft?.nativeSync;
        if (this.current === session && !newer && sync === 'conflict')
          this.notice('Draft saved. VS Code has a newer edit; it was kept.');
        if (this.current === session && !newer && sync === 'uncertain')
          this.notice(
            'Draft saved. VS Code sync could not be confirmed; check its draft before retrying.',
            true
          );
      } catch (error) {
        session.edits++;
        this.notice(error.message, true);
      }
    };
    const operation = save().finally(() => {
      session.saving = null;
      if (this.saves.get(session.threadId) === operation) this.saves.delete(session.threadId);
      if (this.current === session) this.onState();
    });
    session.saving = operation;
    this.saves.set(session.threadId, operation);
    return operation;
  }
}
