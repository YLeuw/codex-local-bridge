import { mergeHistory } from './merge-history.mjs';

// Private saved-state snapshots never cross this reader's server-side boundary.
// Initial discovery uses the passive transcript API; file notifications only
// rescan the saved transcript, without goal, queue, attach or resume calls.
export class ChildTranscripts {
  constructor({ service }) {
    this.service = service;
  }
  async read(id, previous) {
    const service = this.service();
    try {
      if (!service) throw Error('Child unavailable');
      const page = await service.transcript(id),
        thread = service.historyThreads.get(id),
        file = service.savedQuestions.files.get(id);
      const saved = service.childVisibility.snapshot(
        id,
        file?.timeline?.page().items || [],
        (item, turnId) => service.publicItem(id, item, turnId)
      );
      return {
        thread: { ...page.thread, path: thread?.path },
        items: mergeHistory(saved, page.items),
        controlled: false,
        historyView: 'saved',
        savedVersion: file?.timeline?.version,
        savedGeneration: file?.timeline?.generation,
        childState: thread?.path ? 'watching' : 'native'
      };
    } catch {
      const fallback = previous?.thread?.path
        ? previous
        : service?.historyThreads.get(id)?.path
          ? {
              thread: service.historyThreads.get(id),
              items: [],
              controlled: false,
              historyView: 'saved'
            }
          : null;
      if (fallback) return this.saved(fallback, true);
      throw Error('Child output unavailable.');
    }
  }
  async saved(previous, stale = previous.metadataUnavailable === true) {
    const service = this.service(),
      thread = previous.thread;
    try {
      if (!service) throw Error('Child unavailable');
      await service.savedQuestions.read(thread, { timeline: true });
      const timeline = service.savedQuestions.files.get(thread.id)?.timeline;
      if (!timeline) throw Error('Child output unavailable');
      const history = timeline.since(previous);
      return {
        ...previous,
        ...history,
        thread,
        metadataUnavailable: stale,
        childState: stale ? 'stale' : 'watching'
      };
    } catch {
      return { ...previous, items: [], partialItems: true, childState: 'stale' };
    }
  }
}
