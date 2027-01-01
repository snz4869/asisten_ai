const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Keep drag-and-drop from navigating a window to foreign content; editable fields still accept drops.
function isEditableDropTarget(target) {
  return Boolean(target && typeof target.closest === 'function' && target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]'));
}
window.addEventListener('dragover', (event) => {
  if (!isEditableDropTarget(event.target)) event.preventDefault();
}, true);
window.addEventListener('drop', (event) => {
  if (!isEditableDropTarget(event.target)) event.preventDefault();
}, true);

contextBridge.exposeInMainWorld('mikuAPI', {
  // Mascot controls
  getSpritePaths: () => ipcRenderer.invoke('miku:get-sprites'),
  getAvatarConfig: () => ipcRenderer.invoke('miku:get-avatar-config'),
  moveMascot: (pos) => ipcRenderer.send('miku:move-mascot', pos),
  saveMascotPos: () => ipcRenderer.send('miku:save-mascot-pos'),
  showMascotMenu: () => ipcRenderer.send('miku:show-mascot-menu'),
  setIgnoreMouseEvents: (ignore) => ipcRenderer.send('miku:set-ignore-mouse', ignore),

  // Docked Mini CMD
  toggleMiniCmd: () => ipcRenderer.send('minicmd:toggle'),
  hideMiniCmd: () => ipcRenderer.send('minicmd:hide'),
  getBubbleData: () => ipcRenderer.invoke('bubble:get-data'),
  openMiniCmd: (opts) => ipcRenderer.invoke('minicmd:open', opts),
  newMiniCmdTab: (opts) => ipcRenderer.invoke('minicmd:tab-new', opts || {}),
  switchMiniCmdTab: (tabId) => ipcRenderer.invoke('minicmd:tab-switch', tabId),
  switchMiniCmdTabIndex: (index) => ipcRenderer.invoke('minicmd:tab-switch-index', index),
  renameMiniCmdTab: (tabId, title) => ipcRenderer.invoke('minicmd:tab-rename', { tabId, title }),
  closeMiniCmdTab: (tabId) => ipcRenderer.invoke('minicmd:tab-close', tabId),
  cycleMiniCmdTab: (delta) => ipcRenderer.invoke('minicmd:tab-cycle', delta),
  showNewTabMenu: () => ipcRenderer.send('minicmd:show-new-tab-menu'),
  showTabContextMenu: (tabId) => ipcRenderer.send('minicmd:show-tab-menu', tabId),
  getDroppedFilePaths: (fileList) => {
    const out = [];
    if (!fileList) return out;
    for (const file of fileList) {
      try {
        const p = webUtils && typeof webUtils.getPathForFile === 'function'
          ? webUtils.getPathForFile(file)
          : (file && file.path) || '';
        if (p) out.push(p);
      } catch (_) {
        if (file && file.path) out.push(file.path);
      }
    }
    return out;
  },
  dropFilesToMiniCmd: (paths) => ipcRenderer.invoke('minicmd:drop-files', paths),
  sendOcrToMiniCmd: (text) => ipcRenderer.invoke('minicmd:send-ocr', text),
  pickMiniCmdCwd: () => ipcRenderer.invoke('minicmd:pick-cwd'),
  showCwdMenu: () => ipcRenderer.send('minicmd:show-cwd-menu'),
  showSessionsMenu: () => ipcRenderer.send('minicmd:show-sessions-menu'),
  showToolsMenu: () => ipcRenderer.send('minicmd:show-tools-menu'),
  sendMiniCmdText: (text, opts) => ipcRenderer.invoke('minicmd:send-text', { text, ...(opts || {}) }),
  openMiniCmdSearch: () => ipcRenderer.invoke('minicmd:search-open'),
  closeMiniCmdSearch: () => ipcRenderer.invoke('minicmd:search-close'),
  searchMiniCmd: (payload) => ipcRenderer.invoke('minicmd:search', payload || {}),
  navigateMiniCmdSearch: (delta) => ipcRenderer.invoke('minicmd:search-nav', delta),
  clearMiniCmdSearch: () => ipcRenderer.invoke('minicmd:search-clear'),
  openMiniCmdVoice: () => ipcRenderer.invoke('minicmd:voice-open'),
  toggleMiniCmdVoice: () => ipcRenderer.invoke('minicmd:voice-toggle'),
  closeMiniCmdVoice: () => ipcRenderer.invoke('minicmd:voice-close'),
  getMiniCmdVoiceEnv: () => ipcRenderer.invoke('minicmd:voice-env'),
  setMiniCmdVoicePrefs: (partial) => ipcRenderer.invoke('minicmd:voice-set-prefs', partial || {}),
  transcribeMiniCmdVoice: (payload) => ipcRenderer.invoke('minicmd:voice-transcribe', payload || {}),
  installMiniCmdWhisper: () => ipcRenderer.invoke('minicmd:voice-install-whisper'),
  zoomMiniCmdFont: (action) => ipcRenderer.invoke('minicmd:zoom-font', action),
  copyMiniCmdOutput: (opts) => ipcRenderer.invoke('minicmd:copy-output', opts || {}),
  exportMiniCmdOutput: () => ipcRenderer.invoke('minicmd:export-output'),
  setMiniCmdClickCursor: (enabled) => ipcRenderer.invoke('minicmd:set-click-cursor', enabled),
  setMiniCmdAutoYes: (enabled) => ipcRenderer.invoke('minicmd:set-autoyes', enabled),
  setMiniCmdRemoteControl: (enabled) => ipcRenderer.invoke('minicmd:set-remote-control', enabled),
  toggleMiniCmdFullscreen: () => ipcRenderer.invoke('minicmd:toggle-fullscreen'),
  dragMiniCmd: (delta) => ipcRenderer.send('minicmd:drag', delta),
  dragMiniCmdEnd: () => ipcRenderer.send('minicmd:drag-end'),
  openFallbackCmd: () => ipcRenderer.invoke('minicmd:open-fallback'),

  // Git Changes, Diff Viewer & Rollback/Checkpoint
  toggleChanges: () => ipcRenderer.send('changes:toggle'),
  closeChanges: () => ipcRenderer.send('changes:close'),
  getGitChanges: () => ipcRenderer.invoke('changes:get-status'),
  getGitFileDiff: (payload) => ipcRenderer.invoke('changes:get-diff', payload),
  revealGitFile: (absPath) => ipcRenderer.send('changes:reveal-file', absPath),
  stageGitFile: (filePath) => ipcRenderer.invoke('changes:stage-file', filePath),
  unstageGitFile: (filePath) => ipcRenderer.invoke('changes:unstage-file', filePath),
  stageAllGitFiles: () => ipcRenderer.invoke('changes:stage-all'),
  unstageAllGitFiles: () => ipcRenderer.invoke('changes:unstage-all'),
  discardGitFile: (payload) => ipcRenderer.invoke('changes:discard-file', payload),
  generateCommitMessage: () => ipcRenderer.invoke('changes:generate-commit-msg'),
  commitGitChanges: (payload) => ipcRenderer.invoke('changes:commit', payload),
  pushGitChanges: () => ipcRenderer.invoke('changes:push'),
  getRollbackHistory: () => ipcRenderer.invoke('changes:get-rollback-history'),
  getRollbackPreview: (payload) => ipcRenderer.invoke('changes:get-rollback-preview', payload),
  createCheckpoint: (payload) => ipcRenderer.invoke('changes:create-checkpoint', payload),
  restoreCheckpoint: (payload) => ipcRenderer.invoke('changes:restore-checkpoint', payload),
  deleteCheckpoint: (payload) => ipcRenderer.invoke('changes:delete-checkpoint', payload),
  rollbackToCommit: (payload) => ipcRenderer.invoke('changes:rollback-commit', payload),

  // Output Files & In-App Preview
  openOutputs: (filePath) => ipcRenderer.invoke('outputs:open', { filePath: filePath || '' }),
  toggleOutputs: () => ipcRenderer.send('outputs:toggle'),
  closeOutputs: () => ipcRenderer.send('outputs:close'),
  listOutputs: (opts) => ipcRenderer.invoke('outputs:list', opts || {}),
  readOutputPreview: (filePath) => ipcRenderer.invoke('outputs:read-preview', { filePath }),
  copyOutputImage: (filePath) => ipcRenderer.invoke('outputs:copy-image', { filePath }),
  copyOutputText: (text) => ipcRenderer.invoke('outputs:copy-text', { text }),
  openOutputExternal: (filePath) => ipcRenderer.invoke('outputs:open-external', { filePath }),
  revealOutputFile: (filePath) => ipcRenderer.send('outputs:reveal', { filePath }),
  dismissOutputsStrip: () => ipcRenderer.send('outputs:dismiss-strip'),
  markAllOutputsRead: () => ipcRenderer.invoke('outputs:mark-all-read'),

  // Prompt Jump / Chat Navigator
  openPrompts: () => ipcRenderer.invoke('prompts:open'),
  togglePrompts: () => ipcRenderer.send('prompts:toggle'),
  closePrompts: () => ipcRenderer.send('prompts:close'),
  listPrompts: () => ipcRenderer.invoke('prompts:list'),
  stepPrompt: (delta) => ipcRenderer.invoke('prompts:step', { delta: Number(delta) || -1 }),
  jumpToPrompt: (payload) => ipcRenderer.invoke('prompts:jump', payload || {}),
  scrollPromptsBottom: (opts) => ipcRenderer.invoke('prompts:scroll-bottom', opts || {}),
  copyPromptText: (text) => ipcRenderer.invoke('prompts:copy', { text }),

  // Settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (partial) => ipcRenderer.invoke('settings:save', partial),
  browseBrainDir: () => ipcRenderer.invoke('settings:browse-brain'),
  detectBrainDir: () => ipcRenderer.invoke('settings:detect-brain'),
  browseAgyPath: () => ipcRenderer.invoke('settings:browse-agy'),
  detectAgyPath: () => ipcRenderer.invoke('settings:detect-agy'),
  browseLive2dModel: () => ipcRenderer.invoke('settings:browse-live2d'),
  browseVoiceStyle: () => ipcRenderer.invoke('settings:browse-voice-style'),
  triggerDemoMascot: () => ipcRenderer.send('settings:demo-mascot'),
  testMascotVoice: (payload) => ipcRenderer.send('settings:test-voice', payload || {}),
  synthesizeVoice: (payload) => ipcRenderer.invoke('voice:synthesize', payload || {}),
  startVoiceStream: (payload) => ipcRenderer.send('voice:stream-start', payload || {}),
  cancelVoiceStream: (requestId) => ipcRenderer.send('voice:stream-cancel', requestId),
  closeSettings: () => ipcRenderer.send('settings:close'),

  // Companion Hub (Pomodoro, Quick Notes & Reminders)
  getHeadpatLine: () => ipcRenderer.invoke('companion:headpat-line'),
  getMaoActionLine: (actionId) => ipcRenderer.invoke('companion:mao-action', actionId),
  openHub: (tab) => ipcRenderer.send('hub:open', tab || ''),
  toggleHub: (tab) => ipcRenderer.send('hub:toggle', tab || ''),
  closeHub: () => ipcRenderer.send('hub:close'),
  getHubState: () => ipcRenderer.invoke('hub:get-state'),
  hubPomodoroAction: (payload) => ipcRenderer.invoke('hub:pomodoro-action', payload),
  hubUpdatePomodoroSettings: (partial) => ipcRenderer.invoke('hub:pomodoro-settings', partial),
  hubSaveNoteText: (payload) => ipcRenderer.invoke('hub:note-save', payload),
  hubAddTodo: (payload) => ipcRenderer.invoke('hub:todo-add', payload),
  hubToggleTodo: (payload) => ipcRenderer.invoke('hub:todo-toggle', payload),
  hubDeleteTodo: (payload) => ipcRenderer.invoke('hub:todo-delete', payload),
  hubClearDoneTodos: (payload) => ipcRenderer.invoke('hub:todo-clear-done', payload),
  hubAddReminder: (payload) => ipcRenderer.invoke('hub:reminder-add', payload),
  hubSnoozeReminder: (payload) => ipcRenderer.invoke('hub:reminder-snooze', payload),
  hubDismissReminder: (id) => ipcRenderer.invoke('hub:reminder-dismiss', id),
  hubDeleteReminder: (id) => ipcRenderer.invoke('hub:reminder-delete', id),
  hubClearDoneReminders: () => ipcRenderer.invoke('hub:reminder-clear-done'),

  // Google Calendar (Hybrid iCal URL + OAuth 2.0)
  calSaveIcal: (payload) => ipcRenderer.invoke('calendar:save-ical', payload || {}),
  calDisconnectIcal: () => ipcRenderer.invoke('calendar:disconnect-ical'),
  calImportOAuthJson: () => ipcRenderer.invoke('calendar:import-oauth-json'),
  calStartOAuth: (payload) => ipcRenderer.invoke('calendar:start-oauth', payload || {}),
  calCancelOAuth: () => ipcRenderer.invoke('calendar:cancel-oauth'),
  calDisconnectOAuth: () => ipcRenderer.invoke('calendar:disconnect-oauth'),
  calUpdateSettings: (payload) => ipcRenderer.invoke('calendar:update-settings', payload || {}),
  calSync: () => ipcRenderer.invoke('calendar:sync'),
  calCreateEvent: (payload) => ipcRenderer.invoke('calendar:create-event', payload || {}),
  calDeleteEvent: (id) => ipcRenderer.invoke('calendar:delete-event', id),
  calOpenUrl: (url) => ipcRenderer.invoke('calendar:open-url', url),

  // Quick Snip + OCR Offline & Windows Workflow / Privacy
  startSnip: (defaultMode) => ipcRenderer.send('snip:start', defaultMode || 'ocr'),
  submitSnipSelection: (payload) => ipcRenderer.send('snip:submit', payload),
  cancelSnip: () => ipcRenderer.send('snip:cancel'),
  workflowTogglePrivacy: () => ipcRenderer.invoke('workflow:toggle-privacy'),
  workflowToggleKeepAwake: () => ipcRenderer.invoke('workflow:toggle-keep-awake'),
  workflowSavePreset: (payload) => ipcRenderer.invoke('workflow:save-preset', payload),
  workflowApplyPreset: (id) => ipcRenderer.invoke('workflow:apply-preset', id),
  workflowDeletePreset: (id) => ipcRenderer.invoke('workflow:delete-preset', id),
  workflowSendOcrToNote: (payload) => ipcRenderer.invoke('workflow:ocr-to-note', payload),

  // Meeting Notulen (System Audio + Mic -> Whisper Offline -> AGY)
  openNotulen: () => ipcRenderer.send('notulen:open'),
  toggleNotulen: () => ipcRenderer.send('notulen:toggle'),
  notulenClose: () => ipcRenderer.send('notulen:close'),
  notulenMinimize: () => ipcRenderer.send('notulen:minimize'),
  notulenTogglePin: () => ipcRenderer.invoke('notulen:toggle-pin'),
  notulenGetEnv: () => ipcRenderer.invoke('notulen:get-env'),
  notulenInstallWhisper: () => ipcRenderer.invoke('notulen:install-whisper'),
  notulenStartRecording: (payload) => ipcRenderer.invoke('notulen:start-rec', payload || {}),
  notulenAppendChunk: (uint8) => ipcRenderer.send('notulen:append-chunk', uint8),
  notulenStopRecording: () => ipcRenderer.invoke('notulen:stop-rec'),
  notulenImportFile: (payload) => ipcRenderer.invoke('notulen:import-file', payload || {}),
  notulenProcess: (payload) => ipcRenderer.invoke('notulen:process', payload || {}),
  notulenCancel: () => ipcRenderer.invoke('notulen:cancel'),
  notulenListSessions: () => ipcRenderer.invoke('notulen:list'),
  notulenGetSession: (id) => ipcRenderer.invoke('notulen:get', id),
  notulenDeleteSession: (id) => ipcRenderer.invoke('notulen:delete', id),
  notulenOpenFolder: (id) => ipcRenderer.send('notulen:open-folder', id || ''),
  notulenSendToHub: (payload) => ipcRenderer.invoke('notulen:send-to-hub', payload || {}),

  // Subscriptions
  onStateChange: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('miku:state', handler);
    return () => ipcRenderer.removeListener('miku:state', handler);
  },
  onMascotEvent: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('miku:event', handler);
    return () => ipcRenderer.removeListener('miku:event', handler);
  },
  onAvatarConfigChange: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('miku:avatar-config', handler);
    return () => ipcRenderer.removeListener('miku:avatar-config', handler);
  },
  onCursorTrack: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('miku:cursor', handler);
    return () => ipcRenderer.removeListener('miku:cursor', handler);
  },
  onBubbleUpdate: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('bubble:update', handler);
    return () => ipcRenderer.removeListener('bubble:update', handler);
  },
  onBubbleSearchFocus: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('bubble:search-focus', handler);
    return () => ipcRenderer.removeListener('bubble:search-focus', handler);
  },
  onBubbleTabRename: (cb) => {
    const handler = (_, tabId) => cb(tabId);
    ipcRenderer.on('bubble:tab-rename', handler);
    return () => ipcRenderer.removeListener('bubble:tab-rename', handler);
  },
  onBubbleVoiceToggle: (cb) => {
    const handler = (_, payload) => cb(payload || {});
    ipcRenderer.on('bubble:voice-toggle', handler);
    return () => ipcRenderer.removeListener('bubble:voice-toggle', handler);
  },
  onBubbleVoiceStatus: (cb) => {
    const handler = (_, payload) => cb(payload || {});
    ipcRenderer.on('bubble:voice-status', handler);
    return () => ipcRenderer.removeListener('bubble:voice-status', handler);
  },
  onGitChangesUpdate: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('changes:update', handler);
    return () => ipcRenderer.removeListener('changes:update', handler);
  },
  onChangesTabSelect: (cb) => {
    const handler = (_, tab) => cb(tab);
    ipcRenderer.on('changes:select-tab', handler);
    return () => ipcRenderer.removeListener('changes:select-tab', handler);
  },
  onOutputsUpdate: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('outputs:update', handler);
    return () => ipcRenderer.removeListener('outputs:update', handler);
  },
  onOutputsSelectFile: (cb) => {
    const handler = (_, filePath) => cb(filePath);
    ipcRenderer.on('outputs:select-file', handler);
    return () => ipcRenderer.removeListener('outputs:select-file', handler);
  },
  onPromptsUpdate: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('prompts:update', handler);
    return () => ipcRenderer.removeListener('prompts:update', handler);
  },
  onHubUpdate: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('hub:update', handler);
    return () => ipcRenderer.removeListener('hub:update', handler);
  },
  onPomodoroTick: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('hub:pomodoro-tick', handler);
    return () => ipcRenderer.removeListener('hub:pomodoro-tick', handler);
  },
  onHubTabSelect: (cb) => {
    const handler = (_, tab) => cb(tab);
    ipcRenderer.on('hub:select-tab', handler);
    return () => ipcRenderer.removeListener('hub:select-tab', handler);
  },
  onSnipInit: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('snip:init', handler);
    return () => ipcRenderer.removeListener('snip:init', handler);
  },
  onNotulenProgress: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('notulen:progress', handler);
    return () => ipcRenderer.removeListener('notulen:progress', handler);
  },
  onVoiceStreamChunk: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('voice:stream-chunk', handler);
    return () => ipcRenderer.removeListener('voice:stream-chunk', handler);
  },
  onVoiceStreamDone: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('voice:stream-done', handler);
    return () => ipcRenderer.removeListener('voice:stream-done', handler);
  },
});
