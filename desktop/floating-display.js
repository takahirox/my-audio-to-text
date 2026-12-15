const text = document.getElementById('text');
window.floatingDisplay.onUpdate(update => {
  document.title = update.graphName + ' · Floating Display';
  text.textContent = update.text;
  text.scrollTop = 0;
});
