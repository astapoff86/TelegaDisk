'use strict';

let dialogQueue = Promise.resolve();

async function showMessageBox(dialog, parent, options) {
  if (!parent || parent.isDestroyed()) return dialog.showMessageBox(options);
  const wasVisible = parent.isVisible();
  const wasMinimized = parent.isMinimized();
  const raiseAboveWindows = !parent.isAlwaysOnTop();

  if (wasMinimized) parent.restore();
  else if (!wasVisible) parent.show();
  if (raiseAboveWindows) parent.setAlwaysOnTop(true, 'screen-saver');
  parent.moveTop();
  parent.focus();

  try {
    return await dialog.showMessageBox(parent, options);
  } finally {
    if (!parent.isDestroyed()) {
      if (raiseAboveWindows) parent.setAlwaysOnTop(false);
      if (wasMinimized) parent.minimize();
      else if (!wasVisible) parent.hide();
    }
  }
}

function showForegroundMessageBox(dialog, parent, options) {
  const pending = dialogQueue.then(() => showMessageBox(dialog, parent, options));
  dialogQueue = pending.then(() => undefined, () => undefined);
  return pending;
}

module.exports = { showForegroundMessageBox };
