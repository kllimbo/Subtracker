import { screenState } from '../core/state.js';
import { $ } from './dom.js';
import { canReturnToPreviousView, returnToPreviousView } from './navigation.js';

function isEditableTarget(target) {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'),
  );
}

function initKeyboardShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const modal = $('#dialog-root');
    const hasModal = Boolean(modal?.childElementCount);
    const searchRow = $('#search-row');
    const searchOpen = Boolean(searchRow && !searchRow.classList.contains('hidden'));
    const formOpen = document.body.classList.contains('form-open');

    if (e.key === 'Escape') {
      if (hasModal) {
        e.preventDefault();
        const cancel = modal.querySelector('.cancel');
        if (cancel) cancel.click();
        else modal.replaceChildren();
        return;
      }
      if (searchOpen) {
        e.preventDefault();
        $('#search-toggle')?.click();
        return;
      }
      if (canReturnToPreviousView()) {
        e.preventDefault();
        returnToPreviousView();
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      if (formOpen && !hasModal) {
        e.preventDefault();
        $('#save-sub')?.click();
      }
      return;
    }

    const key = e.key.toLowerCase();
    const openSearchShortcut =
      ((e.ctrlKey || e.metaKey) && key === 'k') ||
      (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(e.target));
    if (openSearchShortcut) {
      if (hasModal || canReturnToPreviousView() || !['main', 'archive'].includes(screenState.tab)) {
        return;
      }
      e.preventDefault();
      if (!searchOpen) $('#search-toggle')?.click();
      $('#search-input')?.focus();
      return;
    }

    if (
      key === 'n' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !isEditableTarget(e.target) &&
      !hasModal &&
      !canReturnToPreviousView() &&
      screenState.tab === 'main'
    ) {
      e.preventDefault();
      $('#add-button')?.click();
    }
  });
}

export { initKeyboardShortcuts };
