const text = document.getElementById('text');
const handle = document.querySelector('.handle');
function measure() {
  if (text.textContent) window.floatingDisplay.reportHeight(innerWidth, handle.offsetHeight + text.scrollHeight);
}

document.querySelector('button').addEventListener('click', () => window.floatingDisplay.close());
window.addEventListener('resize', measure);
window.floatingDisplay.onUpdate(update => {
  document.title = update.graphName + ' · Floating Display';
  text.textContent = update.text;
  text.scrollTop = 0;
  measure();
});
