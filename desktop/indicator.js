const controls = document.getElementById('controls');
window.indicator.onUpdate(rows => {
  document.getElementById('handle').hidden = !rows.some(row => row.actions.length);
  document.body.dataset.recording = String(rows.some(row => row.microphone));
  controls.replaceChildren(...rows.flatMap(view => {
    const row = document.createElement('div');
    row.className = 'activity';
    row.dataset.recording = String(view.microphone);
    const name = document.createElement('strong');
    name.textContent = name.title = view.name;
    const state = document.createElement('span');
    state.setAttribute('role', 'status');
    if (rows.length === 1) state.id = 'state';
    state.textContent = view.error || [view.waitingForInput && 'Waiting for an input field.', view.outputWarning, view.selectionWarning].filter(Boolean).join(' ')
      || ({ preparing: 'Preparing…', running: view.microphone ? 'Recording' : 'Running',
        stopping: 'Finishing…', canceling: 'Canceling…' })[view.phase] || '';
    const control = document.createElement('button');
    control.textContent = view.phase === 'idle' ? 'Dismiss' : view.phase === 'preparing' ? 'Cancel' : 'Stop';
    control.disabled = ['stopping', 'canceling'].includes(view.phase);
    control.title = control.textContent + ' · ' + view.name;
    control.onclick = () => view.id ? window.indicator.stop(view.id) : window.indicator.dismiss(view.graphId);
    row.append(name, state, control);
    return [row, ...view.actions.map(action => {
      const button = document.createElement('button');
      button.className = 'action';
      button.textContent = action.label;
      button.title = [view.name, action.label, action.id, action.reason].filter(Boolean).join(' · ');
      button.disabled = action.disabled;
      button.onclick = () => window.indicator.press(view.id, action.id).catch(error => console.error(error.message));
      return button;
    })];
  }));
});
