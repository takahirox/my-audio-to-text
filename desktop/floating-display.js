const text = document.getElementById('text');
window.floatingDisplay.onUpdate(update => {
  text.textContent = update.text;
  text.scrollTop = 0;
});
