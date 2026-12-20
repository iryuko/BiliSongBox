'use strict';

// Adapt the existing extension observer to this isolated world. The site's
// own window never receives chrome.runtime, ipcRenderer or the pairing token.
const {ipcRenderer} = require('electron');
if (process.isMainFrame && location.origin === 'https://live.bilibili.com') {
  let currentRoom;
  const id = 'songbox-desktop';
  globalThis.chrome ??= {};
  globalThis.chrome.runtime = {
    id,
    onMessage:{addListener(listener) { currentRoom = listener; }},
    async sendMessage(message) {
      let room;
      currentRoom?.({type:'songbox:current-room'}, {id}, value => { room = value; });
      if (!room || room !== message.body?.roomId) return {ok:false, status:403};
      return ipcRenderer.invoke('desktop:events', message);
    },
  };
}
