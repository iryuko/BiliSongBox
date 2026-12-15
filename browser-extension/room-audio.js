// Muting a tab leaves the chat DOM and the separate /console player running.
// Track only mutes we own, not user mutes. Session storage survives MV3 sleep.
const roomAudio = (() => {
  const key = id => 'quietRoom-' + id;
  const ownMute = tab => tab.mutedInfo?.muted && tab.mutedInfo.extensionId === chrome.runtime.id;
  const observations = new Map();
  const address = (id,documentId) => chrome.tabs.sendMessage(id,{type:'songbox:current-room'},
    documentId ? {documentId} : {frameId:0}).catch(()=>null);

  async function restore(id, expected) {
    const name = key(id);
    const mark = (await chrome.storage.session.get(name))[name];
    if (!mark || (expected && mark.roomId !== expected)) return;
    const tab = await chrome.tabs.get(id);
    if (ownMute(tab)) await chrome.tabs.update(id,{muted:false});
    await chrome.storage.session.remove(name);
    observations.delete(id);
  }

  async function mute(tab,roomId,pathRoom) {
    if (tab.mutedInfo?.muted) return true;
    const result = await chrome.tabs.update(tab.id,{muted:true});
    if (ownMute(result)) await chrome.storage.session.set({[key(tab.id)]:{roomId,pathRoom}});
    return !!result.mutedInfo?.muted;
  }

  // Never allow delayed heartbeats to mute a tab which navigated elsewhere.
  async function protect(sender,pathRoom,pair) {
    const id = sender.tab.id;
    const {quietRoom=true,pairing} = await chrome.storage.local.get(['quietRoom','pairing']);
    if (!quietRoom || pairing?.token !== pair.token) return;
    if (await address(id,sender.documentId) !== pathRoom) return;
    let muted = false;
    try { muted = await mute(await chrome.tabs.get(id),pair.roomId,pathRoom); }
    finally { observations.set(id,{at:Date.now(),muted,roomId:pair.roomId}); }
  }

  async function command(message,origin) {
    const {pairing,quietRoom=true} = await chrome.storage.local.get(['pairing','quietRoom']);
    const roomId = message.roomId;
    if (pairing?.origin !== origin || pairing.roomId !== roomId) return {ok:false};
    if (message.type === 'room-open') {
      const url = 'https://live.bilibili.com/'+roomId;
      if (!quietRoom) return {ok:false};
      const tab = await chrome.tabs.create({url:'about:blank',active:false});
      try {
        if (!await mute(tab,roomId,roomId)) throw Error('mute');
        await chrome.tabs.update(tab.id,{url});
        return {ok:true};
      } catch {
        await chrome.tabs.remove(tab.id).catch(()=>{});
        return {ok:false};
      }
    }
    if (typeof message.enabled==='boolean') {
      await chrome.storage.local.set({quietRoom:message.enabled});
      if (!message.enabled) {
        const records=await chrome.storage.session.get(null);
        for (const [entry,mark] of Object.entries(records)) {
          if (entry.startsWith('quietRoom-') && mark.roomId===roomId)
            await restore(Number(entry.slice('quietRoom-'.length)),roomId).catch(()=>{});
        }
        observations.clear();
      }
    }
    const latest=[...observations.values()].filter(v=>v.roomId===roomId && Date.now()-v.at<12000);
    return {ok:true,enabled:message.enabled ?? quietRoom,muted:latest.length ? latest.every(v=>v.muted) : null};
  }

  chrome.tabs.onRemoved.addListener(id=>{
    observations.delete(id);
    void chrome.storage.session.remove(key(id));
  });
  chrome.tabs.onUpdated.addListener((id,change,tab)=>{
    if (change.status!=='complete' || !ownMute(tab)) return;
    // The same tab could now contain another stream, music, or the console.
    void (async()=>{
      const mark=(await chrome.storage.session.get(key(id)))[key(id)];
      if (!mark) return;
      const current=await address(id);
      if (current===mark.pathRoom || current===mark.roomId) return;
      if ((await chrome.tabs.get(id)).status==='complete') await restore(id,mark.roomId);
    })().catch(()=>{});
  });
  return {protect,command};
})();
