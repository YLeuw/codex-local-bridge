const byId = (id) => document.getElementById(id);
export function sessionControls({ api, getDetail, refresh, notice, requestId, archived, formAttempts, getGeneration }) {
  let editor = null,
    archiving = false;
  async function goalAction(action, fields = {}) {
    const threadId = getDetail()?.thread.id, generation = getGeneration();
    const current = () => generation === getGeneration() && threadId === getDetail()?.thread.id;
    if (!threadId || (action === 'edit' && editor?.threadId !== threadId)) return false;
    try {
      const expectedRevision = action === 'edit' ? editor.revision : getDetail()?.goalRevision;
      await formAttempts.submit('/api/threads/' + threadId + '/goal', { action, expectedRevision, ...fields }, {
        current, entity: 'goal:' + threadId
      });
      if (!current()) return false;
      try { await refresh(); }
      catch { if (current()) notice('Goal updated. Refresh the chat to see it.', true); }
      return current();
    } catch (error) {
      if (current()) throw error;
      return false;
    }
  }
  byId('pause-goal').onclick = () => goalAction('pause').catch((e) => notice(e.message, true));
  byId('delete-goal').onclick = () => goalAction('delete').catch((e) => notice(e.message, true));
  byId('edit-goal').onclick = () => {
    const detail = getDetail();
    if (!detail?.goal) return;
    editor = { threadId: detail.thread.id, generation: getGeneration(), revision: detail.goalRevision };
    byId('goal-form').querySelector('button:not([type="button"])').disabled = false;
    byId('goal-text').value = detail.goal.objective;
    byId('goal-budget').value = detail.goal.tokenBudget || '';
    byId('goal-error').textContent = '';
    byId('goal-dialog').showModal();
  };
  byId('cancel-goal').onclick = () => {
    editor = null;
    byId('goal-dialog').close();
  };
  byId('goal-form').onsubmit = async (event) => {
    event.preventDefault();
    const session = editor, save = byId('goal-form').querySelector('button:not([type="button"])');
    if (!session || session.generation !== getGeneration() || save.disabled) return;
    const objective = byId('goal-text').value, budget = byId('goal-budget').value;
    const current = () => session === editor && byId('goal-dialog').open &&
      session.generation === getGeneration() && byId('goal-text').value === objective &&
      byId('goal-budget').value === budget;
    save.disabled = true;
    byId('goal-error').textContent = '';
    try {
      const saved = await goalAction('edit', {
        objective,
        ...(budget ? { tokenBudget: Number(budget) } : {})
      });
      if (!saved || !current()) return;
      editor = null;
      byId('goal-dialog').close();
    } catch (error) {
      if (current()) byId('goal-error').textContent = error.message;
    } finally {
      if (editor === session) save.disabled = false;
    }
  };
  const closeChatMenu = () => {
    byId('chat-options').hidden = true;
    byId('chat-actions').setAttribute('aria-expanded', 'false');
  };
  byId('chat-actions').onclick = () => {
    const open = byId('chat-options').hidden;
    byId('chat-options').hidden = !open;
    byId('chat-actions').setAttribute('aria-expanded', String(open));
  };
  document.addEventListener('pointerdown', (event) => {
    if (!event.target.closest('.chat-actions')) closeChatMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeChatMenu();
  });
  byId('archive-chat').onclick = async () => {
    closeChatMenu();
    const threadId = getDetail()?.thread.id;
    if (!threadId) return;
    archiving = true;
    byId('archive-chat').disabled = true;
    try {
      await api('/api/threads/' + threadId + '/archive', { requestId: requestId() });
      await archived(threadId);
    } catch (error) {
      notice(error.message, true);
    } finally {
      archiving = false;
      byId('archive-chat').disabled = !getDetail()?.thread.id;
    }
  };
  let changingPlan = false;
  const changePlan = async (enabled) => {
    const detail = getDetail();
    if (!detail?.controlled || changingPlan) return;
    changingPlan = true;
    byId('plan-mode').disabled = byId('enable-plan').disabled = true;
    try {
      await api('/api/threads/' + detail.thread.id + '/settings', {
        requestId: requestId(),
        planMode: enabled
      });
      byId('composer-options').hidden = true;
      byId('composer-more').setAttribute('aria-expanded', 'false');
      await refresh();
    } catch (error) {
      notice(error.message, true);
    } finally {
      changingPlan = false;
      byId('plan-mode').disabled = byId('enable-plan').disabled = !getDetail()?.controlled;
    }
  };
  byId('plan-mode').onclick = () => changePlan(false);
  byId('enable-plan').onclick = () => changePlan(true);
  const ready = document.createElement('section');
  ready.className = 'plan-ready';
  ready.hidden = true;
  ready.setAttribute('aria-label', 'Implement this plan');
  const title = document.createElement('strong');
  title.textContent = 'Implement this plan?';
  const implement = document.createElement('button');
  implement.type = 'button';
  implement.textContent = 'Yes, implement this plan';
  const revise = document.createElement('button');
  revise.type = 'button';
  revise.className = 'subtle';
  revise.textContent = 'No, tell Codex what to do differently';
  ready.append(title, implement, revise);
  byId('composer').before(ready);
  let candidate = null,
    implementing = false,
    readyVisible = false,
    exitAnimation = null;
  const dismissed = new Set();
  function showReady(visible, { immediate = false } = {}) {
    if (visible === readyVisible) return;
    readyVisible = visible;
    exitAnimation?.cancel();
    exitAnimation = null;
    ready.inert = !visible;
    ready.setAttribute('aria-hidden', String(!visible));
    ready.style.pointerEvents = visible ? '' : 'none';
    if (visible) {
      byId('composer').hidden = true;
      ready.hidden = false;
      return;
    }
    if (
      !immediate &&
      !ready.hidden &&
      !matchMedia('(prefers-reduced-motion: reduce)').matches &&
      ready.animate
    ) {
      exitAnimation = ready.animate(
        [{ opacity: Number(getComputedStyle(ready).opacity) }, { opacity: 0 }],
        { duration: 300, easing: 'cubic-bezier(.19,1,.22,1)' }
      );
      exitAnimation.finished
        .then(() => {
          if (!readyVisible) {
            ready.hidden = true;
            byId('composer').hidden = false;
          }
        })
        .catch(() => {});
    } else {
      ready.hidden = true;
      byId('composer').hidden = false;
    }
  }
  revise.onclick = () => {
    if (candidate) dismissed.add(candidate.planId);
    showReady(false, { immediate: true });
    byId('message').focus();
  };
  implement.onclick = async () => {
    if (!candidate || implementing) return;
    const chosen = { ...candidate };
    implementing = true;
    implement.disabled = true;
    ready.classList.add('is-implementing');
    try {
      await api('/api/threads/' + chosen.threadId + '/implement-plan', {
        requestId: requestId(),
        planId: chosen.planId,
        turnId: chosen.turnId
      });
      dismissed.add(chosen.planId);
      await refresh();
    } catch (error) {
      notice(error.message, true);
    } finally {
      implementing = false;
      implement.disabled = !getDetail()?.controlled;
      ready.classList.remove('is-implementing');
    }
  };
  return (detail) => {
    byId('archive-chat').disabled = archiving || !detail?.thread.id;
    const goal = detail?.goal;
    byId('goal-panel').hidden = !goal;
    if (goal) {
      byId('goal-state').textContent =
        'Goal · ' +
        ({
          active: 'Running',
          paused: 'Paused',
          blocked: 'Blocked',
          complete: 'Complete',
          usageLimited: 'Usage limit',
          budgetLimited: 'Budget limit'
        }[goal.status] || goal.status);
      byId('goal-summary').textContent = goal.objective;
      byId('goal-objective').textContent = goal.objective;
      byId('goal-usage').textContent =
        (goal.tokensUsed || 0).toLocaleString() +
        (goal.tokenBudget ? ' / ' + goal.tokenBudget.toLocaleString() : '') +
        ' tokens · ' +
        Math.round((goal.timeUsedSeconds || 0) / 60) +
        ' min';
      byId('pause-goal').hidden = goal.status !== 'active';
      for (const id of ['pause-goal', 'edit-goal', 'delete-goal']) {
        byId(id).disabled = !detail.controlled;
        byId(id).title = detail.controlled
          ? ''
          : 'Connect this chat to change its goal.';
      }
    }
    const plan = detail?.settings?.collaborationMode?.mode === 'plan';
    byId('plan-mode').setAttribute('aria-pressed', String(plan));
    byId('plan-mode').title = (plan ? 'Disable' : 'Enable') + ' Plan mode';
    byId('plan-mode').hidden = !detail?.controlled || !plan;
    byId('plan-mode').disabled = changingPlan || !detail?.controlled;
    byId('enable-plan').hidden = plan;
    byId('enable-plan').disabled = changingPlan || !detail?.controlled;
    byId('message').placeholder = plan
      ? 'Describe your task to generate a plan…'
      : 'Work with Codex';
    const latest = detail?.turns?.[0];
    const entry = detail?.items?.find((entry) => {
      const item = entry.item || entry;
      return (
        ['plan', 'userMessage'].includes(item.type) &&
        (entry.turnId || item.bridgeTurnId) === latest?.id
      );
    });
    candidate =
      (entry?.item || entry)?.type === 'plan'
        ? { threadId: detail.thread.id, turnId: latest.id, planId: (entry.item || entry).id }
        : null;
    showReady(
      Boolean(candidate) &&
        !detail?.activeTurn &&
        latest?.status === 'completed' &&
        !dismissed.has(candidate.planId)
    );
    implement.disabled = implementing || !detail?.controlled;
  };
}
