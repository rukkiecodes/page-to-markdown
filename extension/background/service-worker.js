// DocGrab service worker.
//
// The heavy lifting (folder picking, DOM extraction, conversion, file writing,
// crawl orchestration) all happens in the side panel, because:
//   - the File System Access API directory handle is bound to a page context, and
//   - converting HTML needs DOMParser, which service workers do not have.
//
// This worker's only job is to make the toolbar button open the side panel.

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error("DocGrab: setPanelBehavior failed", err));
});

// Also run on browser startup so the behavior survives worker restarts.
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.error("DocGrab: setPanelBehavior failed", err));
