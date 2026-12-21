import {
  MessageTypes,
  SendingMessage,
  addMessageListenerAsync,
  sendMessageToContentScript,
} from "../utils/messages";
import {
  type BookmarkMutation,
  executeBookmarkMutation,
} from "../utils/storage";

chrome.runtime.onInstalled.addListener(async () => {
  // TODO: do not reset storage when installed. only set default when empty
  // Configure side panel behavior
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch((error) => console.error("Failed to set side panel behavior:", error));
  }
});

chrome.storage.local.getBytesInUse(null, function (bytesUsed) {
  // Calculate the usage in kilobytes
  var kilobytesUsed = bytesUsed / 1024;

  // Log the usage
  // console.log("Local storage usage: " + kilobytesUsed + " KB");
});

// Serialize bookmark writes coming from content scripts (youtube.com origin)
// through the extension origin's Web Lock shared with sidepanel, options, and Drive restore.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== MessageTypes.BOOKMARK_MUTATION) {
    return false;
  }
  if (sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: "Unauthorized sender." });
    return false;
  }
  const mutation = message?.payload?.mutation as BookmarkMutation | undefined;
  if (!mutation || typeof mutation.kind !== "string") {
    sendResponse({ ok: false, error: "Invalid bookmark mutation." });
    return false;
  }
  executeBookmarkMutation(mutation)
    .then(() => sendResponse({ ok: true }))
    .catch((err: unknown) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    );
  return true;
});

// callback function is async, and you can choose whether to send response.
// if you don't send response, the callback function in the receiving side won't execute.
addMessageListenerAsync(
  MessageTypes.ASK_VIDEO_ID,
  async (message, sender, sendResponse) => {
    const videoId = await getTheVideoId();
    sendResponse({ videoId });
  }
);

export async function getTheVideoId() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const currentTab = tabs[0];

  // tab.url will only be populated if command is triggered form one of the allowed host permission urls
  // if not on host permission site, exit.
  // I have set host permissions to only youtube, so this code will exit on every site except youtube
  if (!currentTab?.url) {
    return;
  }

  const queryParams = currentTab.url.split("?")[1];
  if (!queryParams) return;
  const urlParams = new URLSearchParams(queryParams);
  const videoId = urlParams.get("v");
  return videoId;
}

// TODO: automatically inject content script

chrome.tabs.onActivated.addListener(async (tab) => {
  const videoId = await getTheVideoId();
  if (!videoId) return;

  await chrome.scripting.executeScript({
    files: ["contentScript.js"],
    target: { tabId: tab.tabId },
  });
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (tab.status !== "complete") return;

  const videoId = await getTheVideoId();
  if (!videoId) return;

  await chrome.scripting.executeScript({
    files: ["contentScript.js"],
    target: { tabId: tabId },
  });
});
