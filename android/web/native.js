const callbacks = new Map();
const listeners = new Map();
let next = 0;

export function native(action, ...args) {
  return new Promise((resolve, reject) => {
    const id = ++next;
    callbacks.set(id, { resolve, reject });
    try { window.AndroidHost.request(JSON.stringify([id, action, args])); }
    catch (error) { callbacks.delete(id); reject(error); }
  });
}

export function onNative(name, callback) {
  listeners.set(name, callback);
  return () => { if (listeners.get(name) === callback) listeners.delete(name); };
}

window.androidEvent = (name, json) => {
  const [value] = JSON.parse(json);
  if (name !== 'reply') { listeners.get(name)?.(value); return; }
  const [id, result, error] = value, callback = callbacks.get(id);
  if (!callback) return;
  callbacks.delete(id);
  if (error !== null) callback.reject(Error(error));
  else callback.resolve(result);
};
